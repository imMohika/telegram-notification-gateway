import { expect, test } from "bun:test"
import { Effect, Fiber, Layer, Redacted, Tracer } from "effect"
import { FetchHttpClient } from "effect/http"
import { TestClock } from "effect/testing"
import { Telegram, type Payload } from "../src/services/contracts.ts"
import { TelegramLive } from "../src/telegram/index.ts"

const secret = Redacted.make("42:offline-canary")
const user = { id: 42, username: "test_service_bot", is_bot: true }
const payload: Payload = { body: JSON.stringify({ chat_id: "7", text: "private-text" }), chatId: "7", units: 1 }

function testLayer(respond: (url: string, init: RequestInit) => Response | Promise<Response>) {
  const mock = Object.assign(
    async (input: unknown, init?: RequestInit) => respond(String(input), init ?? {}),
    { preconnect: fetch.preconnect },
  )
  return TelegramLive.pipe(
    Layer.provide(FetchHttpClient.layer),
    Layer.provide(Layer.succeed(FetchHttpClient.Fetch, mock)),
  )
}

test("enrollment makes a single fixed-origin request, rejects invalid tokens before dispatch, and verifies identity", async () => {
  let calls = 0
  const gateway = testLayer((url, init) => {
    calls++
    expect(url === "https://api.telegram.org/bot" + Redacted.value(secret) + "/getMe").toBe(true)
    expect(init.method).toBe("POST")
    expect(init.redirect).toBe("manual")
    expect(init.credentials).toBe("omit")
    const headers = new Headers(init.headers)
    for (const key of ["cookie", "host", "authorization", "traceparent", "x-forwarded-for"]) expect(headers.has(key)).toBe(false)
    return Response.json({ ok: true, result: calls === 1 ? user : { ...user, id: 43 } })
  })
  await Effect.runPromise(Effect.gen(function* () {
    const telegram = yield* Telegram
    for (const value of ["42:bad%2Fsecret", "42:test/name", " 42:test", "42:test\n", "42:secret#x", "42:x?y"]) {
      expect((yield* Effect.flip(telegram.verify(Redacted.make(value)))).kind).toBe("BadRequest")
    }
    expect(calls).toBe(0)
    expect(yield* telegram.verify(secret)).toEqual({ id: "42", username: user.username })
    expect(calls).toBe(1)
    expect((yield* Effect.flip(telegram.verify(secret))).kind).toBe("Upstream")
    expect(calls).toBe(2)
  }).pipe(Effect.provide(gateway)))
})

test("the transport preserves successful Telegram envelopes, error details, and retry_after", async () => {
  const replies = [
    { status: 200, body: { ok: true, result: { message_id: 8, chat: { id: 7 }, extra: ["preserved"] } } },
    { status: 403, body: { ok: false, error_code: 403, description: "Forbidden" } },
    { status: 429, body: { ok: false, error_code: 429, description: "Wait", parameters: { retry_after: 2 } } },
  ]
  let calls = 0
  const gateway = testLayer((url, init) => {
    expect(url.endsWith("/sendMessage")).toBe(true)
    expect(new Headers(init.headers).get("content-type")).toBe("application/json")
    expect(init.body instanceof Uint8Array).toBe(true)
    const reply = replies[calls++]!
    return Response.json(reply.body, { status: reply.status, headers: { "set-cookie": "not-for-clients=1" } })
  })
  await Effect.runPromise(Effect.gen(function* () {
    const telegram = yield* Telegram
    for (const reply of replies) {
      const response = yield* telegram.send(secret, "sendMessage", payload)
      expect(response.status).toBe(reply.status)
      expect(response.headers.has("set-cookie")).toBe(false)
      expect(yield* Effect.promise(() => response.json())).toEqual(reply.body)
    }
    expect(calls).toBe(replies.length)
  }).pipe(Effect.provide(gateway)))
})

test("transport faults and invalid or credential-bearing upstream responses yield sanitized failures without retries", async () => {
  const spans: Tracer.Span[] = []
  const tracer = Tracer.make({
    span: (options) => {
      const span = Tracer.nativeTracer.span(options)
      spans.push(span)
      return span
    },
  })
  const faults = [
    () => new Response(null, { status: 302, headers: { location: "https://other.invalid" } }),
    () => new Response("gateway"),
    () => Response.json({ ok: true }),
    () => Response.json({ unexpected: 1 }),
    () => Response.json({ ok: false, error_code: 400, description: Redacted.value(secret) }, { status: 400 }),
    () => Response.json({ ok: true, result: "x".repeat(4 * 1024 * 1024) }),
    () => { throw new Error("response lost after acceptance " + Redacted.value(secret)) },
  ]
  let calls = 0
  const gateway = testLayer(() => faults[calls++]!())
  await Effect.runPromise(Effect.gen(function* () {
    const telegram = yield* Telegram
    for (let i = 0; i < faults.length; i++) {
      const error = yield* Effect.flip(telegram.send(secret, "sendMessage", payload))
      expect(error.kind).toBe("Upstream")
      expect(JSON.stringify(error).includes("canary")).toBe(false)
      expect(calls).toBe(i + 1)
    }
  }).pipe(Effect.provide(gateway), Effect.withTracer(tracer)))
  const visible = JSON.stringify(
    spans.map((span) => [span.name, Object.fromEntries(span.attributes), span.status]),
    (_, value) => typeof value === "bigint" ? String(value) : value,
  )
  expect(visible.includes("Telegram.dispatch")).toBe(true)
  for (const term of ["api.telegram.org", "canary", "private-text"]) expect(visible.includes(term)).toBe(false)
})

test("the deadline includes a stalled response body and does not resend", async () => {
  let attempts = 0
  const gateway = testLayer(() => {
    attempts++
    return new Response(new ReadableStream<Uint8Array>({ start() {} }))
  })
  await Effect.runPromise(Effect.gen(function* () {
    const telegram = yield* Telegram
    const request = yield* Effect.forkChild(Effect.flip(telegram.send(secret, "sendMessage", payload)))
    yield* TestClock.adjust("16 seconds")
    expect((yield* Fiber.join(request)).kind).toBe("Timeout")
    expect(attempts).toBe(1)
  }).pipe(Effect.provide(gateway), Effect.provide(TestClock.layer())))
})
