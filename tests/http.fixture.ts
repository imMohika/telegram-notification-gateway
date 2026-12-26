import { mkdtemp, rm } from "node:fs/promises"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { Effect, Layer, Logger, Redacted, Tracer } from "effect"
import { FetchHttpClient, HttpServer } from "effect/http"
import { HttpLive, ServicesLive } from "../src/runtime.ts"
import { SafeTracingLive } from "../src/security/tracing.ts"
import { Registry, Settings, type BotRecord } from "../src/services/contracts.ts"
import { actor, policy, request, syntheticSettings, target } from "./registry.fixture.ts"

export const fixtureTokens = {
  plain: "101:" + "A".repeat(35),
  keyed: "102:" + "B".repeat(35),
  managed: "103:" + "C".repeat(35),
}

const testChat = "-10012345"

export class TelegramDouble {
  calls = 0
  lastMethod = ""
  lastId = ""
  leakedHeader = false
  upload = ""
  readonly hooks = new Map<string, { url: string; secret_token: string }>()
  beforeEdit?: () => Promise<void>
  lastHandle = ""
  lastAnswer: { callback_query_id: string; text?: string } | undefined
  mismatch = false

  readonly fetch = Object.assign(async (input: unknown, init?: RequestInit) => {
    this.calls++
    const url = new URL(String(input))
    const [, token, method] = /^\/bot([^/]+)\/(\w+)$/.exec(url.pathname) ?? []
    this.lastId = token?.split(":")[0] ?? ""
    this.lastMethod = method ?? ""
    if (!Object.values(fixtureTokens).includes(token ?? "") || url.origin !== "https://api.telegram.org") {
      this.mismatch = true
      return Response.json({ ok: false, error_code: 401, description: "Unauthorized" }, { status: 401 })
    }
    const headers = new Headers(init?.headers)
    this.leakedHeader ||= headers.has("authorization") || headers.has("cookie")
    const who = {
      id: Number(this.lastId), username: "test_" + this.lastId + "_bot", first_name: "Fixture",
      is_bot: true, can_join_groups: false, can_read_all_group_messages: false, supports_inline_queries: false,
    }
    if (method === "getMe") return Response.json({ ok: true, result: who })
    const body = init?.body
    if (body instanceof FormData) {
      for (const part of body.values()) {
        const value: unknown = part
        if (value instanceof Blob) this.upload = await value.text()
      }
    }
    const decoded = typeof body === "string" ? body
      : body instanceof Uint8Array ? new TextDecoder().decode(body)
      : ""
    const fields = decoded ? JSON.parse(decoded) : {}
    if (method === "getWebhookInfo") {
      return Response.json({ ok: true, result: { url: this.hooks.get(this.lastId)?.url ?? "" } })
    }
    if (method === "setWebhook") {
      this.hooks.set(this.lastId, { url: fields.url, secret_token: fields.secret_token })
      return Response.json({ ok: true, result: true })
    }
    if (method === "deleteWebhook") {
      this.hooks.delete(this.lastId)
      return Response.json({ ok: true, result: true })
    }
    if (method === "answerCallbackQuery") {
      this.lastAnswer = fields
      return Response.json({ ok: true, result: true })
    }
    if (method?.startsWith("edit")) await this.beforeEdit?.()
    const text = fields.text ?? ""
    const markup = fields.reply_markup
    this.lastHandle = markup?.inline_keyboard?.[0]?.[0]?.callback_data ?? ""
    if (text === "throttle") return Response.json({
      ok: false, error_code: 429, description: "Too Many Requests", parameters: { retry_after: 9 },
    }, { status: 429 })
    if (text === "drop") throw new Error("private upstream transport failure")
    const message = {
      date: 1700000000, message_id: 12, text, from: who, reply_markup: markup,
      chat: { id: Number(testChat), type: "supergroup", title: "Test" },
    }
    return Response.json({ ok: true, result: method === "sendMediaGroup" ? [message, message] : message })
  }, { preconnect: fetch.preconnect })
}

export const fixtureWithProxies = (trustedProxies: readonly string[]) => Effect.gen(function* () {
  const directory = yield* Effect.acquireRelease(
    Effect.promise(() => mkdtemp(join(tmpdir(), "gateway-suite-"))),
    (path) => Effect.promise(() => rm(path, { recursive: true, force: true, maxRetries: 3 })),
  )
  const settings = { ...syntheticSettings(join(directory, "gateway.sqlite")), trustedProxies }
  const upstream = new TelegramDouble()
  const logs: string[] = []
  const spans: Tracer.Span[] = []
  const tracer = Tracer.make({
    span(options) {
      const span = Tracer.nativeTracer.span(options)
      spans.push(span)
      return span
    },
  })
  const testServices = Layer.mergeAll(
    Layer.succeed(Settings, settings),
    Layer.succeed(FetchHttpClient.Fetch, upstream.fetch),
    SafeTracingLive.pipe(Layer.provide(Layer.succeed(Tracer.Tracer, tracer))),
    Logger.layer([Logger.make((opts) => { logs.push(Logger.formatJson.log(opts)) })]),
  )
  const context = yield* Layer.build(HttpLive.pipe(
    Layer.provideMerge(ServicesLive),
    Layer.provideMerge(testServices),
  ))
  const origin = yield* HttpServer.addressFormattedWith(Effect.succeed).pipe(Effect.provideContext(context))
  const registry = yield* Effect.service(Registry).pipe(Effect.provideContext(context))
  const call = (path: string, init?: RequestInit) => Effect.promise(() =>
    fetch(origin + path, { ...init, signal: AbortSignal.timeout(4000) }))
  return { directory, upstream, origin, logs, spans, registry, context, call }
})

export const fixture = fixtureWithProxies([])
export type Fixture = Effect.Success<typeof fixture>

export const provision = Effect.fnUntraced(function* (fx: Fixture) {
  const { registry, call } = fx
  const credentials = { relay: "", virtual: "" }
  for (const [kind, token] of Object.entries(fixtureTokens)) {
    const mode = kind === "managed" ? "managed" : "relay"
    const code = yield* request({ op: "enroll", mode }).pipe(Effect.provideContext(fx.context))
    const response = yield* call("/exchange/bots", {
      method: "POST",
      headers: { authorization: "Bearer " + Redacted.value(code), "content-type": "application/json" },
      body: JSON.stringify({ token }),
    })
    if (response.status !== 202) return yield* Effect.die("Enrollment returned " + response.status)
    const candidate = (yield* registry.snapshot()).bots.find((bot) => bot.status === "pending")!
    yield* registry.admin(actor, { op: "approve", target: target(candidate) })
    const current = Effect.map(registry.snapshot(), (s) => s.bots.find((bot) => bot.id === candidate.id) as BotRecord)
    if (kind === "plain") {
      yield* registry.admin(actor, { op: "auth", target: target(yield* current), auth: "token_only" })
    }
    yield* registry.admin(actor, {
      op: "botPolicy", target: target(yield* current),
      policy: { ...policy, destinations: "allowlist", chats: [testChat], limit: 120 },
    })
    if (kind === "plain") continue
    const credentialKind = kind === "managed" ? "virtual" : "relay"
    const claim = yield* request({
      op: "issue", kind: credentialKind, label: "SDK", bots: [target(yield* current)], policy, expiresAt: null,
    }).pipe(Effect.provideContext(fx.context))
    const claimResponse = yield* call("/exchange/credentials", {
      method: "POST", headers: { authorization: "Bearer " + Redacted.value(claim) },
    })
    if (!claimResponse.ok) return yield* Effect.die("Claim returned " + claimResponse.status)
    const body = yield* Effect.promise(() => claimResponse.json() as Promise<{ result: { token: string } }>)
    credentials[credentialKind] = body.result.token
  }
  return credentials
})

export const clientModes = (fx: Fixture, creds: { relay: string; virtual: string }) => [
  { label: "plain", apiRoot: fx.origin, token: fixtureTokens.plain },
  { label: "path", apiRoot: fx.origin + "/r/" + creds.relay, token: fixtureTokens.keyed },
  { label: "header", apiRoot: fx.origin, token: fixtureTokens.keyed, bearer: creds.relay },
  { label: "managed", apiRoot: fx.origin, token: creds.virtual },
]
