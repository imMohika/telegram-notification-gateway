import { Effect, Layer, Redacted, Schema, Stream } from "effect"
import { FetchHttpClient, HttpClient, HttpClientRequest, type HttpClientResponse } from "effect/http"
import { canDispatch } from "../inbound/buttons.ts"
import { validToken } from "../security/vault.ts"
import { GatewayError, Method, Telegram, type Payload, type Secret } from "../services/contracts.ts"
import { invalid } from "./json.ts"

const validMethod = Schema.is(Method)
const upstreamError = () => new GatewayError({ kind: "Upstream" })
const responseLimit = 4 * 1024 * 1024

const botIdentity = Schema.Struct({
  id: Schema.Int.check(Schema.isGreaterThan(0)),
  username: Schema.NonEmptyString,
  is_bot: Schema.Literal(true),
})
const sentMessage = Schema.Struct({
  chat: Schema.Struct({ id: Schema.Int }),
  message_id: Schema.Int.check(Schema.isGreaterThan(0)),
  message_thread_id: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0))),
})
const envelope = Schema.Union([
  Schema.Struct({ ok: Schema.Literal(true), result: Schema.Unknown }),
  Schema.Struct({ ok: Schema.Literal(false), error_code: Schema.Int, description: Schema.String }),
])
const isEnvelope = Schema.is(envelope)

const readResponse = Effect.fnUntraced(function* (
  response: HttpClientResponse.HttpClientResponse,
  token: string,
) {
  const { status } = response
  if ((status >= 300 && status < 400) || status < 200 || status > 599) return yield* upstreamError()
  let size = 0
  const bytes = yield* response.stream.pipe(
    Stream.tap((chunk) => (size += chunk.byteLength) > responseLimit ? Effect.fail(upstreamError()) : Effect.void),
    Stream.mkArrayBuffer,
    Effect.mapError(upstreamError),
  )
  const json = yield* Effect.try({
    try: () => JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as unknown,
    catch: upstreamError,
  })
  if (!isEnvelope(json) || (json.ok && (status >= 400 || json.result === undefined))) {
    return yield* upstreamError()
  }
  // Keep the complete wire response. Never expose an upstream error that echoes
  // the managed token or the URL used to contact Telegram.
  const echoesToken = yield* Effect.try({
    try: () => JSON.stringify(json).includes(token),
    catch: upstreamError,
  })
  if (echoesToken) return yield* upstreamError()
  const retryAfter = response.headers["retry-after"]
  return { status, bytes, json, retryAfter }
})

export const TelegramLive = Layer.effect(Telegram, Effect.gen(function* () {
  const client = HttpClient.withScope(yield* HttpClient.HttpClient)

  const dispatch = Effect.fn("Telegram.dispatch")(function* (secret: Secret, method: Method, payload: Payload) {
    const token = Redacted.value(secret)
    if (!validToken(token) || !validMethod(method) || !canDispatch(method, payload)) return yield* invalid()
    yield* Effect.annotateCurrentSpan("telegram.method", method)
    const target = "https://api.telegram.org/bot" + token + "/" + method
    let request = HttpClientRequest.post(target).pipe(HttpClientRequest.acceptJson)
    const { body } = payload
    if (typeof body === "string") request = HttpClientRequest.bodyText(request, body, "application/json")
    else if (body instanceof FormData) request = HttpClientRequest.bodyFormData(request, body)
    else if (body !== null) return yield* invalid()

    const media = method === "sendPhoto" || method === "sendDocument" || method === "sendMediaGroup" ||
      (method === "sendRichMessage" && (payload.inspection?.richMarkup || payload.inspection?.media.length))
    const result = yield* client.execute(request).pipe(
      Effect.mapError(upstreamError),
      Effect.flatMap((response) => readResponse(response, token)),
      // The normal HTTP span would include Telegram's token-bearing path. Only
      // the enclosing method/status span should reach an exporter.
      Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual", credentials: "omit" }),
      Effect.scoped,
      Effect.timeoutOrElse({
        duration: media ? "90 seconds" : "15 seconds",
        orElse: () => Effect.fail(new GatewayError({ kind: "Timeout" })),
      }),
    )
    yield* Effect.annotateCurrentSpan("telegram.status", result.status)
    return result
  })

  const send = Effect.fnUntraced(function* (token: Secret, method: Method, payload: Payload) {
    const { bytes, status, json, retryAfter } = yield* dispatch(token, method, payload)
    if (method === "answerCallbackQuery" && json.ok && json.result !== true) return yield* upstreamError()
    const headers = new Headers({ "content-type": "application/json", "cache-control": "no-store" })
    if (retryAfter && /^\d+$/.test(retryAfter)) headers.set("retry-after", retryAfter)
    // Retain only identifiers needed to bind buttons and authorize edits.
    const sent = json.ok && (method === "sendMessage" || method === "sendRichMessage" || method === "sendPhoto" || method === "sendDocument" ||
      method === "editMessageText" || method === "editMessageReplyMarkup")
      ? Schema.decodeUnknownOption(sentMessage)(json.result)
      : undefined
    return Object.assign(new Response(bytes, { status, headers }), {
      telegramOk: json.ok, ...(sent?._tag === "Some" ? { sentMessage: sent.value } : {}),
    })
  })

  const verify = Effect.fn("Telegram.verify")(function* (token: Secret) {
    const { json } = yield* dispatch(token, "getMe", { body: null, chatId: null, units: 0 })
    if (!json.ok) {
      if (json.error_code === 401 || json.error_code === 404) return yield* new GatewayError({ kind: "Unauthorized" })
      return yield* upstreamError()
    }
    const { id, username } = yield* Schema.decodeUnknownEffect(botIdentity)(json.result).pipe(
      Effect.mapError(upstreamError),
    )
    if (!Redacted.value(token).startsWith(id + ":")) return yield* upstreamError()
    return { id: String(id), username }
  })

  return Telegram.of({ verify, send })
}))
