import { Context, Effect, Layer, Redacted, Schema, Stream } from "effect"
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http"
import { validToken } from "../security/vault.ts"
import type { Auth } from "../services/contracts.ts"

export class ScenarioError extends Schema.TaggedError<ScenarioError>()("ScenarioError", {
  kind: Schema.Literals(["InvalidInput", "Transport", "Response", "Rejected", "Isolation", "Mismatch", "Timeout", "Receiver"]),
  status: Schema.optionalKey(Schema.Int),
}) {}

export const failure = (kind: ScenarioError["kind"], status?: number) =>
  new ScenarioError({ kind, ...(status !== undefined && { status }) })

const Method = Schema.Literals([
  "getMe", "sendMessage", "sendPhoto", "sendDocument", "sendMediaGroup",
  "getUpdates", "answerCallbackQuery", "editMessageReplyMarkup",
])
export type ScenarioMethod = typeof Method.Type
export const validPort = Schema.is(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 65535 })))
export const validKey = Schema.is(Schema.String.check(Schema.isPattern(/^rk_[A-Za-z0-9_-]{43}$/)))
const allowed = Schema.is(Method)

interface Call {
  port: number
  auth: Auth
  method: ScenarioMethod
  body: Record<string, unknown> | FormData
}

interface Reply {
  status: number
  body: unknown
}

export class ScenarioClient extends Context.Service<ScenarioClient, {
  post: (call: Call) => Effect.Effect<Reply, ScenarioError>
}>()("gateway/pilot/ScenarioClient") {}

// The only destination for pilot credentials is the loopback gateway. Never
// follow redirects, inherit proxies, or put token-bearing URLs into HTTP spans.
const options: BunFetchRequestInit = {
  proxy: false, credentials: "omit", redirect: "manual", verbose: false, keepalive: false,
}
const malformed = () => failure("Response")
const requestLimit = 4 * 1024 * 1024

export const ScenarioClientLive = Layer.effect(ScenarioClient, Effect.gen(function* () {
  const http = HttpClient.withScope(yield* HttpClient.HttpClient)
  const request = Effect.fnUntraced(function* ({ port, auth, method, body }: Call) {
    const token = Redacted.value(auth.token)
    if (!validPort(port) || !validToken(token) || !allowed(method) ||
      (auth.key !== null && !validKey(Redacted.value(auth.key)))) return yield* failure("InvalidInput")

    let outgoing = HttpClientRequest.post("http://127.0.0.1:" + port + "/bot" + token + "/" + method)
    if (auth.key) outgoing = HttpClientRequest.bearerToken(outgoing, auth.key)
    outgoing = body instanceof FormData
      ? HttpClientRequest.bodyFormData(outgoing, body)
      : HttpClientRequest.bodyJsonUnsafe(outgoing, body)
    const response = yield* http.execute(outgoing).pipe(Effect.mapError(() => failure("Transport")))
    const status = response.status
    if (status >= 300 && status < 400) return yield* failure("Transport", status)
    if (response.headers["x-gateway-callbacks"] === "inactive") return yield* failure("Mismatch", status)
    let size = 0
    const bytes = yield* response.stream.pipe(
      Stream.tap((part) => (size += part.byteLength) > requestLimit ? Effect.fail(malformed()) : Effect.void),
      Stream.mkArrayBuffer,
      Effect.mapError(malformed),
    )
    const value = yield* Effect.try({
      try: () => JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as unknown,
      catch: malformed,
    })
    return { status, body: value }
  }, Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
  Effect.provideService(FetchHttpClient.RequestInit, options), Effect.scoped)

  return ScenarioClient.of({
    post: (call) => request(call).pipe(Effect.timeoutOrElse({
      duration: call.body instanceof FormData ? 95_000 : 30_000,
      orElse: () => Effect.fail(failure("Timeout")),
    })),
  })
})).pipe(Layer.provide(FetchHttpClient.layer))
