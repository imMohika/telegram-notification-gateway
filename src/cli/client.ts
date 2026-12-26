import { Context, Effect, Layer, Redacted, Schema, Stream } from "effect"
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http"
import { BotToken, validToken } from "../security/vault.ts"
import type { Secret } from "../services/contracts.ts"

const messages = {
  Origin: "Use an HTTPS origin without credentials, a path, a query or a fragment.",
  Code: "Invalid exchange code. Copy a fresh code from the controller.",
  Token: "Invalid bot token or relay key.",
  Rejected: "The gateway rejected the request. Check the credential, purpose and permissions.",
  Rate: "The gateway is rate limiting requests. Wait before trying again.",
  Transport: "The request was not confirmed. Check the controller before repeating a one-time exchange.",
  InvalidReply: "The gateway returned an unexpected response. Check the controller before retrying.",
  Output: "Cannot create the output file. Choose a new path in a private directory.",
  Lost: "Could not save the issued credential. Check the output file privately. Rotate or revoke if needed.",
  Input: "Missing secret. Use an interactive terminal or supply the documented environment variable.",
}

export class ClientError extends Schema.TaggedError<ClientError>()("ClientError", {
  kind: Schema.Literals(Object.keys(messages) as Array<keyof typeof messages>),
}) {
  get explanation() { return messages[this.kind] }
}
export const fail = (kind: ClientError["kind"]) => new ClientError({ kind })

export const codePattern = Schema.is(Schema.String.check(Schema.isPattern(/^ex_[A-Za-z0-9_-]{43}$/)))
const relayKey = Schema.String.check(Schema.isPattern(/^rk_[A-Za-z0-9_-]{43}$/))
const claimResult = Schema.Struct({ ok: Schema.Literal(true), result: Schema.Struct({
  token: Schema.Union([relayKey, BotToken]),
}) })
const pending = Schema.Struct({ ok: Schema.Literal(true), result: Schema.Struct({ status: Schema.Literal("pending") }) })
const identity = Schema.Struct({ ok: Schema.Literal(true), result: Schema.Struct({
  is_bot: Schema.Literal(true), id: Schema.Int.check(Schema.isGreaterThan(0)),
}) })

export const gatewayOrigin = Effect.fnUntraced(function* (input: string) {
  const url = URL.parse(input)
  if (!url || url.protocol !== "https:" || (input !== url.origin && input !== url.origin + "/")) {
    return yield* fail("Origin")
  }
  return url.origin
})

type ClientResult<T> = Effect.Effect<T, ClientError>
export class GatewayClient extends Context.Service<GatewayClient, {
  enroll: (origin: string, code: Secret, token: Secret) => ClientResult<void>
  claim: (origin: string, code: Secret) => ClientResult<Secret>
  check: (origin: string, token: Secret, key?: Secret) => ClientResult<number>
}>()("gateway/cli/GatewayClient") {}

export const GatewayClientLive = Layer.effect(GatewayClient, Effect.gen(function* () {
  const client = HttpClient.withScope(yield* HttpClient.HttpClient)
  const execute = Effect.fnUntraced(function* (request: HttpClientRequest.HttpClientRequest, status: number) {
    const response = yield* client.execute(request).pipe(Effect.mapError(() => fail("Transport")))
    if (response.status === 429) return yield* fail("Rate")
    if (response.status >= 400 && response.status < 500) return yield* fail("Rejected")
    if (response.status !== status) return yield* fail("Transport")
    let size = 0
    const bytes = yield* response.stream.pipe(
      Stream.tap((part) => (size += part.byteLength) > 65536 ? Effect.fail(fail("InvalidReply")) : Effect.void),
      Stream.mkArrayBuffer, Effect.mapError(() => fail("InvalidReply")),
    )
    return yield* Effect.try({
      try: () => JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as unknown,
      catch: () => fail("InvalidReply"),
    })
  }, Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
  Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual", credentials: "omit" }),
  Effect.scoped, Effect.timeoutOrElse({ duration: "25 seconds", orElse: () => Effect.fail(fail("Transport")) }))

  const enroll = Effect.fn("GatewayClient.enroll")(function* (base: string, code: Secret, token: Secret) {
    const url = yield* gatewayOrigin(base)
    if (!codePattern(Redacted.value(code))) return yield* fail("Code")
    if (!validToken(Redacted.value(token))) return yield* fail("Token")
    const request = HttpClientRequest.post(url + "/exchange/bots").pipe(
      HttpClientRequest.bearerToken(code),
      HttpClientRequest.bodyText(JSON.stringify({ token: Redacted.value(token) }), "application/json"),
    )
    if (!Schema.is(pending)(yield* execute(request, 202))) return yield* fail("InvalidReply")
  })
  const claim = Effect.fn("GatewayClient.claim")(function* (base: string, code: Secret) {
    const url = yield* gatewayOrigin(base)
    if (!codePattern(Redacted.value(code))) return yield* fail("Code")
    const request = HttpClientRequest.post(url + "/exchange/credentials").pipe(HttpClientRequest.bearerToken(code))
    const result = yield* execute(request, 200)
    if (!Schema.is(claimResult)(result)) return yield* fail("InvalidReply")
    return Redacted.make(result.result.token)
  })
  const check = Effect.fn("GatewayClient.check")(function* (base: string, token: Secret, key?: Secret) {
    const url = yield* gatewayOrigin(base)
    if (!validToken(Redacted.value(token)) || (key && !Schema.is(relayKey)(Redacted.value(key)))) {
      return yield* fail("Token")
    }
    const request = HttpClientRequest.post(url + "/bot" + Redacted.value(token) + "/getMe")
    const result = yield* execute(key ? HttpClientRequest.bearerToken(request, key) : request, 200)
    if (!Schema.is(identity)(result) || !Redacted.value(token).startsWith(result.result.id + ":")) {
      return yield* fail("InvalidReply")
    }
    return result.result.id
  })

  return GatewayClient.of({ enroll, claim, check })
}))
