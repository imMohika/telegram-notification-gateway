import { Context, Effect, Schema } from "effect"
import type { SqlClient } from "effect/sql"
import type { Records } from "../database/records.ts"
import { GatewayError, type Settings } from "./contracts.ts"
import { Actor, invalid, protect } from "./registry/schema.ts"
import { roleFor } from "./roles.ts"

const forbidden = () => new GatewayError({ kind: "Forbidden" })
export const MemberId = Actor.check(Schema.makeFilter((id) => Number.isSafeInteger(Number(id))))
const Fields = {
  id: MemberId,
  role: Schema.Literals(["owner", "operator", "viewer"]),
  revision: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  status: Schema.Literals(["active", "suspended", "removed"]),
}
const Scope = Schema.Array(Schema.NonEmptyString).check(Schema.isUnique(), Schema.isBetweenLength(1, 100))
const Change = Schema.Struct({ ...Fields, botIds: Schema.NullOr(Scope) })
const Rows = Schema.Array(Schema.Struct({ ...Fields, botIds: Schema.NullOr(Schema.fromJsonString(Scope)) }))
export type Assignment = typeof Change.Type
export type Member = Omit<Assignment, "status">
type Config = Settings["Service"]
type SQL = SqlClient.SqlClient

// Only controller reads carry an actor. Workers and internal maintenance read the whole registry.
export const Reader = Context.Reference<string | undefined>("gateway/Reader", { defaultValue: () => undefined })
const configured = (settings: Config) =>
  [...settings.admins, ...settings.operators ?? [], ...settings.viewers ?? []]

export const lookupMember = Effect.fnUntraced(function* (sql: SQL, settings: Config, id: string) {
  const role = roleFor(settings, id)
  if (role) return { id, role, botIds: null, revision: 0 }
  const [row] = yield* sql`SELECT * FROM members WHERE id = ${id} AND status = 'active'`.pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(Rows)))
  return row
}, protect)

export const requireOwner = Effect.fnUntraced(function* (sql: SQL, settings: Config, actor: string) {
  if ((yield* lookupMember(sql, settings, actor))?.role !== "owner") return yield* forbidden()
})

const invalidate = Effect.fnUntraced(function* (sql: SQL, id: string) {
  yield* sql`DELETE FROM exchanges WHERE actor = ${id}`
  yield* sql`DELETE FROM telegram_intake_codes WHERE actor = ${id}`
  yield* sql`DELETE FROM callback_codes WHERE json_extract(intent, '$.actor') = ${id}`
  yield* sql`DELETE FROM diagnostic_codes WHERE actor = ${id}`
  yield* sql`DELETE FROM diagnostic_results WHERE actor = ${id}`
  yield* sql`DELETE FROM subscriptions WHERE actor = ${id}`
})

export function membership({ sql, bot, audit }: Records, settings: Config) {
  const reconcile = Effect.gen(function* () {
    const ids = configured(settings)
    const retired = yield* sql<{ id: string }>`UPDATE members SET status = 'removed', revision = revision + 1
      WHERE id IN ${sql.in(ids)} AND status <> 'removed' RETURNING id`
    for (const { id } of retired) {
      yield* invalidate(sql, id)
      yield* audit("system", "member.deployment-override", id)
    }
    const owners = sql`SELECT id FROM members WHERE status = 'active' AND role = 'owner'`
    const admins = sql.in([...settings.admins])
    yield* sql`DELETE FROM exchanges WHERE actor NOT IN ${admins} AND actor NOT IN (${owners})`
    yield* sql`DELETE FROM telegram_intake_codes WHERE actor NOT IN ${admins} AND actor NOT IN (${owners})`
    yield* sql`DELETE FROM callback_codes WHERE json_extract(intent,'$.actor') NOT IN ${admins}
      AND json_extract(intent,'$.actor') NOT IN (${owners})`
    yield* sql`DELETE FROM diagnostic_codes WHERE actor NOT IN ${admins} AND actor NOT IN (${owners})`
    yield* sql`DELETE FROM diagnostic_results WHERE actor NOT IN ${admins} AND actor NOT IN (${owners})`
  }).pipe(sql.withTransaction, protect)

  const list = Effect.fn("Members.list")(function* (actor: string) {
    yield* requireOwner(sql, settings, actor)
    const rows = yield* sql`SELECT * FROM members ORDER BY id`.pipe(Effect.flatMap(Schema.decodeUnknownEffect(Rows)))
    return [
      ...configured(settings).map((id): Assignment => ({
        id, role: roleFor(settings, id)!, revision: 0, botIds: null, status: "active",
      })),
      ...rows.filter((row) => !roleFor(settings, row.id)),
    ]
  }, sql.withTransaction, protect)

  const commit = Effect.fn("Members.commit")(function* (actor: string, input: Assignment) {
    yield* requireOwner(sql, settings, actor)
    const row = yield* Schema.decodeUnknownEffect(Change)(input).pipe(Effect.mapError(invalid))
    if (roleFor(settings, row.id) || !settings.admins.size) return yield* forbidden()
    if ((row.role === "operator") !== (row.botIds !== null)) return yield* invalid()
    if (row.status === "active") for (const id of row.botIds ?? []) yield* bot(id)
    const [existing] = yield* sql<{ revision: number }>`SELECT revision FROM members WHERE id = ${row.id}`
    if ((existing?.revision ?? 0) !== row.revision || (!existing && row.status !== "active")) {
      return yield* new GatewayError({ kind: "Conflict" })
    }
    const updated = { ...row, revision: row.revision + 1, botIds: row.botIds && JSON.stringify(row.botIds) }
    yield* sql`INSERT OR REPLACE INTO members ${sql.insert(updated)}`
    yield* invalidate(sql, row.id)
    yield* audit(actor, "member." + row.status, row.id, { ...row, revision: updated.revision, outcome: "saved" })
  }, sql.withTransaction, protect)
  const change = Effect.fn("Members.change")(function* (actor: string, input: Assignment) {
    const result = yield* commit(actor, input).pipe(Effect.result)
    if (result._tag === "Success") return
    // Record a rejected, well-formed change outside the rolled-back transaction.
    if (Schema.is(MemberId)(actor) && Schema.is(Change)(input)) {
      yield* audit(actor, "member.declined", input.id, {
        role: input.role, status: input.status, revision: input.revision, outcome: result.failure.kind,
      }).pipe(Effect.catch(() => Effect.logWarning("Unable to record declined member change")))
    }
    return yield* result.failure
  })
  return { reconcile, list, change }
}
