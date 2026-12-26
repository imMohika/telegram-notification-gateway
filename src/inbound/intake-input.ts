import { Effect, Redacted, Schema } from "effect"
import { BotToken } from "../security/vault.ts"
import { GatewayError } from "../services/contracts.ts"
import { invalid, unauthorized } from "../services/registry/schema.ts"
import { readJson } from "../telegram/json.ts"

const positive = Schema.Int.check(Schema.isGreaterThan(0))
const unicode = Schema.makeFilter((value: string) => value.isWellFormed())
const opaque = Schema.NonEmptyString.check(Schema.isMaxLength(128), Schema.isPattern(/^[\x21-\x7e]+$/))
const callback = Schema.Struct({
  id: opaque,
  chat_instance: opaque,
  data: Schema.NonEmptyString.check(unicode, Schema.makeFilter((value) => Buffer.byteLength(value) <= 64)),
  game_short_name: Schema.optionalKey(Schema.Never),
  inline_message_id: Schema.optionalKey(Schema.Never),
  from: Schema.Struct({
    id: positive,
    is_bot: Schema.Literal(false),
    first_name: Schema.NonEmptyString.check(unicode, Schema.isMaxCodePoints(256)),
    username: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_]{1,64}$/))),
    language_code: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[A-Za-z0-9-]{1,64}$/))),
  }),
  message: Schema.Struct({
    message_id: positive,
    date: positive, // Telegram uses zero for an inaccessible message.
    business_connection_id: Schema.optionalKey(Schema.Never),
    chat: Schema.Struct({
      id: Schema.Int.check(Schema.makeFilter((value) => value !== 0)),
      type: Schema.Literals(["private", "group", "supergroup", "channel"]),
    }),
  }),
})
const update = Schema.Struct({ update_id: Schema.Natural, callback_query: Schema.Unknown })
const decodeUpdate = Schema.decodeUnknownOption(update, { onExcessProperty: "error" })
const decodeCallback = Schema.decodeUnknownOption(callback)
const decodeExchange = Schema.decodeUnknownEffect(Schema.Struct({ token: BotToken }), { onExcessProperty: "error" })

export interface IncomingClick {
  botId: string
  tokenRevision: number
  intakeRevision: number
  updateId: number
  queryId: string
  chatInstance: string
  chatId: string
  chatType: "private" | "group" | "supergroup" | "channel"
  messageId: number
  userId: string
  firstName: string
  username?: string
  languageCode?: string
  data: string
}

export const postPath = Effect.fnUntraced(function* (request: Request) {
  if (request.method !== "POST") return yield* new GatewayError({ kind: "MethodNotAllowed" })
  const url = new URL(request.url)
  if (request.url.includes("?") || request.url.includes("#") || request.headers.has("content-encoding")) {
    return yield* invalid()
  }
  return url.pathname
})

export const relayInput = Effect.fnUntraced(function* (request: Request) {
  if ((yield* postPath(request)) !== "/exchange/intake") return yield* invalid()
  const header = request.headers.get("authorization")
  const code = header && /^Bearer (ex_[a-zA-Z0-9_-]{43})$/i.exec(header)?.[1]
  if (!code) return yield* unauthorized()
  const { token } = yield* decodeExchange(yield* readJson(request)).pipe(Effect.mapError(invalid))
  return { code: Redacted.make(code), token: Redacted.make(token) }
})

// An authenticated Telegram webhook may receive updates queued before the
// callback-only filter took effect. Acknowledge them without routing anything.
export const clickInput = Effect.fnUntraced(function* (
  request: Request,
  registration: Pick<IncomingClick, "botId" | "tokenRevision" | "intakeRevision">,
): Effect.fn.Return<IncomingClick | null, GatewayError> {
  const parsed = decodeUpdate(yield* readJson(request))
  if (parsed._tag === "None") return null
  const query = decodeCallback(parsed.value.callback_query)
  if (query._tag === "None") return null
  const { from, message, id, data, chat_instance } = query.value
  return {
    ...registration,
    updateId: parsed.value.update_id,
    queryId: id,
    chatInstance: chat_instance,
    data,
    chatId: String(message.chat.id),
    chatType: message.chat.type,
    messageId: message.message_id,
    userId: String(from.id),
    firstName: from.first_name,
    ...(from.username !== undefined && { username: from.username }),
    ...(from.language_code !== undefined && { languageCode: from.language_code }),
  }
})
