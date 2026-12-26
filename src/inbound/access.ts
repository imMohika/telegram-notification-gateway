import { Clock, Effect, Schema } from "effect"
import type { SqlClient } from "effect/sql"
import { GatewayError, type Access, type Method } from "../services/contracts.ts"
import { scopeDenial } from "../services/policy.ts"
import { BotPolicyJson, PolicyJson } from "../services/registry/schema.ts"

export const forbidden = () => new GatewayError({ kind: "Forbidden" })
export const conflict = () => new GatewayError({ kind: "Conflict" })
export const busy = () => new GatewayError({ kind: "RateLimited", retryAfter: 5 })
export type Recipient = Pick<Access, "botId" | "credentialId">
export const UserIds = Schema.Array(Schema.String.check(
  Schema.isPattern(/^[1-9]\d{0,15}$/),
  Schema.makeFilter((value) => Number.isSafeInteger(Number(value))),
)).check(Schema.isBetweenLength(1, 100), Schema.isUnique())

export const Rules = Schema.Struct({
  users: Schema.NullOr(UserIds),
  singleUse: Schema.Boolean,
  ttl: Schema.Int.check(Schema.isBetween({ minimum: 60, maximum: 604800 })),
})
export type Rules = typeof Rules.Type

const Grant = Schema.Struct({
  botId: Schema.String,
  credentialId: Schema.NullOr(Schema.String),
  tokenRevision: Schema.Int,
  botRevision: Schema.Int,
  credentialRevision: Schema.NullOr(Schema.Int),
  intakeRevision: Schema.Int,
  botPolicy: BotPolicyJson,
  credentialPolicy: Schema.NullOr(PolicyJson),
  id: Schema.NullOr(Schema.String),
  mode: Schema.NullOr(Schema.Literals(["poll", "webhook"])),
  rules: Schema.NullOr(Schema.fromJsonString(Rules)),
  endpoint: Schema.NullOr(Schema.String),
})
export type Grant = typeof Grant.Type

// The same relational check governs configuration, send, receipt and each
// subsequent delivery. No full token is needed to recheck a relay binding.
export const grants = (sql: SqlClient.SqlClient, controllerId: string) => Effect.fnUntraced(function* (
  { botId, credentialId }: Recipient,
) {
  const now = yield* Clock.currentTimeMillis
  const [row] = yield* sql`SELECT b.id AS botId, b.tokenRevision, b.revision AS botRevision,
    i.revision AS intakeRevision, b.policy AS botPolicy, c.id AS credentialId, c.policy AS credentialPolicy,
    c.revision AS credentialRevision, d.id, d.mode, d.rules, d.endpoint
    FROM bots b JOIN telegram_intake i ON i.botId = b.id AND i.tokenRevision = b.tokenRevision
    LEFT JOIN bindings x ON x.botId = b.id AND x.credentialId = ${credentialId}
    LEFT JOIN credentials c ON c.id = x.credentialId
    LEFT JOIN callback_channels d ON d.botId = b.id AND d.owner = ${credentialId ?? ""}
    WHERE b.id = ${botId} AND b.telegramId <> ${controllerId} AND b.status = 'active' AND i.state = 'active'
    AND NOT EXISTS (SELECT 1 FROM lockdowns WHERE active = 1 AND (scope = 'gateway'
      OR (scope = 'bot' AND target = b.id) OR (scope = 'credential' AND target = c.id)))
    AND (
      (${credentialId} IS NULL AND b.mode = 'relay' AND b.relayAuth = 'token_only')
      OR (c.id = ${credentialId} AND c.status = 'active' AND (c.expiresAt IS NULL OR c.expiresAt > ${now})
        AND ((b.mode = 'managed' AND c.kind = 'virtual' AND x.tokenRevision IS NULL)
          OR (b.mode = 'relay' AND b.relayAuth = 'key_required' AND c.kind = 'relay'
            AND x.tokenRevision = b.tokenRevision))))`.pipe(Effect.flatMap(Schema.decodeUnknownEffect(Schema.Array(Grant))))
  return row
})

export function permitted(grant: Grant, method: Method, chatId: string, threadId: number | null) {
  if (!grant.id || !grant.rules || scopeDenial(grant.botPolicy, grant.credentialPolicy, method, chatId)) return false
  if (grant.botPolicy.templateNames || grant.credentialPolicy?.templateNames) return false
  if (grant.mode === "poll" && scopeDenial(grant.botPolicy, grant.credentialPolicy, "getUpdates")) return false
  return [grant.botPolicy, grant.credentialPolicy].every((p) => !p?.topics ||
    (threadId !== null && p.topics.includes(chatId + ":" + threadId)))
}
