import { lookupMember } from "../members.ts"
import { randomUUID } from "node:crypto"
import { Clock, Effect, Schema } from "effect"
import type { Records } from "../../database/records.ts"
import type { Secret, Vault, Settings } from "../contracts.ts"
import { Actor, Intent, unauthorized } from "./schema.ts"

const lifetime = 5 * 60_000
const Exchanged = Schema.Array(Schema.Struct({
  actor: Actor,
  intent: Schema.fromJsonString(Intent),
}))

export const exchanges = ({ sql, audit }: Records, vault: Vault["Service"], settings: Settings["Service"]) => {
  const issueCode = Effect.fnUntraced(function* (actor: string, intent: Intent) {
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

  const consume = Effect.fnUntraced(function* (code: Secret, purpose: "enroll" | "claim") {
    const now = yield* Clock.currentTimeMillis
    const [exchange] = yield* sql`DELETE FROM exchanges
      WHERE fingerprint = ${vault.fingerprint("code", code)} AND purpose = ${purpose} AND expiresAt > ${now}
      RETURNING actor, intent`.pipe(Effect.flatMap(Schema.decodeUnknownEffect(Exchanged)))
    if (!exchange) return yield* unauthorized()
    const member = yield* lookupMember(sql, settings, exchange.actor)
    if (member?.role !== "owner") return yield* unauthorized()
    return { ...exchange, actorRevision: member.revision }
  })

  const recheck = Effect.fnUntraced(function* (actor: string, revision: number) {
    const current = yield* lookupMember(sql, settings, actor)
    if (current?.role !== "owner" || current.revision !== revision) return yield* unauthorized()
  })
  return { issueCode, consume, recheck }
}
export type Exchanges = ReturnType<typeof exchanges>
