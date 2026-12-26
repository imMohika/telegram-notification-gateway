import { Effect, Redacted, Schema, Stream } from "effect"
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http"
import { validToken } from "../security/vault.ts"
import { GatewayError, type Secret } from "../services/contracts.ts"
import { invalid, strictJson } from "../telegram/json.ts"

const upstream = () => new GatewayError({ kind: "Upstream" })
const webhookInfo = Schema.Struct({ ok: Schema.Literal(true), result: Schema.Struct({ url: Schema.String }) })
const success = Schema.Struct({ ok: Schema.Literal(true), result: Schema.Literal(true) })

// These three calls are private to confirmed owner actions. They are never
// available through the public Bot API method dispatcher.
export const webhookAdmin = Effect.gen(function* () {
  const client = HttpClient.withScope(yield* HttpClient.HttpClient)
  const call = Effect.fn("Intake.telegram")(function* (
    token: Secret, method: "getChatMember" | "getWebhookInfo" | "setWebhook" | "deleteWebhook", body: object,
  ) {
    if (!validToken(Redacted.value(token))) return yield* invalid()
    yield* Effect.annotateCurrentSpan("telegram.method", method)
    const request = HttpClientRequest.post("https://api.telegram.org/bot" + Redacted.value(token) + "/" + method)
      .pipe(HttpClientRequest.acceptJson, HttpClientRequest.bodyJsonUnsafe(body))
    const response = yield* client.execute(request)
    yield* Effect.annotateCurrentSpan("telegram.status", response.status)
    if (response.status !== 200) return yield* upstream()
    let size = 0
    const bytes = yield* response.stream.pipe(
      Stream.tap((chunk) => (size += chunk.byteLength) > 64 * 1024 ? Effect.fail(upstream()) : Effect.void),
      Stream.mkArrayBuffer,
    )
    const text = yield* Effect.try({
      try: () => new TextDecoder("utf-8", { fatal: true }).decode(bytes),
      catch: upstream,
    })
    const json = yield* strictJson(text)
    if (method === "getChatMember") {
      const { result } = yield* Schema.decodeUnknownEffect(Schema.Struct({
        ok: Schema.Literal(true), result: Schema.Struct({
          status: Schema.String, can_post_messages: Schema.optionalKey(Schema.Boolean),
          can_send_messages: Schema.optionalKey(Schema.Boolean),
        }),
      }))(json)
      const allowed = result.can_post_messages ?? result.can_send_messages
      return Redacted.make(result.status === "kicked" || result.status === "left" || allowed === false ? "Denied"
        : allowed === true || result.status === "creator" ? "Allowed" : "Unverified")
    }
    if (method !== "getWebhookInfo") {
      yield* Schema.decodeUnknownEffect(success)(json)
      return Redacted.make("")
    }
    const { result } = yield* Schema.decodeUnknownEffect(webhookInfo)(json)
    return Redacted.make(result.url)
  },
    Effect.mapError(upstream),
    Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
    Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual", credentials: "omit" }),
    Effect.scoped,
    Effect.timeoutOrElse({
      duration: "15 seconds",
      orElse: () => Effect.fail(new GatewayError({ kind: "Timeout" })),
    }),
  )

  return {
    rights: (token: Secret, chatId: string, userId: string) => call(token, "getChatMember", {
      chat_id: chatId, user_id: Number(userId),
    }).pipe(Effect.map(Redacted.value)),
    inspect: (token: Secret) => call(token, "getWebhookInfo", {}),
    install: (token: Secret, url: Secret, header: Secret) => call(token, "setWebhook", {
      url: Redacted.value(url), secret_token: Redacted.value(header),
      allowed_updates: ["callback_query"], drop_pending_updates: false,
    }),
    remove: (token: Secret) => call(token, "deleteWebhook", { drop_pending_updates: false }),
  }
})
