import { expect, test } from "bun:test"
import { Effect, Fiber, Layer, Redacted, Tracer } from "effect"
import { FetchHttpClient } from "effect/http"
import { TestClock } from "effect/testing"
import { GatewayError } from "../src/services/contracts.ts"
import { PilotReceiver, type ExpectedClick } from "../src/pilot/receiver.ts"
import {
  ScenarioClient, ScenarioClientLive, runScenarios, type ScenarioEvent, type ScenarioInput,
} from "../src/pilot/scenarios.ts"

const credentials = {
  port: 49152, chatId: "-10012345678", userId: "123456789",
  polling: Redacted.make("103:" + "A".repeat(35)), webhook: Redacted.make("103:" + "B".repeat(35)),
  relayToken: Redacted.make("104:" + "C".repeat(35)), relayKey: Redacted.make("rk_" + "D".repeat(43)),
}
const privateStrings = [
  credentials.chatId, credentials.userId, ...[credentials.polling, credentials.webhook, credentials.relayToken,
    credentials.relayKey].map(Redacted.value), "private-id", "private-payload", "http://", "pilot_",
]
const sanitized = (value: unknown) => privateStrings.every((needle) => !JSON.stringify(value).includes(needle))
const ok = (result: unknown) => ({ status: 200, body: { ok: true, result } })
const deny = (status: number) => ({ status, body: { ok: false, error_code: status, description: "private-payload" } })

type Fault = "actor" | "action" | "wrongOwner" | "receiver" | "retry" | "timeout" | "crossed" | "album"

function fixture(fault?: Fault, override?: Partial<ScenarioInput>) {
  const events: ScenarioEvent[] = []
  const media: string[] = []
  const answers: string[] = []
  const applied: number[] = []
  const removed: number[] = []
  const armed: ExpectedClick[] = []
  const chat = { id: Number(credentials.chatId), type: "supergroup" }
  let calls = 0
  let messageId = 100
  let action = ""
  let awaiting: ExpectedClick | undefined
  let polls = 0
  let monitored = false
  let delivered = false
  let answered = false
  let armedBeforeClick = true
  function sent() {
    return { chat, message_id: ++messageId }
  }

  const client = Layer.succeed(ScenarioClient, ScenarioClient.of({
    post: ({ port, method, auth, body }) => Effect.sync(() => {
      calls++
      expect(port).toBe(credentials.port)
      const relay = auth.token === credentials.relayToken
      const webhook = auth.token === credentials.webhook
      if (auth.key !== null) expect(relay && auth.key === credentials.relayKey).toBe(true)
      if (relay && !auth.key) return deny(401)
      if (method === "getMe") return ok({ id: relay ? 104 : 103, is_bot: true })

      if (body instanceof FormData) {
        media.push(method)
        expect(auth.token === credentials.polling).toBe(true)
        expect(body.get("chat_id") === credentials.chatId && body.get("disable_notification") === "true").toBe(true)
        if (method === "sendMediaGroup") {
          const album = JSON.parse(String(body.get("media"))) as Array<{ media: string }>
          expect(album.length).toBe(2)
          for (const { media } of album) expect(body.get(media.slice("attach://".length)) instanceof Blob).toBe(true)
          const first = sent()
          return ok([first, fault === "album" ? first : sent()])
        }
        const file = body.get(method === "sendPhoto" ? "photo" : "document")
        expect(file instanceof Blob && file.size > 0).toBe(true)
        return ok(sent())
      }

      if (method === "sendMessage") {
        expect(body.chat_id === credentials.chatId && body.disable_notification === true).toBe(true)
        if (!body.reply_markup) {
          expect(relay).toBe(true)
          return ok(sent())
        }
        const markup = body.reply_markup as { inline_keyboard: [[{ callback_data: string }]] }
        action = markup.inline_keyboard[0][0].callback_data
        expect(/^pilot_[a-z0-9-]{36}$/.test(action)).toBe(true)
        answered = delivered = false
        return ok({ ...sent(), reply_markup: markup })
      }

      if (method === "editMessageReplyMarkup") {
        if (body.chat_id !== credentials.chatId) {
          expect(body.chat_id === "-9007199254740991").toBe(true)
          return deny(403)
        }
        expect(body.message_id === messageId).toBe(true)
        if (webhook && !awaiting) return fault === "wrongOwner" ? ok(true) : deny(403)
        removed.push(messageId)
        if (webhook) awaiting = undefined
        return ok({ chat, message_id: messageId })
      }

      if (method === "getUpdates") {
        if (webhook) return deny(409)
        if (body.timeout === 0) {
          if (body.offset !== 0) {
            expect(answered && body.offset === messageId + 1).toBe(true)
            applied.push(messageId)
            delivered = false
          }
          if (fault === "crossed" && awaiting) delivered = true
          if (!delivered) return ok([])
        } else {
          if (fault === "timeout") return Effect.never
          if (polls++ % 2 === 0) return ok([])
          delivered = true
        }
        return ok([{
          update_id: messageId,
          callback_query: {
            id: "private-id-" + messageId, data: fault === "action" ? "other" : action,
            from: { id: fault === "actor" ? 98765 : Number(credentials.userId), is_bot: false },
            message: { date: 0, message_id: messageId, chat },
          },
        }])
      }

      if (method === "answerCallbackQuery") {
        expect(body.callback_query_id === "private-id-" + messageId).toBe(true)
        if (webhook || answered) return deny(403)
        answered = true
        answers.push(relay ? "relay" : "polling")
        return ok(true)
      }
      return deny(400)
    }).pipe(Effect.flatMap((result) => Effect.isEffect(result) ? result : Effect.succeed(result))),
  }))

  const receiver = Layer.succeed(PilotReceiver, PilotReceiver.of({
    port: 45000, configure: () => Effect.void,
    arm: (expected) => Effect.sync(() => {
      expect(expected.action === action && expected.messageId === messageId &&
        expected.chatId === credentials.chatId && expected.userId === credentials.userId).toBe(true)
      armed.push(expected)
      awaiting = expected
      monitored = false
    }),
    received: () => {
      if (fault === "receiver") return Effect.fail(new GatewayError({ kind: "Unavailable" }))
      if (!monitored) {
        monitored = true
        return Effect.succeed(null)
      }
      return Effect.succeed({
        id: "private-id-" + messageId, at: 10, retried: fault !== "retry" && awaiting?.failFirst === true,
      })
    },
  }))

  const input: ScenarioInput = {
    ...credentials,
    progress: (event) => Effect.sync(() => {
      events.push(event)
      if (event.phase === "started" && (event.step === "webhookClick" || event.step === "retryClick")) {
        armedBeforeClick &&= awaiting?.messageId === messageId
      }
    }),
    ...override,
  }

  const run = () => Effect.runPromise(Effect.gen(function* () {
    const child = yield* runScenarios(input).pipe(
      Effect.provide([client, receiver]), Effect.catch((error) => Effect.succeed(error)), Effect.forkChild,
    )
    yield* TestClock.adjust("3 minutes")
    return yield* Fiber.join(child)
  }).pipe(Effect.provide(TestClock.layer())))

  return { run, events, media, answers, applied, armed, removed, calls: () => calls, armedBeforeClick: () => armedBeforeClick }
}

test("pilot sends only to the paired group and checks clicks, ownership, offsets and signed retries", async () => {
  const fx = fixture()
  expect(await fx.run()).toBeUndefined()
  expect(fx.media).toEqual(["sendDocument", "sendPhoto", "sendMediaGroup"])
  expect(fx.answers).toEqual(["polling", "relay"])
  expect(fx.applied).toEqual([106, 109])
  expect(fx.removed).toEqual([106, 107, 108, 109])
  expect(fx.armedBeforeClick()).toBe(true)
  expect(fx.armed.map((a) => a.failFirst)).toEqual([false, true])
  expect(fx.events.filter((e) => e.phase === "started" && e.step.endsWith("Click")).map((e) => e.step))
    .toEqual(["pollClick", "webhookClick", "retryClick", "relayClick"])
  expect(fx.events.filter((e) => e.phase !== "started").every((e) => e.phase === "passed" && e.elapsedMs !== undefined))
    .toBe(true)
  expect(sanitized(fx.events)).toBe(true)
})

for (const [fault, kind, step] of [
  ["wrongOwner", "Isolation", "foreignEdit"], ["actor", "Mismatch", "pollClick"],
  ["action", "Mismatch", "pollClick"], ["receiver", "Receiver", "webhookClick"],
  ["retry", "Mismatch", "retryClick"], ["timeout", "Timeout", "pollClick"],
  ["crossed", "Isolation", "webhookClear"], ["album", "Mismatch", "album"],
] as const) {
  test("pilot fails closed on " + fault + " without leaking diagnostics", async () => {
    const fx = fixture(fault)
    const error = await fx.run()
    expect(error?.kind).toBe(kind)
    expect(fx.events.at(-1)?.step).toBe(step)
    expect(fx.events.at(-1)?.phase).toBe("failed")
    expect(sanitized([error, fx.events])).toBe(true)
    if (["wrongOwner", "actor", "action", "timeout", "album"].includes(fault)) expect(fx.answers.length).toBe(0)
  })
}

test("pilot rejects unsafe configuration before the first request", async () => {
  for (const invalid of [{ chatId: "123" }, { userId: "0" }, { port: 65536 }, { webhook: credentials.polling },
    { relayKey: Redacted.make("rk_bad") }, { relayToken: Redacted.make("104:bad/path") }]) {
    const fx = fixture(undefined, invalid)
    expect((await fx.run())?.kind).toBe("InvalidInput")
    expect(fx.calls()).toBe(0)
  }
})

test("the HTTP client confines credentials to loopback and suppresses paths, redirects and response bodies", async () => {
  let calls = 0
  let safe = true
  const spans: Tracer.Span[] = []
  const tracer = Tracer.make({
    span(options) {
      const span = Tracer.nativeTracer.span(options)
      spans.push(span)
      return span
    },
  })
  const transport = Object.assign(async (input: unknown, init?: RequestInit) => {
    calls++
    const url = new URL(String(input))
    safe &&= url.origin === "http://127.0.0.1:" + credentials.port &&
      url.pathname === "/bot" + Redacted.value(credentials.relayToken) + "/getMe" && init?.method === "POST" &&
      init.redirect === "manual" && init.credentials === "omit" && (init as BunFetchRequestInit).proxy === false &&
      new Headers(init.headers).get("authorization") === "Bearer " + Redacted.value(credentials.relayKey)
    if (calls === 1) return Response.json({ ok: true, result: true })
    if (calls === 2) return Response.redirect("https://example.invalid/", 307)
    if (calls === 3) return new Response("private-payload")
    if (calls === 4) return Response.json({}, { headers: { "X-Gateway-Callbacks": "inactive" } })
    throw new Error("private-payload")
  }, { preconnect: fetch.preconnect })
  await Effect.runPromise(Effect.gen(function* () {
    const client = yield* ScenarioClient
    const request = {
      auth: { token: credentials.relayToken, key: credentials.relayKey },
      port: credentials.port, method: "getMe" as const, body: {},
    }
    expect((yield* client.post(request)).status).toBe(200)
    for (const kind of ["Transport", "Response", "Mismatch", "Transport"] as const) {
      const error = yield* Effect.flip(client.post(request))
      expect(error.kind).toBe(kind)
      expect(sanitized(error)).toBe(true)
    }
    expect((yield* Effect.flip(client.post({ ...request, port: 0 }))).kind).toBe("InvalidInput")
  }).pipe(
    Effect.provide(ScenarioClientLive), Effect.provideService(FetchHttpClient.Fetch, transport),
    Effect.provideService(Tracer.Tracer, tracer),
  ))
  expect(calls).toBe(5)
  expect(safe).toBe(true)
  expect(sanitized(spans.map((span) => [span.name, Array.from(span.attributes)]))).toBe(true)
})
