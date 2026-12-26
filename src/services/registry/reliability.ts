import { Effect, Schema } from "effect"
import type { SqlClient } from "effect/sql"
import type { Records } from "../../database/records.ts"
import { GatewayError, type Settings } from "../contracts.ts"
import { requireOwner } from "../members.ts"
import { invalid, protect } from "./schema.ts"

const Scope = Schema.Literals(["gateway", "bot", "credential"])
const Change = Schema.Struct({
  active: Schema.Boolean,
  revision: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
})

export const isLocked = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient, botId: string, credentialId: string | null,
) {
  const locked = yield* sql`SELECT 1 FROM lockdowns WHERE active = 1 AND (
    scope = 'gateway' OR (scope = 'bot' AND target = ${botId})
    OR (scope = 'credential' AND target = ${credentialId})) LIMIT 1`
  return locked.length > 0
}, protect)

export const checkLockdown = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient, botId: string, credentialId: string | null,
) {
  if (yield* isLocked(sql, botId, credentialId)) return yield* new GatewayError({ kind: "Forbidden" })
})

export const lockdownControl = ({ sql, bot, audit }: Records, settings: Settings["Service"]) =>
  Effect.fn("Registry.lockdown")(function* (
    actor: string, scope: typeof Scope.Type, id: string, change?: typeof Change.Type,
  ) {
    yield* requireOwner(sql, settings, actor)
    if (!Schema.is(Scope)(scope) || (scope === "gateway") !== (id === "")) return yield* invalid()
    if (scope === "bot") yield* bot(id)
    if (scope === "credential") {
      const row = yield* sql`SELECT 1 FROM credentials WHERE id = ${id} AND status <> 'revoked'`
      if (!row.length) return yield* invalid()
    }
    const [row] = yield* sql<{ revision: number; active: number }>`SELECT revision, active FROM lockdowns
      WHERE scope = ${scope} AND target = ${id}`
    const state = { revision: row?.revision ?? 0, active: Boolean(row?.active) }
    if (!change) return state
    if (!Schema.is(Change)(change)) return yield* invalid()
    if (change.revision !== state.revision || change.active === state.active) {
      return yield* new GatewayError({ kind: "Conflict" })
    }
    const next = { revision: state.revision + 1, active: change.active }
    yield* sql`INSERT OR REPLACE INTO lockdowns(scope, target, revision, active)
      VALUES (${scope}, ${id}, ${next.revision}, ${Number(next.active)})`
    if (change.active) {
      const filter = scope === "bot" ? sql`AND botId = ${id}`
        : scope === "credential" ? sql`AND credentialId = ${id}` : sql``
      // Never replay pending sends after recovery. Keep in-flight outcomes
      // authoritative, but fence their optional 429 retry across an unlock.
      yield* sql`UPDATE deliveries SET state = 'failed', status = 403, ciphertext = NULL, reserved = 0
        WHERE async = 1 AND state = 'queued' ${filter}`
      yield* sql`UPDATE deliveries SET status = 403 WHERE async = 1 AND state = 'sending' ${filter}`
    }
    yield* audit(actor, change.active ? "lockdown.start" : "lockdown.end", id || "gateway", { scope, ...next })
    return next
  }, sql.withTransaction, protect)
