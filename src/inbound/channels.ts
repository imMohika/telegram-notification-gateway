import { lookupMember } from "../services/members.ts"
import { randomBytes } from "node:crypto"
import { Clock, Context, Effect, Layer, Redacted, Schema } from "effect"
import { records } from "../database/records.ts"
import { Settings, Vault, type ExchangeProof, type Result, type Secret } from "../services/contracts.ts"
import { exchangeLinks } from "../services/exchange-links.ts"
import { scopeDenial } from "../services/policy.ts"
import { Actor, invalid, protect, unauthorized } from "../services/registry/schema.ts"
import { conflict, forbidden, grants, Rules, type Grant, type Recipient } from "./access.ts"
import { Push } from "./push-transport.ts"

const Target = Schema.Struct({
  botId: Schema.NonEmptyString, credentialId: Schema.NullOr(Schema.NonEmptyString),
  botRevision: Schema.Int, credentialRevision: Schema.NullOr(Schema.Int),
  intakeRevision: Schema.Int, id: Schema.NullOr(Schema.NonEmptyString),
})
type Target = typeof Target.Type
const Intent = Schema.Struct({ actor: Actor, target: Target, rules: Rules })
const IntentJson = Schema.fromJsonString(Intent)
const endpointInput = Schema.Struct({ url: Schema.NonEmptyString.check(Schema.isMaxLength(2048)) })
export const Endpoint = Schema.fromJsonString(Schema.Struct({ url: Schema.String, key: Schema.String }))
export const endpointContext = (id: string) => "callback:endpoint:" + id

interface Status {
  target: Target
  mode: "poll" | "webhook" | null
  rules: Rules | null
  pending: number
  dead: number
  lastStatus: number | null
  templatesOnly: boolean
  pollingAllowed: boolean
  answersAllowed: boolean
}

export class Channels extends Context.Service<Channels, {
  status: (recipient: Recipient) => Result<Status>
  configure: (actor: string, target: Target, mode: "poll" | "webhook" | "off", rules: Rules, exchangeId?: string) => Result<Secret | null>
  exchange: (code: ExchangeProof, input: unknown) => Result<Secret>
  redrive: (actor: string, target: Target) => Result<void>
}>()("gateway/Channels") {}

function targetOf(grant: Grant): Target {
  const { botId, credentialId, id, botRevision, credentialRevision, intakeRevision } = grant
  return { botId, credentialId, id, botRevision, credentialRevision, intakeRevision }
}

export const ChannelsLive = Layer.effect(Channels, Effect.gen(function* () {
  const settings = yield* Settings
  const vault = yield* Vault
  const links = exchangeLinks(vault, "callback")
  const push = yield* Push
  const { sql, audit } = yield* records
  const grantFor = grants(sql, vault.controllerId)
  const check = Effect.fnUntraced(function* (actor: string, target: Target) {
    if ((yield* lookupMember(sql, settings, actor))?.role !== "owner") return yield* forbidden()
    const grant = yield* grantFor(target)
    if (!grant || grant.botRevision !== target.botRevision || grant.credentialRevision !== target.credentialRevision ||
      grant.intakeRevision !== target.intakeRevision || grant.id !== target.id) return yield* conflict()
    return grant
  })

  const status = Effect.fn("Channels.status")(function* (recipient: Recipient) {
    const grant = yield* grantFor(recipient)
    if (!grant) return yield* forbidden()
    const now = yield* Clock.currentTimeMillis
    const [count] = yield* sql<{ pending: number; dead: number; lastStatus: number | null }>`SELECT
      count(*) FILTER (WHERE state IN ('poll','ready','sending')) AS pending,
      count(*) FILTER (WHERE state = 'dead') AS dead,
      (SELECT status FROM callback_events WHERE channel = ${grant.id} AND status IS NOT NULL
        AND expiresAt > ${now} ORDER BY sequence DESC LIMIT 1) AS lastStatus
      FROM callback_events WHERE channel = ${grant.id} AND expiresAt > ${now}`
    return {
      target: targetOf(grant), mode: grant.mode, rules: grant.rules,
      pending: count?.pending ?? 0, dead: count?.dead ?? 0, lastStatus: count?.lastStatus ?? null,
      templatesOnly: !!(grant.botPolicy.templateNames || grant.credentialPolicy?.templateNames),
      pollingAllowed: !scopeDenial(grant.botPolicy, grant.credentialPolicy, "getUpdates"),
      answersAllowed: !scopeDenial(grant.botPolicy, grant.credentialPolicy, "answerCallbackQuery"),
    }
  }, sql.withTransaction, protect)

  const replace = Effect.fnUntraced(function* (
    intent: typeof Intent.Type, mode: "poll" | "webhook" | "off", endpoint?: { url: string; key: string },
  ) {
    const { target, rules, actor } = intent
    const { botId, credentialId } = target
    const grant = yield* check(actor, target)
    if (mode === "poll" && scopeDenial(grant.botPolicy, grant.credentialPolicy, "getUpdates")) return yield* forbidden()
    yield* sql`DELETE FROM callback_codes WHERE botId = ${botId} AND owner = ${credentialId ?? ""}`
    if (target.id) yield* sql`DELETE FROM callback_channels WHERE id = ${target.id}`
    if (mode !== "off") {
      const id = crypto.randomUUID()
      const ciphertext = endpoint
        ? yield* vault.encrypt(endpointContext(id), Redacted.make(JSON.stringify(endpoint))) : null
      yield* sql`INSERT INTO callback_channels (id, botId, owner, mode, rules, endpoint)
        VALUES (${id}, ${botId}, ${credentialId ?? ""}, ${mode}, ${JSON.stringify(rules)}, ${ciphertext})`
    }
    yield* audit(actor, "callbacks." + mode, credentialId ?? botId, { botId, ...rules })
  })

  const configure = Effect.fn("Channels.configure")(function* (
    actor: string, target: Target, mode: "poll" | "webhook" | "off", rules: Rules, exchangeId?: string,
  ) {
    const intent = yield* Schema.decodeUnknownEffect(Intent)({ actor, target, rules }).pipe(Effect.mapError(invalid))
    if (mode !== "webhook") {
      yield* replace(intent, mode)
      return null
    }
    yield* check(actor, target)
    const { code, fingerprint, expiresAt } = links.issue(actor, yield* Clock.currentTimeMillis, exchangeId)
    const { botId, credentialId } = target
    yield* sql`INSERT OR REPLACE INTO callback_codes (fingerprint, botId, owner, intent, expiresAt)
      VALUES (${fingerprint}, ${botId}, ${credentialId ?? ""}, ${JSON.stringify(intent)}, ${expiresAt})`
    yield* audit(actor, "callbacks.issue", credentialId ?? botId, { botId })
    return code
  }, sql.withTransaction, protect)

  const redeem = Effect.fnUntraced(function* (fingerprint: string, url: string) {
    const now = yield* Clock.currentTimeMillis
    const [row] = yield* sql`DELETE FROM callback_codes WHERE fingerprint = ${fingerprint}
      AND expiresAt > ${now} RETURNING intent`.pipe(Effect.flatMap(Schema.decodeUnknownEffect(
        Schema.Array(Schema.Struct({ intent: IntentJson })),
      )))
    if (!row) return yield* unauthorized()
    const key = "wh_" + randomBytes(32).toString("base64url")
    yield* replace(row.intent, "webhook", { url, key })
    return Redacted.make(key)
  }, sql.withTransaction, protect)

  const exchange = Effect.fn("Channels.exchange")(function* (code: ExchangeProof, input: unknown) {
    const { url } = yield* Schema.decodeUnknownEffect(endpointInput, { onExcessProperty: "error" })(input)
      .pipe(Effect.mapError(invalid))
    const now = yield* Clock.currentTimeMillis
    const fingerprint = yield* links.resolve(code, now)
    // No network activity without an outstanding owner-issued code. Check it
    // again inside the write transaction after resolving the destination.
    const [row] = yield* sql`SELECT 1 FROM callback_codes WHERE fingerprint = ${fingerprint} AND expiresAt > ${now}`
    if (!row) return yield* unauthorized()
    yield* push.validate(Redacted.make(url))
    return yield* redeem(fingerprint, url)
  }, protect)

  const redrive = Effect.fn("Channels.redrive")(function* (actor: string, target: Target) {
    const grant = yield* check(actor, target)
    if (grant.mode !== "webhook") return yield* conflict()
    const now = yield* Clock.currentTimeMillis
    yield* sql`UPDATE callback_events SET state = 'ready', attempts = 0, nextAt = ${now}
      WHERE channel = ${grant.id} AND state = 'dead' AND expiresAt > ${now}`
    yield* audit(actor, "callbacks.retry", target.credentialId ?? target.botId, { botId: target.botId })
  }, sql.withTransaction, protect)

  return Channels.of({ status, configure, exchange, redrive })
}))
