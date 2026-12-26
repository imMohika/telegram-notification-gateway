import { Context, Effect, Layer, Redacted, Schema, Stream } from "effect"
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http"
import { decodeEndpoint } from "../inbound/push-endpoint.ts"
import { pushKeyPattern } from "../inbound/push-signature.ts"
import { BotToken, validToken } from "../security/vault.ts"
import type { Secret } from "../services/contracts.ts"

const messages = {
  Origin: "Use an HTTPS origin without credentials, a path, a query or a fragment.",
  Code: "Invalid exchange code. Copy a fresh code from the controller.",
  Token: "Invalid bot token or relay key.",
  Webhook: "Use a public HTTPS webhook URL on port 443 without credentials or a fragment.",
  Rejected: "The gateway rejected the request. Check the credential, purpose and permissions.",
  Rate: "The gateway is rate limiting requests. Wait before trying again.",
  Transport: "The request was not confirmed. Check the controller before repeating a one-time exchange.",
  InvalidReply: "The gateway returned an unexpected response. Check the controller before retrying.",
  Output: "Cannot create the output file. Choose a new path in a private directory.",
  Lost: "Could not save the issued credential. Check the output file privately. Rotate or revoke if needed.",
  KeyLost: "Could not save the signing key. Check the file privately. If lost, disable delivery and register again.",
  Input: "Missing secret. Use an interactive terminal or supply the documented environment variable.",
  Workflow: "Invalid workflow input, event or state. Check the private files and configured identity.",
  Partial: "Some items were not confirmed. Inspect the reported outcomes before retrying.",
  Inactive: "Notification delivered with inactive buttons. Check callback setup before repairing the keyboard.",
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
const intakeResult = Schema.Struct({ ok: Schema.Literal(true), result: Schema.Struct({ enabled: Schema.Boolean }) })
const webhookResult = Schema.Struct({ ok: Schema.Literal(true), result: Schema.Struct({
  signing_key: Schema.String.check(Schema.isPattern(pushKeyPattern)),
}) })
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
export interface Caller { origin: string; token: Secret; key?: Secret }
export class GatewayClient extends Context.Service<GatewayClient, {
  enroll: (origin: string, code: Secret, token: Secret) => ClientResult<void>
  claim: (origin: string, code: Secret) => ClientResult<Secret>
  intake: (origin: string, code: Secret, token: Secret) => ClientResult<boolean>
  diagnostics: (origin: string, code: Secret, token: Secret) => ClientResult<void>
  webhook: (origin: string, code: Secret, url: Secret) => ClientResult<Secret>
  check: (origin: string, token: Secret, key?: Secret) => ClientResult<number>
  notify: (caller: Caller, id: string, body: { chat_id: string; text: string; message_id?: number; reply_markup?: object }) =>
    ClientResult<number>
}>()("gateway/cli/GatewayClient") {}

type Exchange =
  | { purpose: "bots" | "intake" | "diagnostics"; token: Secret }
  | { purpose: "webhooks"; url: Secret }
  | { purpose: "credentials" }

export const GatewayClientLive = Layer.effect(GatewayClient, Effect.gen(function* () {
  const client = HttpClient.withScope(yield* HttpClient.HttpClient)
  const send = Effect.fnUntraced(function* (request: HttpClientRequest.HttpClientRequest, status: number) {
    const response = yield* client.execute(request).pipe(Effect.mapError(() => fail("Transport")))
    if (response.status === 429) return yield* fail("Rate")
    if (response.status === 409 && request.headers["idempotency-key"]) return yield* fail("Transport")
    if (response.status >= 400 && response.status < 500) return yield* fail("Rejected")
    if (response.status !== status) return yield* fail("Transport")
    if (response.headers["x-gateway-callbacks"] === "inactive") return yield* fail("Inactive")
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
  Effect.scoped)

  const execute = (request: HttpClientRequest.HttpClientRequest, status: number, timeoutMs = 25_000) =>
    send(request, status).pipe(Effect.timeoutOrElse({
      duration: timeoutMs, orElse: () => Effect.fail(fail("Transport")),
    }))

  const exchange = Effect.fnUntraced(function* (base: string, code: Secret, input: Exchange) {
    const url = yield* gatewayOrigin(base)
    if (!codePattern(Redacted.value(code))) return yield* fail("Code")
    let request = HttpClientRequest.post(url + "/exchange/" + input.purpose).pipe(
      HttpClientRequest.bearerToken(code),
    )
    if ("token" in input) {
      const token = Redacted.value(input.token)
      if (!validToken(token)) return yield* fail("Token")
      request = HttpClientRequest.bodyJsonUnsafe(request, { token })
    } else if ("url" in input) {
      const endpoint = Redacted.value(input.url)
      yield* decodeEndpoint(endpoint).pipe(Effect.mapError(() => fail("Webhook")))
      request = HttpClientRequest.bodyJsonUnsafe(request, { url: endpoint })
    }
    // Intake can require two consecutive 15-second Telegram calls.
    return yield* execute(request, input.purpose === "bots" ? 202 : 200,
      input.purpose === "intake" ? 35_000 : input.purpose === "diagnostics" ? 75_000 : undefined)
  })
  const enroll = Effect.fn("GatewayClient.enroll")(function* (base: string, code: Secret, token: Secret) {
    const result = yield* exchange(base, code, { purpose: "bots", token })
    if (!Schema.is(pending)(result)) return yield* fail("InvalidReply")
  })
  const claim = Effect.fn("GatewayClient.claim")(function* (base: string, code: Secret) {
    const result = yield* exchange(base, code, { purpose: "credentials" })
    if (!Schema.is(claimResult)(result)) return yield* fail("InvalidReply")
    return Redacted.make(result.result.token)
  })
  const intake = Effect.fn("GatewayClient.intake")(function* (base: string, code: Secret, token: Secret) {
    const result = yield* exchange(base, code, { purpose: "intake", token })
    if (!Schema.is(intakeResult)(result)) return yield* fail("InvalidReply")
    return result.result.enabled
  })
  const diagnostics = Effect.fn("GatewayClient.diagnostics")(function* (base: string, code: Secret, token: Secret) {
    const result = yield* exchange(base, code, { purpose: "diagnostics", token })
    if (!Schema.is(Schema.Struct({ ok: Schema.Literal(true), result: Schema.Literal(true) }))(result)) {
      return yield* fail("InvalidReply")
    }
  })
  const webhook = Effect.fn("GatewayClient.webhook")(function* (base: string, code: Secret, url: Secret) {
    const result = yield* exchange(base, code, { purpose: "webhooks", url })
    if (!Schema.is(webhookResult)(result)) return yield* fail("InvalidReply")
    return Redacted.make(result.result.signing_key)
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

  const notify: GatewayClient["Service"]["notify"] = Effect.fn("GatewayClient.notify")(function* (
    { origin, token, key }, id, body,
  ) {
    const url = yield* gatewayOrigin(origin)
    if (!validToken(Redacted.value(token)) || (key && !Schema.is(relayKey)(Redacted.value(key)))) {
      return yield* fail("Token")
    }
    const method = body.message_id ? "editMessageText" : "sendMessage"
    const request = HttpClientRequest.post(url + "/bot" + Redacted.value(token) + "/" + method).pipe(
      HttpClientRequest.setHeader("Idempotency-Key", id),
      HttpClientRequest.bodyJsonUnsafe(body),
    )
    const result = yield* execute(key ? HttpClientRequest.bearerToken(request, key) : request, 200)
    const decoded = yield* Schema.decodeUnknownEffect(Schema.Struct({
      ok: Schema.Literal(true), result: Schema.Struct({
        message_id: Schema.Int.check(Schema.isGreaterThan(0)), chat: Schema.Struct({ id: Schema.Int }),
      }),
    }))(result).pipe(Effect.mapError(() => fail("InvalidReply")))
    if (String(decoded.result.chat.id) !== body.chat_id ||
      (body.message_id && body.message_id !== decoded.result.message_id)) return yield* fail("InvalidReply")
    return decoded.result.message_id
  })

  return GatewayClient.of({ enroll, claim, intake, diagnostics, webhook, check, notify })
}))
