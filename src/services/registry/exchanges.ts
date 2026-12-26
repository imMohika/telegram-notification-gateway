import { lookupMember } from "../members.ts"
import { randomUUID } from "node:crypto"
import { Clock, Effect, Redacted, Schema } from "effect"
import type { Records } from "../../database/records.ts"
import type { ExchangeProof, Secret, Vault, Settings } from "../contracts.ts"
import { Actor, Intent, protect, unauthorized } from "./schema.ts"

const lifetime = 5 * 60_000
const Exchanged = Schema.Array(Schema.Struct({
  id: Schema.String,
  actor: Actor,
  intent: Schema.fromJsonString(Intent),
}))

export const exchanges = ({ sql, audit }: Records, vault: Vault["Service"], settings: Settings["Service"]) => {
  const issueCode = Effect.fnUntraced(function* (actor: string, intent: Intent) {
    // The server assigns the future record ID here. After the exchange is
    // consumed the controller can open that exact record, even for duplicate labels.
    const id = randomUUID()
    const code = vault.generate("code")
    const expiresAt = (yield* Clock.currentTimeMillis) + lifetime
    const purpose = intent.op === "enroll" ? "enroll" : "claim"
    yield* sql`INSERT INTO exchanges (id, actor, purpose, fingerprint, intent, expiresAt)
      VALUES (${id}, ${actor}, ${purpose}, ${vault.fingerprint("code", code)},
      ${JSON.stringify(intent)}, ${expiresAt})`
    yield* audit(actor, intent.op + ".requested", id)
    return code
  })

  const exchangeId = Effect.fnUntraced(function* (code: Secret) {
    const now = yield* Clock.currentTimeMillis
    const [row] = yield* sql<{ id: string }>`SELECT id FROM exchanges
      WHERE fingerprint = ${vault.fingerprint("code", code)} AND expiresAt > ${now}`
    if (!row) return yield* unauthorized()
    return row.id
  }, protect)

  const consume = Effect.fnUntraced(function* (code: ExchangeProof, purpose: "enroll" | "claim") {
    const now = yield* Clock.currentTimeMillis
    // Both transports compete for the same row. The public reference alone
    // grants nothing. Mini App requests must match the verified issuing owner.
    const match = Redacted.isRedacted(code)
      ? sql`fingerprint = ${vault.fingerprint("code", code)}`
      : sql`id = ${code.exchangeId} AND actor = ${code.actor}`
    const [exchange] = yield* sql`DELETE FROM exchanges
      WHERE ${match} AND purpose = ${purpose} AND expiresAt > ${now}
      RETURNING id, actor, intent`.pipe(Effect.flatMap(Schema.decodeUnknownEffect(Exchanged)))
    if (!exchange) return yield* unauthorized()
    const member = yield* lookupMember(sql, settings, exchange.actor)
    if (member?.role !== "owner") return yield* unauthorized()
    return { ...exchange, actorRevision: member.revision }
  })

  const recheck = Effect.fnUntraced(function* (actor: string, revision: number) {
    const current = yield* lookupMember(sql, settings, actor)
    if (current?.role !== "owner" || current.revision !== revision) return yield* unauthorized()
  })
  return { issueCode, exchangeId, consume, recheck }
}
export type Exchanges = ReturnType<typeof exchanges>
