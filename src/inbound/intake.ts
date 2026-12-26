import { lookupMember } from "../services/members.ts"
import { randomBytes, timingSafeEqual } from "node:crypto"
import { Clock, Context, Effect, Layer, Redacted, Schema, Semaphore } from "effect"
import { records } from "../database/records.ts"
import { validToken } from "../security/vault.ts"
import { GatewayError, Settings, Vault, type ExchangeProof, type Result, type Secret, type Target } from "../services/contracts.ts"
import { exchangeLinks } from "../services/exchange-links.ts"
import { Limits } from "../services/limits.ts"
import { Actor, Mode, invalid, protect, unauthorized } from "../services/registry/schema.ts"
import { clickInput, postPath, relayInput, type IncomingClick } from "./intake-input.ts"
import { webhookAdmin } from "./intake-telegram.ts"

export type { IncomingClick } from "./intake-input.ts"

export class Intake extends Context.Service<Intake, {
  status: (botId: string) => Result<{ enabled: boolean; pending: boolean; revision: number }>
  configure: (actor: string, target: Target, enable: boolean, revision: number, exchangeId?: string) => Result<Secret | null>
  redeem: (input: { code: ExchangeProof; token: Secret }) => Result<Response>
  exchange: (request: Request) => Result<Response>
  receive: (request: Request) => Result<IncomingClick | null>
}>()("gateway/inbound/Intake") {}

const positive = Schema.Int.check(Schema.isGreaterThan(0))
const intent = Schema.Struct({
  actor: Actor,
  target: Schema.Struct({ id: Schema.NonEmptyString, revision: positive }),
  enable: Schema.Boolean, revision: Schema.Natural,
})
type Intent = typeof intent.Type
const operation = Schema.Struct({
  mode: Mode, telegramId: Schema.String, fingerprint: Schema.String,
  ciphertext: Schema.NullOr(Schema.String), tokenRevision: positive, revision: Schema.Natural,
  state: Schema.Literals(["active", "pending", "disabled"]),
  urlKey: Schema.NullOr(Schema.String), previousUrlKey: Schema.NullOr(Schema.String),
})
type Operation = typeof operation.Type
const issued = Schema.Struct({
  botId: Schema.NonEmptyString, botRevision: positive, intakeRevision: positive,
  actor: Actor, enable: Schema.Literals([0, 1]),
})
const registration = Schema.Struct({
  botId: Schema.NonEmptyString, tokenRevision: positive, intakeRevision: positive,
  secretKey: Schema.String, state: Schema.Literals(["active", "pending"]),
})
const forbidden = () => new GatewayError({ kind: "Forbidden" })
const nonce = () => randomBytes(32).toString("base64url")
const equal = (left: string, right: string) => {
  const a = Buffer.from(left)
  const b = Buffer.from(right)
  return a.length === b.length && timingSafeEqual(a, b)
}

export const IntakeLive = Layer.effect(Intake, Effect.gen(function* () {
  const { sql, audit } = yield* records
  const settings = yield* Settings
  const vault = yield* Vault
  const links = exchangeLinks(vault, "intake-code")
  const limits = yield* Limits
  const telegram = yield* webhookAdmin
  // Serialize owner changes in our single process. SQLite stays available to
  // the rest of the gateway throughout both network calls.
  const exclusive = Semaphore.withPermit(yield* Semaphore.make(1))

  const status = Effect.fn("Intake.status")(function* (botId: string) {
    const [row] = yield* sql<{ revision: number; enabled: number; pending: number }>`
      SELECT i.revision, (i.state = 'active' AND i.tokenRevision = b.tokenRevision AND b.status = 'active') AS enabled,
        (i.state = 'pending' OR (i.state = 'active' AND i.tokenRevision <> b.tokenRevision)) AS pending
      FROM telegram_intake i JOIN bots b ON i.botId = b.id
      WHERE i.botId = ${botId} AND b.telegramId <> ${vault.controllerId}`
    return { enabled: row?.enabled === 1, pending: row?.pending === 1, revision: row?.revision ?? 0 }
  }, protect)

  const current = Effect.fnUntraced(function* ({ actor, target, revision }: Intent) {
    if ((yield* lookupMember(sql, settings, actor))?.role !== "owner") return yield* forbidden()
    const [bot] = yield* sql`SELECT b.mode, b.telegramId, b.ciphertext, b.fingerprint, b.tokenRevision,
      coalesce(i.revision, 0) AS revision, coalesce(i.state, 'disabled') AS state, i.urlKey, i.previousUrlKey
      FROM bots b LEFT JOIN telegram_intake i ON i.botId = b.id
      WHERE b.id = ${target.id} AND b.revision = ${target.revision} AND b.status = 'active'`.pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(Schema.Array(operation))),
    )
    if (!bot || bot.revision !== revision || bot.telegramId === vault.controllerId) return yield* unauthorized()
    return bot
  })

  const issue = Effect.fnUntraced(function* (action: Intent, exchangeId?: string) {
    const { target, actor, enable, revision } = action
    const bot = yield* current(action)
    const { code, fingerprint, expiresAt } = links.issue(actor, yield* Clock.currentTimeMillis, exchangeId)
    // Supersede outstanding confirmations without changing the installed hook.
    yield* sql`INSERT INTO telegram_intake (botId, tokenRevision, revision, state)
      VALUES (${target.id}, ${bot.tokenRevision}, 1, 'disabled')
      ON CONFLICT (botId) DO UPDATE SET revision = revision + 1`
    yield* sql`INSERT OR REPLACE INTO telegram_intake_codes
        (botId, botRevision, intakeRevision, actor, enable, fingerprint, expiresAt)
      VALUES (${target.id}, ${target.revision}, ${revision + 1}, ${actor}, ${enable ? 1 : 0},
        ${fingerprint}, ${expiresAt})`
    yield* audit(actor, enable ? "intake.enable.requested" : "intake.disable.requested", target.id)
    return code
  }, sql.withTransaction)

  const apply = Effect.fnUntraced(function* (action: Intent, bot: Operation, token: Secret) {
    const { target, actor, enable, revision } = action
    if (!validToken(Redacted.value(token)) || !Redacted.value(token).startsWith(bot.telegramId + ":") ||
      !equal(bot.fingerprint, vault.fingerprint("token", token))) return yield* unauthorized()

    const existing = yield* telegram.inspect(token)
    const previous = Redacted.value(existing) === "" ? null : vault.fingerprint("intake-url", existing)
    const ours = previous !== null && (previous === bot.urlKey || previous === bot.previousUrlKey)
    if (enable && previous !== null && !ours) return yield* forbidden()

    const url = Redacted.make(settings.publicOrigin + "/telegram/" + nonce())
    const header = Redacted.make(nonce())
    const urlKey = enable ? vault.fingerprint("intake-url", url) : null
    const secretKey = enable ? vault.fingerprint("intake-secret", header) : null
    // A timeout or interruption leaves an inert receipt. A fresh owner action
    // can reconcile the old and proposed URLs without ever storing either URL.
    yield* sql.withTransaction(Effect.gen(function* () {
      yield* current(action)
      yield* sql`INSERT INTO telegram_intake
          (botId, tokenRevision, revision, state, urlKey, secretKey, previousUrlKey)
        VALUES (${target.id}, ${bot.tokenRevision}, ${revision + 1}, 'pending', ${urlKey}, ${secretKey}, ${ours ? previous : null})
        ON CONFLICT (botId) DO UPDATE SET tokenRevision = excluded.tokenRevision, revision = excluded.revision,
          state = 'pending', urlKey = excluded.urlKey, secretKey = excluded.secretKey, previousUrlKey = excluded.previousUrlKey`
      yield* audit(actor, enable ? "intake.enabling" : "intake.disabling", target.id)
    }))

    if (enable) yield* telegram.install(token, url, header)
    else if (ours) yield* telegram.remove(token)

    yield* sql.withTransaction(Effect.gen(function* () {
      yield* current({ ...action, revision: revision + 1 })
      yield* sql`UPDATE telegram_intake SET state = ${enable ? "active" : "disabled"},
        revision = revision + 1, previousUrlKey = NULL WHERE botId = ${target.id}`
      yield* audit(actor, enable ? "intake.enabled" : "intake.disabled", target.id)
    }))
  })

  const configure = Effect.fn("Intake.configure")(function* (
    actor: string, target: Target, enable: boolean, revision: number, exchangeId?: string,
  ) {
    const action = yield* Schema.decodeUnknownEffect(intent)({ actor, target, enable, revision }).pipe(Effect.mapError(invalid))
    const bot = yield* current(action)
    if (!enable && bot.state === "disabled") return yield* invalid()
    if (bot.mode === "relay") return yield* issue(action, exchangeId)
    if (!bot.ciphertext) return yield* new GatewayError({ kind: "Unavailable" })
    yield* apply(action, bot, yield* vault.decrypt(target.id, bot.ciphertext))
    return null
  }, exclusive, protect)

  const redeem = Effect.fnUntraced(function* ({ code, token }: { code: ExchangeProof; token: Secret }) {
    const now = yield* Clock.currentTimeMillis
    const fingerprint = yield* links.resolve(code, now)
    const [grant] = yield* sql`DELETE FROM telegram_intake_codes WHERE expiresAt > ${now}
      AND fingerprint = ${fingerprint} RETURNING *`.pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(Schema.Array(issued))),
    )
    if (!grant || (yield* lookupMember(sql, settings, grant.actor))?.role !== "owner") return yield* unauthorized()
    const action: Intent = {
      actor: grant.actor, target: { id: grant.botId, revision: grant.botRevision },
      enable: grant.enable === 1, revision: grant.intakeRevision,
    }
    const bot = yield* current(action)
    if (bot.mode !== "relay") return yield* unauthorized()
    yield* apply(action, bot, token)
    return Response.json({ ok: true, result: { enabled: action.enable } }, { headers: { "cache-control": "no-store" } })
  }, exclusive, protect)

  const exchange = Effect.fn("Intake.exchange")(function* (request: Request) {
    yield* limits.exchange
    return yield* redeem(yield* relayInput(request))
  }, protect)

  const receive = Effect.fn("Intake.receive")(function* (request: Request) {
    const path = yield* postPath(request)
    const header = request.headers.get("x-telegram-bot-api-secret-token")
    if (!/^\/telegram\/[A-Za-z0-9_-]{43}$/.test(path) || !header || !/^[A-Za-z0-9_-]{43}$/.test(header)) {
      return yield* unauthorized()
    }
    const urlKey = vault.fingerprint("intake-url", Redacted.make(settings.publicOrigin + path))
    const [row] = yield* sql`SELECT i.botId, i.tokenRevision, i.revision AS intakeRevision, i.secretKey, i.state
      FROM telegram_intake i JOIN bots b ON b.id = i.botId
      WHERE i.urlKey = ${urlKey} AND i.state IN ('active', 'pending')
        AND b.status = 'active' AND b.tokenRevision = i.tokenRevision AND b.telegramId <> ${vault.controllerId}`.pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(Schema.Array(registration))),
    )
    if (!row || !equal(row.secretKey, vault.fingerprint("intake-secret", Redacted.make(header)))) {
      return yield* unauthorized()
    }
    // Telegram may deliver the first update before setWebhook returns.
    if (row.state === "pending") return yield* new GatewayError({ kind: "Unavailable" })
    const { botId, tokenRevision, intakeRevision } = row
    return yield* clickInput(request, { botId, tokenRevision, intakeRevision })
  }, protect)

  return Intake.of({ status, configure, redeem, exchange, receive })
}))
