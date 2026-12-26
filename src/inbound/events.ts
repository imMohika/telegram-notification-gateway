import { Array, Clock, Effect, Redacted, Schema } from "effect"
import type { SqlClient } from "effect/sql"
import { Method, type Access, type Activity, type GatewayError, type Payload, type SentMessage, type Vault } from "../services/contracts.ts"
import { scopeDenial } from "../services/policy.ts"
import { invalid, protect } from "../services/registry/schema.ts"
import { busy, conflict, forbidden, grants, permitted } from "./access.ts"
import type { ButtonBinding } from "./buttons.ts"
import type { IncomingClick } from "./intake.ts"

const day = 86_400_000
const answerWindow = 2500
const Button = Schema.Struct({
  botId: Schema.String, credentialId: Schema.NullOr(Schema.String), channel: Schema.String,
  threadId: Schema.NullOr(Schema.Int), method: Method, ciphertext: Schema.String, expiresAt: Schema.Int,
})
export const EventRow = Schema.Struct({
  id: Schema.String, channel: Schema.String, sequence: Schema.Int,
  method: Method, threadId: Schema.NullOr(Schema.Int), ciphertext: Schema.String,
  query: Schema.NullOr(Schema.String), answerBy: Schema.Int, attempts: Schema.Int, expiresAt: Schema.Int,
})
export type EventRow = typeof EventRow.Type
export const eventRows = Schema.decodeUnknownEffect(Schema.Array(EventRow))
const content = Schema.fromJsonString(Schema.Struct({
  update_id: Schema.Int,
  callback_query: Schema.Struct({
    id: Schema.String, data: Schema.String, chat_instance: Schema.String,
    from: Schema.Struct({
      id: Schema.Int, first_name: Schema.String, is_bot: Schema.Literal(false),
      username: Schema.optionalKey(Schema.String), language_code: Schema.optionalKey(Schema.String),
    }),
    message: Schema.Struct({
      message_id: Schema.Int, date: Schema.Literal(0),
      chat: Schema.Struct({ id: Schema.Int, type: Schema.String }),
    }),
  }),
}))
export type CallbackUpdate = typeof content.Type
export const decodeUpdate = Schema.decodeUnknownEffect(content)
export const eventContext = (purpose: "event" | "query", row: Pick<EventRow, "id" | "channel" | "sequence">) =>
  JSON.stringify(["callback", purpose, row.channel, row.id, row.sequence])
const buttonContext = (channel: string, handle: string) => "callback:button:" + channel + ":" + handle

export function routing(sql: SqlClient.SqlClient, vault: Vault["Service"]) {
  const grantFor = grants(sql, vault.controllerId)
  const key = (...items: readonly unknown[]) => vault.fingerprint("callback", Redacted.make(JSON.stringify(items)))
  const chatKey = (botId: string, chatId: string) => key("chat", botId, chatId)
  const capacity = Effect.fnUntraced(function* (channel: string, n: number) {
    const [counts] = yield* sql<{ total: number; own: number }>`SELECT (SELECT count(*) FROM callback_buttons) AS total,
      count(*) AS own FROM callback_buttons WHERE channel = ${channel}`
    if (!counts || counts.total + n > 200_000 || counts.own + n > 20_000) return yield* busy()
  })
  const prepare = Effect.fn("Inbox.prepare")(function* (access: Access, method: Method, payload: Payload) {
    if (!payload.markup?.inline_keyboard.length) return null
    if (!payload.chatId || payload.chatId.startsWith("@")) return yield* invalid()
    const grant = yield* grantFor(access)
    if (!grant?.id || grant.tokenRevision !== access.tokenRevision ||
      !permitted(grant, method, payload.chatId, payload.threadId ?? null)) return yield* forbidden()
    return grant.id
  }, protect)

  const clear = Effect.fn("Inbox.clear")(function* (access: Access, chatId: string, messageId: number) {
    yield* sql`DELETE FROM callback_buttons WHERE channel IN
      (SELECT id FROM callback_channels WHERE botId = ${access.botId} AND owner = ${access.credentialId ?? ""})
      AND chatKey = ${chatKey(access.botId, chatId)} AND messageId = ${messageId}`
  }, protect)

  // Serialize edits to each message through the response and final database
  // write. Disable the old handles *before* dispatch. Only a definite refusal
  // can restore them. A crash or timeout must never revive a removed button.
  const edits = new Set<string>()
  const withEdit = Effect.fn("Inbox.edit")(function* <A, R>(
    access: Access, payload: Payload, entry: Activity, send: Effect.Effect<A, GatewayError, R>,
  ) {
    if (!payload.messageId || !payload.chatId) return yield* invalid()
    const chat = chatKey(access.botId, payload.chatId)
    const identity = chat + "/" + payload.messageId
    const lock = crypto.randomUUID()
    const acquire = Effect.gen(function* () {
      if (edits.has(identity)) return yield* conflict()
      edits.add(identity)
    })
    const suspend = sql`UPDATE callback_buttons SET editLock = ${lock} WHERE channel IN
      (SELECT id FROM callback_channels WHERE botId = ${access.botId} AND owner = ${access.credentialId ?? ""})
      AND chatKey = ${chat} AND messageId = ${payload.messageId} AND editLock IS NULL`.pipe(protect)
    return yield* Effect.acquireUseRelease(acquire, () => suspend.pipe(Effect.andThen(send)), () =>
      Effect.gen(function* () {
        if (entry.outcome === "denied" || entry.outcome === "rejected") {
          yield* sql`UPDATE callback_buttons SET editLock = NULL WHERE editLock = ${lock}`.pipe(
            Effect.catch(() => Effect.logError("Unable to restore buttons after an edit refusal")),
          )
        }
      }).pipe(Effect.ensuring(Effect.sync(() => { edits.delete(identity) }))))
  })

  const bind = Effect.fn("Inbox.bind")(function* (
    access: Access, method: Method, payload: Payload, message: SentMessage,
    channel: string, buttons: readonly ButtonBinding[],
  ) {
    const chatId = String(message.chat.id)
    const messageId = message.message_id
    const thread = message.message_thread_id ?? payload.threadId ?? null
    const grant = yield* grantFor(access)
    if (grant?.id !== channel || !grant.rules || access.tokenRevision !== grant.tokenRevision ||
      payload.chatId !== chatId || (payload.messageId !== undefined && payload.messageId !== messageId) ||
      !permitted(grant, method, chatId, thread)) return yield* forbidden()
    const expiresAt = (yield* Clock.currentTimeMillis) + grant.rules.ttl * 1000
    const buttonRows = yield* Effect.forEach(buttons, Effect.fnUntraced(function* (button) {
      const handle = key("handle", button.id)
      return {
        handle, channel, chatKey: chatKey(access.botId, chatId), messageId, threadId: thread,
        method, expiresAt, ciphertext: yield* vault.encrypt(buttonContext(channel, handle), Redacted.make(button.data)),
      }
    }))
    yield* clear(access, chatId, messageId)
    if (!Array.isArrayNonEmpty(buttonRows)) return yield* invalid()
    yield* capacity(channel, buttonRows.length)
    yield* sql`INSERT INTO callback_buttons ${sql.insert(buttonRows)}`
  }, sql.withTransaction, protect)

  const accept = Effect.fn("Inbox.accept")(function* (click: IncomingClick) {
    const now = yield* Clock.currentTimeMillis
    // Check before the route, since a single-use button may already be gone.
    // A redelivery must never race the original handler to answer the query.
    const updateKey = key("update", click.botId, click.updateId)
    const queryKey = key("query", click.botId, click.queryId)
    const [duplicate] = yield* sql`SELECT 1 FROM callback_seen WHERE updateKey = ${updateKey} OR queryKey = ${queryKey}`
    if (duplicate) return undefined
    const handle = key("handle", click.data)
    const [button] = yield* sql`SELECT k.*, d.botId, NULLIF(d.owner, '') AS credentialId
      FROM callback_buttons k JOIN callback_channels d ON d.id = k.channel
      WHERE k.handle = ${handle} AND d.botId = ${click.botId}
        AND k.chatKey = ${chatKey(click.botId, click.chatId)} AND k.messageId = ${click.messageId}
        AND k.editLock IS NULL AND k.expiresAt > ${now}`.pipe(Effect.flatMap(Schema.decodeUnknownEffect(Schema.Array(Button))))
    if (!button) return null
    const grant = yield* grantFor(button)
    if (!grant?.rules || grant.id !== button.channel || grant.tokenRevision !== click.tokenRevision ||
      grant.intakeRevision !== click.intakeRevision || !permitted(grant, button.method, click.chatId, button.threadId) ||
      (grant.rules.users && !grant.rules.users.includes(click.userId))) return null
    const channel = grant.id
    const [seen] = yield* sql`INSERT OR IGNORE INTO callback_seen (updateKey, queryKey, expiresAt)
      VALUES (${updateKey}, ${queryKey}, ${Math.max(now + 2 * day, button.expiresAt)})
      RETURNING updateKey`
    if (!seen) return undefined
    const [space] = yield* sql<{ total: number; own: number }>`SELECT (SELECT count(*) FROM callback_events) AS total,
      count(*) AS own FROM callback_events WHERE channel = ${channel}`
    if (!space || space.total >= 50_000 || space.own >= 5_000) return yield* busy()
    if (grant.rules.singleUse) yield* sql`DELETE FROM callback_buttons WHERE handle = ${handle}`
    const [counter] = yield* sql<{ last: number }>`INSERT INTO callback_sequences (botId, owner, last)
      VALUES (${click.botId}, ${button.credentialId ?? ""}, 1)
      ON CONFLICT(botId, owner) DO UPDATE SET last = last + 1 RETURNING last`
    if (!counter) return yield* busy()
    const id = crypto.randomUUID()
    const sequence = counter.last
    const data = yield* vault.decrypt(buttonContext(channel, handle), button.ciphertext)
    const event: CallbackUpdate = {
      update_id: sequence,
      callback_query: {
        id, chat_instance: click.chatInstance, data: Redacted.value(data),
        from: {
          id: Number(click.userId), first_name: click.firstName, is_bot: false,
          ...(click.username && { username: click.username }),
          ...(click.languageCode && { language_code: click.languageCode }),
        },
        message: { date: 0, message_id: click.messageId, chat: { id: Number(click.chatId), type: click.chatType } },
      },
    }
    const identity = { id, channel, sequence }
    const ciphertext = yield* vault.encrypt(eventContext("event", identity), Redacted.make(JSON.stringify(event)))
    const canAnswer = !scopeDenial(grant.botPolicy, grant.credentialPolicy, "answerCallbackQuery", click.chatId)
    const query = canAnswer
      ? yield* vault.encrypt(eventContext("query", identity), Redacted.make(click.queryId)) : null
    yield* sql`INSERT INTO callback_events ${sql.insert({
      ...identity, ciphertext, query, method: button.method, threadId: button.threadId, answerBy: now + answerWindow,
      state: grant.mode === "poll" ? "poll" : "ready", nextAt: now, expiresAt: now + day,
    })}`
    if (event.callback_query.data.startsWith("tng-test.")) {
      yield* sql`UPDATE diagnostic_results SET eventId = ${id} WHERE id = ${event.callback_query.data.slice(9)}
        AND channel = ${channel} AND eventId IS NULL`
    }
    return { id, wait: canAnswer, mode: grant.mode }
  }, sql.withTransaction, protect)

  const fallback = Effect.fn("Inbox.fallback")(function* (id: string) {
    const [won] = yield* sql`UPDATE callback_events SET query = NULL WHERE id = ${id} AND query IS NOT NULL RETURNING id`
    return won !== undefined
  }, protect)

  return { prepare, withEdit, admit: (channel: string, n: number) => capacity(channel, n).pipe(protect), bind, clear, accept, fallback }
}

export const acknowledgementDelay = answerWindow
