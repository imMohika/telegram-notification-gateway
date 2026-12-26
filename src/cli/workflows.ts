import { createHash, createHmac } from "node:crypto"
import { SqliteClient } from "@effect/sql-sqlite-bun"
import { Clock, Effect, FileSystem, Redacted, Schema } from "effect"
import { Reactivity } from "effect/reactivity"
import { pushHeaders, pushIdPattern, verifyPush } from "../inbound/push-signature.ts"
import type { Secret } from "../services/contracts.ts"
import { strictJson } from "../telegram/json.ts"
import { ClientError, GatewayClient, fail, type Caller } from "./client.ts"

const id = Schema.String.check(Schema.isPattern(/^[a-zA-Z0-9_-]{1,40}$/))
const chat = Schema.String.check(Schema.isPattern(/^-?[1-9][0-9]{0,15}$/), Schema.makeFilter((v) => Number.isSafeInteger(Number(v))))
const text = Schema.NonEmptyString.check(Schema.isMaxCodePoints(4000))
const batchInput = Schema.Struct({
  id, items: Schema.Array(Schema.Struct({ chat_id: chat, text })).check(
    Schema.isBetweenLength(1, 100),
    Schema.makeFilter((items) => new Set(items.map((item) => item.chat_id)).size === items.length),
  ),
})
const positive = Schema.Int.check(Schema.isGreaterThan(0))
const incidentInput = Schema.Struct({
  id, chat_id: chat, text,
  users: Schema.Array(positive).check(Schema.isUnique(), Schema.isBetweenLength(1, 100)),
})
const eventInput = Schema.Struct({
  event_id: Schema.String.check(Schema.isPattern(pushIdPattern)),
  timestamp: Schema.String.check(Schema.isPattern(/^(?:0|[1-9]\d{0,11})$/)),
  signature: Schema.String.check(Schema.isPattern(/^v1=[a-f0-9]{64}$/)),
  body: Schema.String.check(Schema.makeFilter((value) => value.isWellFormed())),
})
const update = Schema.Struct({
  synthetic: Schema.optionalKey(Schema.Literal(false)),
  callback_query: Schema.Struct({
    id: Schema.String, data: Schema.String,
    from: Schema.Struct({ id: positive, is_bot: Schema.Literal(false) }),
    message: Schema.Struct({ message_id: positive, chat: Schema.Struct({ id: Schema.Int }) }),
  }),
})

const read = Effect.fnUntraced(function* <S extends Schema.Top>(path: string, schema: S) {
  const fs = yield* FileSystem.FileSystem
  const info = yield* fs.stat(path)
  if (info.type !== "File" || info.size > 2_000_000n) return yield* fail("Workflow")
  const data = yield* strictJson(yield* fs.readFileString(path))
  return yield* Schema.decodeUnknownEffect(schema, { onExcessProperty: "error" })(data)
})

// A local ledger outlives the gateway's idempotency window. Committing the
// reservation before the HTTP call also fences interrupted CLI invocations.
const journal = Effect.fnUntraced(function* (path: string, caller: Caller) {
  if (!path || path === ":memory:" || path.startsWith("file:")) return yield* fail("Workflow")
  const fs = yield* FileSystem.FileSystem
  const file = yield* fs.open(path, { flag: "a", mode: 0o600 })
  const info = yield* file.stat
  if (info.type !== "File" || (process.platform !== "win32" && (info.mode & 0o077))) return yield* fail("Workflow")
  const sql = yield* SqliteClient.make({ filename: path, busyTimeout: "1 second" })
  yield* sql`CREATE TABLE IF NOT EXISTS notification_steps (
    id TEXT PRIMARY KEY, digest TEXT NOT NULL, messageId INTEGER, eventKey TEXT UNIQUE
  ) STRICT`
  const client = yield* GatewayClient
  const lookup = (step: string, event: string, chatId: string) =>
    createHash("sha256").update(JSON.stringify(["tng:v1", step, event, chatId])).digest("hex")
  const digest = (fields: object) => createHmac("sha256", Redacted.value(caller.token))
    .update(JSON.stringify([caller.origin, caller.key ? Redacted.value(caller.key) : null, fields])).digest("hex")
  const load = Effect.fnUntraced(function* (key: string) {
    const [row] = yield* sql<{ digest: string; messageId: number | null }>`
      SELECT digest, messageId FROM notification_steps WHERE id = ${key}`
    return row
  })
  const send = Effect.fnUntraced(function* (
    key: string, body: Parameters<GatewayClient["Service"]["notify"]>[2], binding?: object, eventId?: string,
  ) {
    const signature = digest([body, binding])
    const eventKey = eventId ? digest(["event", eventId]) : null
    const created = yield* sql`INSERT OR IGNORE INTO notification_steps(id,digest,eventKey)
      VALUES (${key},${signature},${eventKey}) RETURNING id`
    if (!created.length) {
      const row = yield* load(key)
      if (!row || row.digest !== signature) return "conflict"
      return row.messageId === null ? "unknown" : row.messageId === 0 ? "buttons inactive" : "already delivered"
    }
    const result = yield* client.notify(caller, key, body).pipe(Effect.result)
    if (result._tag === "Failure") {
      const error = result.failure.kind
      if (error === "Inactive") {
        yield* sql`UPDATE notification_steps SET messageId = 0 WHERE id = ${key}`
        return "buttons inactive"
      }
      if (error === "Rejected" || error === "Rate" || error === "Origin" || error === "Token") {
        yield* sql`DELETE FROM notification_steps WHERE id = ${key} AND messageId IS NULL`
        return error === "Rate" ? "rate limited" : "denied"
      }
      return "unknown"
    }
    yield* sql`UPDATE notification_steps SET messageId = ${result.success} WHERE id = ${key}`
    return "delivered"
  })
  return { send, load, lookup, digest }
})

const safe = (error: unknown) => error instanceof ClientError ? error : fail("Workflow")
export const batch = Effect.fn("cli.batch")(function* (caller: Caller, input: string, state: string) {
  const config = yield* read(input, batchInput)
  const { lookup, send } = yield* journal(state, caller)
  return yield* Effect.forEach(config.items, (item) => send(lookup("batch", config.id, item.chat_id), item))
}, Effect.scoped, Effect.provide(Reactivity.layer), Effect.mapError(safe))

const button = (text: string, action: string) => ({ inline_keyboard: [[{ text, callback_data: action }]] })

export const incident = Effect.fn("cli.incident")(function* (
  caller: Caller, input: string, state: string, event?: { path: string; key: Secret },
) {
  const config = yield* read(input, incidentInput)
  const { chat_id, text, id } = config
  const { lookup, send, load, digest } = yield* journal(state, caller)
  const step = (stage: string) => lookup("incident:" + stage, id, chat_id)
  const initial = { chat_id, text, reply_markup: button("Acknowledge", "ack:" + id) }
  if (!event) return yield* send(step("open"), initial, config)
  const receipt = yield* read(event.path, eventInput)
  const bytes = new TextEncoder().encode(receipt.body)
  const headers = new Headers({
    [pushHeaders.id]: receipt.event_id, [pushHeaders.timestamp]: receipt.timestamp,
    [pushHeaders.signature]: receipt.signature,
  })
  const verified = verifyPush(Redacted.value(event.key), headers, bytes, yield* Clock.currentTimeMillis)
  if (!verified || verified.startsWith("sim_")) return yield* fail("Workflow")
  const decoded = yield* Schema.decodeUnknownEffect(update)(yield* strictJson(receipt.body))
  const click = decoded.callback_query
  const open = yield* load(step("open"))
  if (!open?.messageId || open.digest !== digest([initial, config]) || verified !== click.id ||
    String(click.message.chat.id) !== chat_id || open.messageId !== click.message.message_id ||
    !config.users.includes(click.from.id)) return yield* fail("Workflow")
  const ack = click.data === "ack:" + id
  if (!ack && (click.data !== "resolve:" + id || (yield* load(step("ack")))?.messageId !== open.messageId)) {
    return yield* fail("Workflow")
  }
  const action = ack ? "Acknowledged" : "Resolved"
  return yield* send(step(ack ? "ack" : "resolve"), {
    chat_id, message_id: open.messageId, text: text + "\n" + action + " by Telegram user " + click.from.id,
    reply_markup: ack ? button("Resolve", "resolve:" + id) : { inline_keyboard: [] },
  }, { verified }, verified)
}, Effect.scoped, Effect.provide(Reactivity.layer), Effect.mapError(safe))
