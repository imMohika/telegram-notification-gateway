import { Diagnostics } from "../services/diagnostics.ts"
import { Effect, Redacted, Schema } from "effect"
import { Channels } from "../inbound/channels.ts"
import { BotToken, validToken } from "../security/vault.ts"
import { GatewayError, Registry, type Auth, type Secret } from "../services/contracts.ts"
import { Limits } from "../services/limits.ts"
import { readJson, readMethod } from "../telegram/index.ts"

const bad = () => new GatewayError({ kind: "BadRequest" })
const unauthorized = () => new GatewayError({ kind: "Unauthorized" })
const exchangeInput = Schema.decodeUnknownEffect(Schema.Struct({ token: BotToken }), { onExcessProperty: "error" })
const keyPattern = /^[A-Za-z0-9_-]{1,160}$/

const bearer = Effect.fnUntraced(function* (headers: Headers) {
  const header = headers.get("authorization")
  if (header === null) return null
  // A merged pair of Authorization headers is ambiguous even if both values match.
  if (header.includes(",")) return yield* bad()
  const key = /^Bearer ([A-Za-z0-9_-]{1,160})$/i.exec(header)?.[1]
  if (!key) return yield* unauthorized()
  return Redacted.make(key)
})

export const parseRoute = Effect.fnUntraced(function* (pathname: string, request: Request) {
  if (request.method !== "GET" && request.method !== "POST") {
    return yield* new GatewayError({ kind: "MethodNotAllowed" })
  }
  const route = /^(?:\/r\/([^/]+))?\/bot([^/]*)\/([A-Za-z0-9_]+)$/.exec(pathname)
  if (!route) return yield* new GatewayError({ kind: "NotFound" })
  const [, pathKey, token, name] = route
  if (!token || !validToken(token) || (pathKey !== undefined && !keyPattern.test(pathKey))) {
    return yield* unauthorized()
  }
  const header = yield* bearer(request.headers)
  if (pathKey && header) return yield* bad()
  const auth: Auth = {
    token: Redacted.make(token),
    key: pathKey ? Redacted.make(pathKey) : header,
  }
  return { auth, method: yield* readMethod(name!) }
})

const enroll = Effect.fnUntraced(function* (request: Request, code: Secret) {
  const registry = yield* Registry
  const input = yield* exchangeInput(yield* readJson(request)).pipe(Effect.mapError(bad))
  yield* registry.enroll(code, Redacted.make(input.token))
  return Response.json({ ok: true, result: { status: "pending" } }, { status: 202 })
})

export const exchange = Effect.fnUntraced(function* (request: Request, url: URL) {
  if (request.method !== "POST") return yield* new GatewayError({ kind: "MethodNotAllowed" })
  if (url.search || url.hash) return yield* bad()
  const limits = yield* Limits
  yield* limits.exchange
  const code = yield* bearer(request.headers)
  if (!code) return yield* unauthorized()
  if (url.pathname === "/exchange/diagnostics") {
    const input = yield* exchangeInput(yield* readJson(request)).pipe(Effect.mapError(bad))
    yield* (yield* Diagnostics).exchange(code, Redacted.make(input.token))
    return Response.json({ ok: true, result: true })
  }
  if (url.pathname === "/exchange/webhooks") {
    const key = yield* (yield* Channels).exchange(code, yield* readJson(request))
    return Response.json({ ok: true, result: { signing_key: Redacted.value(key) } })
  }
  if (url.pathname === "/exchange/bots") return yield* enroll(request, code)
  if (Number(request.headers.get("content-length")) > 0 || request.headers.has("transfer-encoding")) {
    return yield* bad()
  }
  const registry = yield* Registry
  const value = yield* registry.claim(code)
  return Response.json({ ok: true, result: { token: Redacted.value(value) } })
})
