import { metricsResponse, recordMetric } from "../services/metrics.ts"
import { clientAddress } from "../services/networks.ts"
import { Clock, Effect, Layer, Option } from "effect"
import { HttpMiddleware, HttpRouter, HttpServerRequest, HttpServerResponse, type HttpServerError } from "effect/http"
import { GatewayError, Registry, Settings, type Activity, type Auth, type Method, type Payload } from "../services/contracts.ts"
import { Intake } from "../inbound/intake.ts"
import { Inbox } from "../inbound/inbox.ts"
import { consume, receive } from "./callbacks.ts"
import { Delivery } from "../services/delivery.ts"
import { Reports } from "../services/reports.ts"
import { MessageOwnership } from "../services/ownership.ts"
import { applyPolicy } from "../services/policy.ts"
import { sendAuthorized } from "./queued.ts"
import { Limits } from "../services/limits.ts"
import { mediaType, parsePayload } from "../telegram/index.ts"
import { exchange, parseRoute } from "./request.ts"
import { miniApp } from "./miniapp.ts"
import { localFailure, protectResponse } from "./response.ts"

const unavailable = () => new GatewayError({ kind: "Unavailable" })

const prepareSend = Effect.fnUntraced(function* (auth: Auth, method: Method, input: Payload) {
  const access = yield* (yield* Registry).authorize(auth, method, input.chatId)
  let payload = input
  if (method === "editMessageText" || method === "editMessageReplyMarkup") {
    if (!input.chatId || !input.messageId) return yield* new GatewayError({ kind: "BadRequest" })
    const threadId = yield* (yield* MessageOwnership).check(access, input.chatId, input.messageId, method)
    if (threadId !== null) payload = { ...input, threadId }
  }
  const authorized = yield* applyPolicy(access.botPolicy, access.credentialPolicy, method, payload)
  const channel = yield* (yield* Inbox).prepare(access, method, authorized)
  return { access, authorized, channel }
})

const dispatch = Effect.fnUntraced(function* (request: Request, entry: Activity, peer?: string) {
  const url = new URL(request.url)
  if (url.pathname.startsWith("/miniapp/")) return yield* miniApp(request, url)
  if (url.pathname === "/metrics") return yield* metricsResponse(request)
  if (url.pathname === "/health/live" || url.pathname === "/health/ready") {
    if (request.method !== "GET") return yield* new GatewayError({ kind: "MethodNotAllowed" })
    if (url.pathname === "/health/ready") yield* (yield* Registry).ready()
    return Response.json({ ok: true })
  }
  if (url.pathname.startsWith("/telegram/")) return yield* receive(request)
  if (url.pathname === "/exchange/intake") return yield* (yield* Intake).exchange(request)
  if (["/exchange/bots", "/exchange/credentials", "/exchange/webhooks", "/exchange/diagnostics"].includes(url.pathname)) {
    return yield* exchange(request, url)
  }

  const registry = yield* Registry
  const limits = yield* Limits
  const { auth, method } = yield* parseRoute(url.pathname, request)
  const settings = yield* Settings
  const ip = clientAddress(peer, request.headers, settings.trustedProxies)
  if (ip) auth.clientIp = ip
  entry.method = method
  const identity = yield* registry.authenticate(auth, method)
  entry.botId = identity.botId
  entry.credentialId = identity.credentialId

  const deliver = Effect.scoped(Effect.gen(function* () {
    const payload = yield* parsePayload(request, method)
    if (method === "getUpdates" || method === "answerCallbackQuery") {
      return yield* consume(request, auth, identity, payload, entry)
    }
    // A grant may have been revoked while the body was still uploading.
    const { access, authorized, channel } = yield* prepareSend(auth, method, payload)
    if (identity.botId !== access.botId || identity.credentialId !== access.credentialId) {
      return yield* new GatewayError({ kind: "Unauthorized" })
    }
    const delivery = yield* Delivery
    // Hashing a multipart upload can take time. Recheck grants after reservation.
    const recheck = Effect.gen(function* () {
      const latest = yield* prepareSend(auth, method, payload)
      if (access.botId !== latest.access.botId || access.credentialId !== latest.access.credentialId) {
        return yield* new GatewayError({ kind: "Unauthorized" })
      }
      if (channel !== latest.channel) return yield* new GatewayError({ kind: "Conflict" })
      return latest
    })
    const send = request.headers.has("idempotency-key")
      ? recheck.pipe(Effect.flatMap((latest) => sendAuthorized(latest.access, method, latest.authorized, entry, channel)))
      : sendAuthorized(access, method, authorized, entry, channel)
    return yield* delivery.submit({ request, auth, access, method, payload, entry, channel }, send, recheck)
  }))
  const multipart = mediaType(request) === "multipart/form-data"
  return yield* multipart ? limits.withUploadSlot(deliver) : deliver
})

const finish = Effect.fnUntraced(function* (entry: Activity) {
  entry.durationMs = Math.max(0, (yield* Clock.currentTimeMillis) - entry.at)
  recordMetric(entry)
  const registry = yield* Registry
  const fields = {
    method: entry.method ?? "unknown",
    botId: entry.botId,
    credentialId: entry.credentialId,
    status: entry.status,
    outcome: entry.outcome,
    durationMs: entry.durationMs,
    category: entry.category,
  }
  yield* Effect.annotateCurrentSpan(fields)
  yield* Effect.logInfo("Gateway request completed").pipe(Effect.annotateLogs(fields))
  // Unauthenticated traffic belongs in sanitized telemetry, not the SQLite write queue.
  if (!entry.botId) {
    if (entry.status === 401 || entry.status === 403) yield* (yield* Reports).refusal
    return
  }
  // A failed activity write after a send must never induce the caller to send twice.
  yield* registry.record(entry).pipe(Effect.catchCause(() =>
    Effect.logError("Unable to persist gateway activity")))
})

export const handleRequest = Effect.fnUntraced(function* (request: Request, peer?: string) {
  const requestId = crypto.randomUUID()
  const entry: Activity = {
    requestId, at: yield* Clock.currentTimeMillis, method: null, botId: null,
    credentialId: null, outcome: "denied", status: 499, durationMs: 0, category: null,
  }
  const pathname = new URL(request.url).pathname
  const isControl = pathname.startsWith("/miniapp/") || pathname === "/metrics" || pathname.startsWith("/health/") || pathname.startsWith("/exchange/") || pathname.startsWith("/telegram/")
  return yield* dispatch(request, entry, peer).pipe(
    Effect.catchDefect(() => Effect.fail(unavailable())),
    Effect.catch((error) => {
      entry.category = error.kind
      if (entry.outcome !== "unknown" && error.kind === "Unavailable") entry.outcome = "failed"
      return Effect.succeed(localFailure(error))
    }),
    Effect.map((response) => {
      entry.status = response.status
      const format = !response.ok ? "json" : pathname === "/metrics" ? "metrics"
        : pathname.startsWith("/miniapp/") && request.method === "GET" ? "html" : "json"
      return protectResponse(response, requestId, format)
    }),
    Effect.ensuring(isControl ? Effect.void : finish(entry)),
    Effect.annotateLogs({ requestId }),
    Effect.withSpan("gateway.request", { attributes: { requestId } }),
  )
})

// Telegram puts credentials in paths. Use the original Web request and our
// own fixed span name instead of tracing the router's raw path and headers.
export const GatewayRoutes = HttpRouter.add("*", "/*", (req) =>
  HttpServerRequest.toWeb(req).pipe(
    Effect.flatMap((request) => handleRequest(request, Option.getOrUndefined(req.remoteAddress))),
    Effect.catch(() => Effect.succeed(protectResponse(localFailure(
      new GatewayError({ kind: "BadRequest" }),
    ), crypto.randomUUID()))),
    Effect.map((response) => HttpServerResponse.fromWeb(response, { raw: true })),
  ))

export const PrivateHttp = Layer.succeed(HttpMiddleware.TracerDisabledWhen, () => true)

// The router itself can reject undecodable paths before invoking our wildcard.
const RoutingErrors = HttpRouter.middleware<{ handles: HttpServerError.HttpServerError }>()(
  (http) => http.pipe(Effect.catchTag("HttpServerError", () =>
    Effect.succeed(HttpServerResponse.fromWeb(protectResponse(
      localFailure(new GatewayError({ kind: "NotFound" })), crypto.randomUUID(),
    ))))),
  { global: true },
)

export const GatewayLive = HttpRouter.serve(Layer.merge(GatewayRoutes, RoutingErrors), {
  disableLogger: true,
  disableListenLog: true,
  routerConfig: { ignoreDuplicateSlashes: false, useSemicolonDelimiter: false },
}).pipe(Layer.provide(PrivateHttp))
