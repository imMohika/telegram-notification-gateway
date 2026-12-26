import { Clock, Effect, Redacted, Schema } from "effect"
import type { Records } from "../../database/records.ts"
import { validToken } from "../../security/vault.ts"
import { GatewayError } from "../contracts.ts"
import type { Auth, Method, Policy, Vault } from "../contracts.ts"
import { Mode, PolicyJson, protect, unauthorized } from "./schema.ts"

const Grants = Schema.Array(Schema.Struct({
  botId: Schema.String,
  telegramId: Schema.String,
  mode: Mode,
  ciphertext: Schema.NullOr(Schema.String),
  botPolicy: PolicyJson,
  credentialId: Schema.NullOr(Schema.String),
  credentialPolicy: Schema.NullOr(PolicyJson),
}))

const permitsChat = (policy: Policy, chatId: string) =>
  policy.destinations === "any" ||
  (policy.destinations === "allowlist" && policy.chats.includes(chatId))

export const authorization = ({ sql }: Records, vault: Vault["Service"]) => {
  const check = Effect.fnUntraced(function* (
    auth: Auth, method: Method, chatId?: string | null,
  ) {
    const token = Redacted.value(auth.token)
    if (!validToken(token) || token.startsWith(vault.controllerId + ":")) return yield* unauthorized()
    const fingerprint = vault.fingerprint("token", auth.token)
    const now = yield* Clock.currentTimeMillis
    const fields = sql`b.id AS botId, b.telegramId, b.mode, b.ciphertext, b.policy AS botPolicy`
    const credential = sql`SELECT ${fields}, c.id AS credentialId, c.policy AS credentialPolicy
      FROM credentials c JOIN bindings x ON c.id = x.credentialId JOIN bots b ON x.botId = b.id
      WHERE c.status = 'active' AND b.status = 'active'
      AND (c.expiresAt IS NULL OR c.expiresAt > ${now})`
    // Resolve all grants in one snapshot. A supplied relay key selects only that path.
    const query = auth.key !== null
      ? sql`${credential} AND b.mode = 'relay' AND b.relayAuth = 'key_required'
        AND x.tokenRevision = b.tokenRevision AND b.fingerprint = ${fingerprint}
        AND c.kind = 'relay' AND c.fingerprint = ${vault.fingerprint("relay", auth.key)}`
      : sql`${credential} AND b.mode = 'managed' AND c.kind = 'virtual'
        AND c.fingerprint = ${fingerprint} AND x.tokenRevision IS NULL
        UNION ALL SELECT ${fields}, NULL AS credentialId, NULL AS credentialPolicy
        FROM bots b WHERE b.mode = 'relay' AND b.relayAuth = 'token_only'
        AND b.status = 'active' AND b.fingerprint = ${fingerprint}`
    const grants = yield* query.pipe(Effect.flatMap(Schema.decodeUnknownEffect(Grants)))
    const grant = grants[0]
    if (!grant || grants.length !== 1 || grant.telegramId === vault.controllerId) return yield* unauthorized()
    const { botPolicy, credentialPolicy } = grant
    if (!botPolicy.methods.includes(method) || (credentialPolicy && !credentialPolicy.methods.includes(method))) {
      return yield* new GatewayError({ kind: "Forbidden" })
    }
    if (chatId !== undefined && method !== "getMe" && (
      !chatId || !permitsChat(botPolicy, chatId) ||
      (credentialPolicy && credentialPolicy.destinations !== "inherit" && !permitsChat(credentialPolicy, chatId))
    )) return yield* new GatewayError({ kind: "Forbidden" })

    let outgoing = auth.token
    if (grant.mode === "managed") {
      if (!grant.ciphertext) return yield* new GatewayError({ kind: "Unavailable" })
      outgoing = yield* vault.decrypt(grant.botId, grant.ciphertext)
    }
    return {
      token: outgoing,
      botId: grant.botId,
      credentialId: grant.credentialId,
      botLimit: grant.botPolicy.limit,
      credentialLimit: grant.credentialPolicy?.limit ?? null,
    }
  }, protect)

  return {
    authenticate: Effect.fn("Registry.authenticate")((auth: Auth, method: Method) => check(auth, method)),
    authorize: Effect.fn("Registry.authorize")((auth: Auth, method: Method, chatId: string | null) =>
      check(auth, method, chatId)),
  }
}
