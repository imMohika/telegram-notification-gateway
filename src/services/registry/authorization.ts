import { Clock, Effect, Redacted, Schema } from "effect"
import type { Records } from "../../database/records.ts"
import { validToken } from "../../security/vault.ts"
import { GatewayError } from "../contracts.ts"
import { credentialLimit, scopeDenial } from "../policy.ts"
import { incident } from "../incidents.ts"
import { checkNetworks } from "../networks.ts"
import { checkLockdown } from "./reliability.ts"
import type { Auth, Method, QueuedIdentity, Vault } from "../contracts.ts"
import { BotPolicyJson, Mode, PolicyJson, protect, unauthorized } from "./schema.ts"

const Grants = Schema.Array(Schema.Struct({
  botId: Schema.String,
  telegramId: Schema.String,
  tokenRevision: Schema.Int,
  mode: Mode,
  ciphertext: Schema.NullOr(Schema.String),
  botPolicy: BotPolicyJson,
  credentialId: Schema.NullOr(Schema.String),
  credentialPolicy: Schema.NullOr(PolicyJson),
  currentVersion: Schema.Int,
  firstReplacementUse: Schema.Int,
}))

export const authorization = ({ sql }: Records, vault: Vault["Service"]) => {
  const check = Effect.fnUntraced(function* (
    auth: Auth | QueuedIdentity, method: Method, chatId?: string | null,
  ) {
    const queued = "fingerprint" in auth
    if (!queued) {
      const token = Redacted.value(auth.token)
      if (!validToken(token) || token.startsWith(vault.controllerId + ":")) return yield* unauthorized()
    }
    const fingerprint = queued ? auth.fingerprint : vault.fingerprint("token", auth.token)
    const version = !queued && auth.key ? vault.fingerprint("relay", auth.key) : fingerprint
    const now = yield* Clock.currentTimeMillis
    const fields = sql`b.id AS botId, b.telegramId, b.tokenRevision, b.mode, b.ciphertext, b.policy AS botPolicy`
    const credential = sql`SELECT ${fields}, c.id AS credentialId, c.policy AS credentialPolicy,
      c.fingerprint = ${version} AS currentVersion,
      c.currentUsed IS NULL AND c.previousUntil IS NOT NULL AS firstReplacementUse
      FROM credentials c JOIN bindings x ON c.id = x.credentialId JOIN bots b ON x.botId = b.id
      WHERE c.status = 'active' AND b.status = 'active'
      AND (c.fingerprint = ${version} OR (c.previousFingerprint = ${version} AND c.previousUntil > ${now}))
      AND (c.expiresAt IS NULL OR c.expiresAt > ${now})`
    // Resolve all grants in one snapshot. A supplied relay key selects only that path.
    const query = queued
      ? sql`${credential} AND b.mode = 'managed' AND b.id = ${auth.botId}
        AND c.id = ${auth.credentialId} AND c.kind = 'virtual'
        AND x.tokenRevision IS NULL`
      : auth.key !== null
      ? sql`${credential} AND b.mode = 'relay' AND b.relayAuth = 'key_required'
        AND x.tokenRevision = b.tokenRevision AND b.fingerprint = ${fingerprint}
        AND c.kind = 'relay'`
      : sql`${credential} AND b.mode = 'managed' AND c.kind = 'virtual'
        AND x.tokenRevision IS NULL
        UNION ALL SELECT ${fields}, NULL AS credentialId, NULL AS credentialPolicy, 0, 0
        FROM bots b WHERE b.mode = 'relay' AND b.relayAuth = 'token_only'
        AND b.status = 'active' AND b.fingerprint = ${fingerprint}`
    const grants = yield* query.pipe(Effect.flatMap(Schema.decodeUnknownEffect(Grants)))
    const grant = grants[0]
    if (!grant || grants.length !== 1 || grant.telegramId === vault.controllerId) return yield* unauthorized()
    yield* checkLockdown(sql, grant.botId, grant.credentialId)
    yield* checkNetworks(sql, grant.botId, grant.credentialId, auth.clientIp)
    const { botPolicy, credentialPolicy } = grant
    if (scopeDenial(botPolicy, credentialPolicy, method, chatId)) {
      return yield* new GatewayError({ kind: "Forbidden" })
    }
    const token = grant.mode === "managed" && grant.ciphertext
      ? yield* vault.decrypt(grant.botId, grant.ciphertext)
      : !queued && grant.mode === "relay" ? auth.token : null
    if (!token) return yield* unauthorized()
    if (grant.credentialId) {
      // These timestamps reflect successful authorization, independent of
      // Telegram's response or a subsequent quota or payload rejection.
      if (grant.currentVersion) {
        yield* sql`UPDATE credentials SET currentUsed = ${now} WHERE id = ${grant.credentialId}
          AND (currentUsed IS NULL OR currentUsed < ${now})`
        if (grant.firstReplacementUse) yield* incident(sql, "replacement_used", grant.botId, grant.credentialId)
      } else {
        yield* sql`UPDATE credentials SET previousUsed = ${now} WHERE id = ${grant.credentialId}
          AND (previousUsed IS NULL OR previousUsed < ${now})`
      }
    }
    return {
      token, botPolicy, credentialPolicy,
      botId: grant.botId,
      tokenRevision: grant.tokenRevision,
      credentialId: grant.credentialId,
      botLimit: botPolicy.limit,
      credentialLimit: credentialLimit(credentialPolicy),
    }
  }, sql.withTransaction, protect)

  return {
    authorizeQueued: Effect.fn("Registry.authorizeQueued")((identity: QueuedIdentity, chatId: string | null) =>
      check(identity, "sendMessage", chatId)),
    authenticate: Effect.fn("Registry.authenticate")((auth: Auth, method: Method) => check(auth, method)),
    authorize: Effect.fn("Registry.authorize")((auth: Auth, method: Method, chatId: string | null) =>
      check(auth, method, chatId)),
  }
}
