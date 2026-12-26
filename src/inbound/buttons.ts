import { randomBytes } from "node:crypto"
import { Effect, Schema } from "effect"
import { GatewayError, type Method, type Payload, type TelegramResponse } from "../services/contracts.ts"
import { inlineMarkup, type CallbackAnswer, type InlineMarkup } from "../telegram/schema.ts"

export interface ButtonBinding {
  readonly id: string
  readonly data: string
}

// Only server-side constructors can mark a request as ready for Telegram.
// No JSON field or multipart key can supply a symbol.
const prepared = Symbol("gateway/Telegram/prepared")

export function canDispatch(method: Method, payload: Payload) {
  if (method === "getUpdates" || payload.poll || payload.answer) return false
  const kind = prepared in payload ? payload[prepared] : undefined
  if (method === "answerCallbackQuery") return kind === "answer"
  return kind !== "answer" && (!payload.markup?.inline_keyboard.length || kind === "buttons")
}

// Call only after resolving the caller's scoped callback ID to Telegram's ID.
export function answerPayload({ callback_query_id, text, show_alert }: CallbackAnswer): Payload {
  return Object.freeze({
    [prepared]: "answer",
    chatId: null, units: 0, body: JSON.stringify({ callback_query_id, text, show_alert }),
  })
}

const jsonBody = Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown))
const unavailable = () => new GatewayError({ kind: "Unavailable" })

// Generate fresh handles after idempotency checks. Keep the caller's original
// JSON or form untouched, including the file references used for hashing.
export const prepareButtons = Effect.fn("Inbound.prepareButtons")(function* (
  payload: Payload,
): Effect.fn.Return<{ payload: Payload; buttons: readonly ButtonBinding[] }, GatewayError> {
  const rows = payload.markup?.inline_keyboard
  if (!rows?.length) return { payload, buttons: [] }
  const buttons: ButtonBinding[] = []
  const markup: InlineMarkup = yield* Effect.try({
    try: () => ({
      inline_keyboard: rows.map((row) => row.map(({ text, callback_data }) => {
        const id = "cb_" + randomBytes(18).toString("base64url")
        buttons.push({ id, data: callback_data })
        return { text, callback_data: id }
      })),
    }),
    catch: unavailable,
  })

  let body: string | FormData
  if (typeof payload.body === "string") {
    const fields = yield* Schema.decodeUnknownEffect(jsonBody)(payload.body).pipe(Effect.mapError(unavailable))
    body = JSON.stringify({ ...fields, reply_markup: markup })
  } else if (payload.body instanceof FormData) {
    body = new FormData()
    for (const [name, part] of payload.body.entries()) {
      if (name !== "reply_markup") body.append(name, part)
    }
    body.set("reply_markup", JSON.stringify(markup))
  } else return yield* unavailable()
  const outbound = { ...payload, body, markup, [prepared]: "buttons" }
  return { payload: outbound, buttons }
})

const isMessage = Schema.is(Schema.Struct({
  ok: Schema.Literal(true), result: Schema.Record(Schema.String, Schema.Unknown),
}))
const isMarkup = Schema.is(inlineMarkup)

// A Telegram Message can contain other messages, for example a reply target
// sent by a different credential. Only expose this dispatch's own keyboard.
export const restoreButtons = Effect.fn("Inbound.restoreButtons")(function* (
  response: TelegramResponse, buttons: readonly ButtonBinding[],
): Effect.fn.Return<TelegramResponse, GatewayError> {
  return yield* Effect.tryPromise({
    try: async () => {
      const json: unknown = await response.clone().json()
      const result = isMessage(json) ? json.result : undefined
      const known = new Map(buttons.map(({ id, data }) => [id, data]))
      let changed = false
      const body = JSON.stringify(json, function(key, value: unknown) {
        if (key === "reply_markup") {
          changed = true
          if (this !== result || !isMarkup(value) ||
            value.inline_keyboard.some((row) => row.some(({ callback_data }) => !known.has(callback_data)))) {
            return undefined
          }
        }
        if (key === "callback_data") {
          changed = true
          return typeof value === "string" ? known.get(value) : undefined
        }
        return value
      })
      if (!changed) return response
      const headers = new Headers(response.headers)
      headers.delete("content-length")
      return Object.assign(new Response(body, { status: response.status, headers }), {
        ...(response.telegramOk !== undefined && { telegramOk: response.telegramOk }),
        ...(response.sentMessage && { sentMessage: response.sentMessage }),
      })
    },
    catch: () => new GatewayError({ kind: "Upstream" }),
  })
})
