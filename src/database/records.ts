import { Clock, Effect, Schema } from "effect"
import { SqlClient } from "effect/sql"
import type { Target } from "../services/contracts.ts"
import { Actor, BotPolicyJson, Kind, Mode, PolicyJson, RelayAuth, invalid } from "../services/registry/schema.ts"

const Identity = {
  id: Schema.String,
  telegramId: Schema.String,
  username: Schema.String,
  mode: Mode,
  relayAuth: RelayAuth,
}
const Bot = Schema.Struct({
  ...Identity,
  status: Schema.Literals(["active", "disabled", "retired"]),
  revision: Schema.Int,
  tokenRevision: Schema.Int,
  policy: BotPolicyJson,
})
const Candidate = Schema.Struct({
  ...Identity,
  replaceId: Schema.NullOr(Schema.String),
  replaceRevision: Schema.NullOr(Schema.Int),
  ciphertext: Schema.NullOr(Schema.String),
  fingerprint: Schema.String,
})
const Credential = Schema.Struct({
  id: Schema.String,
  kind: Kind,
  label: Schema.String,
  status: Schema.Literals(["active", "disabled", "revoked"]),
  revision: Schema.Int,
  policy: PolicyJson,
  expiresAt: Schema.NullOr(Schema.Int),
  lastUsed: Schema.NullOr(Schema.Int),
  currentUsed: Schema.NullOr(Schema.Int),
  previousUsed: Schema.NullOr(Schema.Int),
  previousUntil: Schema.NullOr(Schema.Int),
  botIds: Schema.fromJsonString(Schema.Array(Schema.String)),
})

export type BotRow = typeof Bot.Type
export type CredentialRow = typeof Credential.Type

export const records = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  const bots = sql`SELECT id, telegramId, username, mode, relayAuth, status, revision,
    tokenRevision, policy FROM bots`
  const credentials = sql`SELECT id, kind, label, status, revision, policy, expiresAt, lastUsed,
    currentUsed, previousUsed, previousUntil,
    (SELECT json_group_array(botId) FROM bindings WHERE credentialId = c.id) AS botIds
    FROM credentials c`

  const bot = Effect.fnUntraced(function* (id: string, revision?: number) {
    const [row] = yield* sql`${bots} WHERE id = ${id}`.pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(Schema.Array(Bot))),
    )
    if (!row || row.status === "retired" || (revision !== undefined && row.revision !== revision)) {
      return yield* invalid()
    }
    return row
  })
  const credential = Effect.fnUntraced(function* ({ id, revision }: Target) {
    const [row] = yield* sql`${credentials} WHERE id = ${id} AND revision = ${revision}`.pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(Schema.Array(Credential))),
    )
    if (!row || row.status === "revoked") return yield* invalid()
    return row
  })

  const takeCandidate = Effect.fnUntraced(function* (target: Target) {
    if (target.revision !== 1) return yield* invalid()
    const now = yield* Clock.currentTimeMillis
    const [candidate] = yield* sql`DELETE FROM candidates
      WHERE id = ${target.id} AND expiresAt > ${now} RETURNING *`.pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(Schema.Array(Candidate))),
    )
    if (!candidate) return yield* invalid()
    return candidate
  })

  const audit = Effect.fnUntraced(function* (actor: string, action: string, target: string, changes?: object) {
    const at = yield* Clock.currentTimeMillis
    // Keep configured text out of audit history, including nested policy changes.
    const summary = changes ? JSON.stringify(changes, (key, value) => key === "templates" ? "[configured]" : value) : null
    yield* sql`INSERT INTO audit (at, actor, action, target, changes)
      VALUES (${at}, ${actor}, ${action}, ${target}, ${summary})`
  })

  return {
    sql, bot, credential, takeCandidate, audit,
    bots: sql`${bots} ORDER BY createdAt DESC, rowid DESC`.pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(Schema.Array(Bot))),
    ),
    candidates: Effect.fnUntraced(function* (now: number) {
      return yield* sql`SELECT id, telegramId, username, mode, relayAuth, replaceId
        FROM candidates WHERE expiresAt > ${now} ORDER BY expiresAt DESC, rowid DESC`.pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(Schema.Array(Schema.Struct({
          ...Identity,
          replaceId: Schema.NullOr(Schema.String),
        })))),
      )
    }),
    credentials: sql`${credentials} ORDER BY createdAt DESC, rowid DESC`.pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(Schema.Array(Credential))),
    ),
  }
})

export type Records = Effect.Success<typeof records>
export const Audits = Schema.Array(Schema.Struct({
  actor: Schema.Union([Actor, Schema.Literal("system")]),
  action: Schema.String,
  target: Schema.String,
  at: Schema.Int,
}))
