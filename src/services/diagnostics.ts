import { Clock, Context, Effect, Layer, Redacted, Schema } from "effect"
import { records } from "../database/records.ts"
import { sendAuthorized } from "../gateway/queued.ts"
import { Inbox } from "../inbound/inbox.ts"
import { webhookAdmin } from "../inbound/intake-telegram.ts"
import { preparePayload } from "../telegram/payload.ts"
import {
  ChatIds, GatewayError, Registry, Settings, Telegram, Vault, failures, type Access, type Activity, type ExchangeProof, type Secret,
} from "./contracts.ts"
import { exchangeLinks } from "./exchange-links.ts"
import { incident } from "./incidents.ts"
import { requireOwner } from "./members.ts"
import { networkRules } from "./networks.ts"
import { applyPolicy, credentialLimit, scopeDenial } from "./policy.ts"
import { checkLockdown, isLocked } from "./registry/reliability.ts"
import { Actor, invalid, protect, unauthorized } from "./registry/schema.ts"

const Inspection = Schema.Struct({
  botId: Schema.String, botRevision: Schema.Int,
  credentialId: Schema.NullOr(Schema.String), credentialRevision: Schema.NullOr(Schema.Int),
  chatId: Schema.NullOr(Schema.String), channel: Schema.NullOr(Schema.String), send: Schema.Boolean,
})
export type Inspection = typeof Inspection.Type
const conflict = () => new GatewayError({ kind: "Conflict" })
const forbidden = () => new GatewayError({ kind: "Forbidden" })
const day = 86_400_000

const make = Effect.gen(function* () {
  const db = yield* records
  const { sql } = db
  const settings = yield* Settings
  const vault = yield* Vault
  const links = exchangeLinks(vault, "code")
  const telegram = yield* Telegram
  const api = yield* webhookAdmin
  const registry = yield* Registry
  const inbox = yield* Inbox
  const context = yield* Effect.context<Effect.Services<ReturnType<typeof sendAuthorized>>>()

  const contextKey = (actor: string, input: Inspection) => vault.fingerprint("ownership", Redacted.make(
    JSON.stringify(["diagnostics", actor, input.botId, input.botRevision, input.credentialId, input.credentialRevision,
      input.chatId, input.channel]),
  ))

  const inspect = Effect.fn("Diagnostics.inspect")(function* (
    actor: string, botId: string, credentialId: string | null, chatId: string | null,
  ) {
    yield* requireOwner(sql, settings, actor)
    const bot = yield* db.bot(botId)
    const now = yield* Clock.currentTimeMillis
    const credential = credentialId ? (yield* db.credentials).find((c) => c.id === credentialId) : null
    if (credentialId !== null && !credential?.botIds.includes(botId)) return yield* forbidden()
    const [destination] = yield* sql<{ id: string; mode: string; pending: number; dead: number }>`
      SELECT d.id,d.mode,count(e.id) FILTER (WHERE e.state IN ('ready','sending','poll')) AS pending,
        count(e.id) FILTER (WHERE e.state = 'dead') AS dead FROM callback_channels d
        LEFT JOIN callback_events e ON d.id = e.channel AND e.expiresAt > ${now}
        WHERE d.botId = ${botId} AND d.owner = ${credentialId ?? ""} GROUP BY d.id`
    const filter = credentialId ? sql`AND credentialId = ${credentialId}` : sql``
    const [stats] = yield* sql<{ last: number | null; failed: number }>`
      SELECT max(at) FILTER (WHERE outcome = 'accepted' AND method LIKE 'send%') AS last,
        count(*) FILTER (WHERE at > ${now - day} AND outcome IN ('failed','rejected','unknown')) AS failed
      FROM activity WHERE botId = ${botId} ${filter}`
    const [latest] = yield* sql<{ requestId: string }>`SELECT requestId FROM activity
      WHERE botId = ${botId} ${filter} AND at > ${now - day} AND outcome IN ('failed','rejected','unknown')
      ORDER BY at DESC LIMIT 1`
    const intent: Inspection = {
      botId, botRevision: bot.revision, credentialId, credentialRevision: credential?.revision ?? null,
      chatId, channel: destination?.id ?? null, send: false,
    }
    const [result] = yield* sql<{ summary: string; at: number; state: string | null; answer: number }>`
      SELECT d.summary,d.at,e.state,e.query IS NULL AS answer FROM diagnostic_results d
      LEFT JOIN callback_events e ON d.eventId = e.id WHERE d.contextKey = ${contextKey(actor, intent)}
      AND d.credentialId IS ${credentialId} AND d.actor = ${actor} AND d.at > ${now - day} ORDER BY d.at DESC,d.rowid DESC LIMIT 1`
    const rules = yield* networkRules(sql, botId, credentialId)
    const denial = chatId ? scopeDenial(bot.policy, credential?.policy ?? null, "sendMessage", chatId) : null
    if (chatId !== null && (!Schema.is(ChatIds)([chatId]) || denial)) return yield* forbidden()
    const locked = yield* isLocked(sql, botId, credentialId)
    const blocked = locked ? "Lockdown active. Review recovery controls before testing."
      : bot.status !== "active" ? "Bot inactive."
      : !credential && (bot.mode === "managed" || bot.relayAuth !== "token_only") ? "Open a credential for a delivery test."
      : credential && (credential.status !== "active" || (credential.expiresAt !== null && credential.expiresAt <= now)
        || (bot.mode === "relay" && bot.relayAuth !== "key_required")) ? "Credential inactive."
      : rules.bot || rules.credential ? "Test unavailable. Use the consumer from an allowed IP."
      : bot.policy.templateNames || credential?.policy.templateNames || bot.policy.topics || credential?.policy.topics
      ? "Test unavailable. Use the consumer with its template or topic." : null
    return {
      intent, blocked, locked, canSend: !blocked && !!chatId, label: credential?.label ?? (bot.mode === "managed" ? "Managed" : "Relay"),
      last: stats?.last ?? null, failed: stats?.failed ?? 0, reference: latest?.requestId,
      mode: destination?.mode ?? "off", pending: destination?.pending ?? 0, dead: destination?.dead ?? 0,
      checkedAt: result?.at ?? null,
      result: result && result.summary + (result.state ? "\nClick · " + result.state +
        (result.answer ? " · answer window closed or claimed" : " · answer pending") : ""),
    }
  }, sql.withTransaction, protect)

  const current = Effect.fnUntraced(function* (actor: string, input: Inspection) {
    const { botId, credentialId, chatId, send } = input
    const { intent, canSend } = yield* inspect(actor, botId, credentialId, chatId)
    if (intent.botRevision !== input.botRevision || intent.credentialRevision !== input.credentialRevision ||
      intent.channel !== input.channel || (send && !canSend)) return yield* conflict()
    yield* checkLockdown(sql, botId, credentialId)
    const bot = yield* db.bot(botId, input.botRevision)
    if (bot.status !== "active" || bot.telegramId === vault.controllerId) return yield* forbidden()
    const [stored] = yield* sql<{ ciphertext: string | null; fingerprint: string; urlKey: string | null; state: string | null }>`
      SELECT b.ciphertext,b.fingerprint,i.urlKey,i.state FROM bots b LEFT JOIN telegram_intake i
      ON b.id = i.botId AND b.tokenRevision = i.tokenRevision WHERE b.id = ${botId}`
    if (!stored) return yield* forbidden()
    const policy = credentialId ? (yield* db.credential({ id: credentialId, revision: input.credentialRevision! })).policy : null
    return { bot, stored, policy }
  }, sql.withTransaction, protect)

  const perform = Effect.fn("Diagnostics.perform")(function* (actor: string, input: Inspection, relay?: Secret) {
    const { botId, credentialId, chatId, channel } = input
    const { bot, stored, policy } = yield* current(actor, input)
    const token = stored.ciphertext ? yield* vault.decrypt(bot.id, stored.ciphertext) : relay
    if (!token || vault.fingerprint("token", token) !== stored.fingerprint) return yield* unauthorized()
    const id = crypto.randomUUID()
    const at = yield* Clock.currentTimeMillis
    yield* db.audit(actor, input.send ? "diagnostics.test" : "diagnostics.check", botId, { credentialId, reference: id })
    let summary: string
    if (!input.send) {
      const identity = yield* telegram.verify(token).pipe(Effect.result)
      if (identity._tag === "Failure") {
        const refused = identity.failure.kind === "Unauthorized"
        if (refused) yield* incident(sql, "bot_disconnected", botId, credentialId)
        summary = refused ? "Telegram rejected authentication. Verify or replace the token."
          : "Telegram check unavailable. Check connectivity and retry."
      } else {
        const hook = yield* api.inspect(token).pipe(Effect.result)
        const webhook = hook._tag === "Failure" ? "Unavailable"
          : !Redacted.value(hook.success) ? "No webhook"
          : stored.urlKey === vault.fingerprint("intake-url", hook.success) ? "Gateway webhook" : "Other webhook"
        const rights = chatId ? yield* api.rights(token, chatId, bot.telegramId).pipe(Effect.orElseSucceed(() => "Unavailable"))
          : "No destination selected"
        summary = ["Telegram reachable · Authentication verified", "Webhook · " + webhook,
          "Posting · " + rights, rights === "Denied" && "Check the bot’s posting permissions.",
          stored.state === "active" && webhook !== "Gateway webhook" && "Review callback intake. No webhook was changed.",
        ].filter(Boolean).join("\n")
      }
    } else {
      const entry: Activity = { requestId: id, at, botId, credentialId, method: "sendMessage",
        category: null, durationMs: 0, status: 499, outcome: "denied" }
      const access: Access = { botId, credentialId, token, tokenRevision: bot.tokenRevision, botPolicy: bot.policy,
        credentialPolicy: policy, botLimit: bot.policy.limit, credentialLimit: credentialLimit(policy) }
      const payload = yield* preparePayload("sendMessage", {
        chat_id: chatId, text: "Gateway delivery test",
        ...(channel ? { reply_markup: { inline_keyboard: [[{ text: "Confirm test", callback_data: "tng-test." + id }]] } } : {}),
      })
      const authorized = yield* applyPolicy(bot.policy, policy, "sendMessage", payload)
      if ((yield* inbox.prepare(access, "sendMessage", authorized)) !== channel) return yield* conflict()
      yield* current(actor, input)
      const result = yield* sendAuthorized(access, "sendMessage", authorized, entry, channel).pipe(
        Effect.provideContext(context), Effect.result)
      if (result._tag === "Success") {
        entry.status = result.success.status
        summary = entry.outcome === "accepted" ? (result.success.headers.has("x-gateway-callbacks")
          ? "Test delivered. Button inactive. Review callback setup." : "Test delivered." + (channel ? " Click the button and refresh." : ""))
          : "Telegram declined delivery. Check destination permissions."
      } else {
        entry.status = failures[result.failure.kind]
        entry.category = result.failure.kind
        summary = entry.outcome === "unknown" ? "Delivery unknown. Check the destination before retrying."
          : "Test blocked. Check policy, quotas and callback configuration."
      }
      entry.durationMs = (yield* Clock.currentTimeMillis) - at
      yield* registry.record(entry).pipe(Effect.catch(() => Effect.logWarning("Test activity unavailable")))
    }
    summary += "\nReference · " + id
    yield* Effect.logInfo("Controller diagnostic completed").pipe(Effect.annotateLogs({ reference: id, botId, credentialId }))
    yield* sql`INSERT INTO diagnostic_results (id,botId,credentialId,actor,at,summary,channel,contextKey)
      VALUES (${id},${botId},${credentialId},${actor},${at},${summary},${input.send ? channel : null},${contextKey(actor, input)})`
      .pipe(Effect.catch(() => Effect.logWarning("Unable to persist diagnostic summary")))
    return summary
  }, protect)

  const run = Effect.fn("Diagnostics.run")(function* (actor: string, input: Inspection, exchangeId?: string) {
    const intent = yield* Schema.decodeUnknownEffect(Inspection)(input).pipe(Effect.mapError(invalid))
    const { bot } = yield* current(actor, intent)
    if (bot.mode === "managed") return yield* perform(actor, intent)
    const { code, fingerprint, expiresAt } = links.issue(actor, yield* Clock.currentTimeMillis, exchangeId)
    yield* sql.withTransaction(Effect.gen(function* () {
      yield* current(actor, intent)
      yield* sql`INSERT INTO diagnostic_codes(fingerprint,actor,intent,expiresAt)
        VALUES (${fingerprint},${actor},${JSON.stringify(intent)},${expiresAt})`
      yield* db.audit(actor, "diagnostics.requested", bot.id, { send: intent.send })
    }))
    return code
  }, protect)

  const exchange = Effect.fn("Diagnostics.exchange")(function* (code: ExchangeProof, token: Secret) {
    const now = yield* Clock.currentTimeMillis
    const fingerprint = yield* links.resolve(code, now)
    const [item] = yield* sql`DELETE FROM diagnostic_codes WHERE fingerprint = ${fingerprint}
      AND expiresAt > ${now} RETURNING actor,intent`.pipe(Effect.flatMap(Schema.decodeUnknownEffect(Schema.Array(
        Schema.Struct({ actor: Actor, intent: Schema.fromJsonString(Inspection) }),
      ))))
    if (!item) return yield* unauthorized()
    yield* perform(item.actor, item.intent, token)
  }, protect)
  return { inspect, run, exchange }
})
export class Diagnostics extends Context.Service<Diagnostics, Effect.Success<typeof make>>()("gateway/Diagnostics") {}
export const DiagnosticsLive = Layer.effect(Diagnostics, make)
