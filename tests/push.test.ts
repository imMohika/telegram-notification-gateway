import { expect, test } from "bun:test"
import { createHmac } from "node:crypto"
import { Effect, Fiber, Layer, Redacted, Tracer } from "effect"
import { FetchHttpClient } from "effect/http"
import { Dns, NetAddress } from "effect/net"
import { TestClock } from "effect/testing"
import { pushBodyLimit, pushHeaders, signPush, verifyPush } from "../src/inbound/push-signature.ts"
import { Push, PushFromNetwork, type PushJob } from "../src/inbound/push-transport.ts"
import { GatewayError } from "../src/services/contracts.ts"

const secret = "wh_" + "K".repeat(43)
const eventId = "evt_canary"
const payload = '{"update_id":1, "callback_query":{"data":"تأیید"}}'
const endpoint = "https://hooks.example.net:443/canary%20path?q=one%20two"
const address = "93.184.216.34"
const job: PushJob = {
  reauthorize: () => Effect.void,
  id: eventId, url: Redacted.make(endpoint), body: Redacted.make(payload),
  key: Redacted.make(secret), attempts: 1, expiresAt: Number.MAX_SAFE_INTEGER,
}

type FetchCall = (url: string, init: BunFetchRequestInit) => Response | Promise<Response>

function network(lookup: (name: string) => readonly string[], call: FetchCall) {
  const dns = Dns.make({
    lookup: (name) => Effect.sync(() => lookup(name).map(NetAddress.ipFromStringUnsafe)),
  })
  const mock = Object.assign(
    async (input: unknown, init?: BunFetchRequestInit) => call(String(input), init ?? {}),
    { preconnect: fetch.preconnect },
  )
  return PushFromNetwork.pipe(
    Layer.provide([Layer.succeed(Dns.Dns, dns), FetchHttpClient.layer]),
    Layer.provide(Layer.succeed(FetchHttpClient.Fetch, mock)),
  )
}

test("the standalone verifier binds the event ID, Unix seconds and exact UTF-8 bytes", () => {
  const timestamp = "1830000000"
  const at = Number(timestamp) * 1_000
  const bytes = Buffer.from(payload)
  const reference = "v1=" + createHmac("sha256", secret)
    .update(timestamp + "." + eventId + "." + payload).digest("hex")
  const headers = new Headers({
    [pushHeaders.id]: eventId, [pushHeaders.timestamp]: timestamp, [pushHeaders.signature]: reference,
  })
  expect(signPush(secret, eventId, timestamp, bytes) === reference).toBe(true)
  expect(verifyPush(secret, headers, bytes, at) === eventId).toBe(true)
  expect(verifyPush(secret, headers, bytes, at + 300_000) === eventId).toBe(true)
  expect(verifyPush(secret, headers, bytes, at + 301_000)).toBeUndefined()
  expect(verifyPush(secret, headers, bytes, at - 301_000)).toBeUndefined()
  expect(verifyPush(secret, headers, Buffer.from(payload.trim() + " "), at)).toBeUndefined()
  expect(verifyPush("wh_" + "L".repeat(43), headers, bytes, at)).toBeUndefined()
  for (const [name, value] of [
    [pushHeaders.id, "changed"], [pushHeaders.timestamp, "1830000001"],
    [pushHeaders.timestamp, "01830000000"], [pushHeaders.signature, "v2=" + reference.slice(3)],
    [pushHeaders.signature, "v1=malformed"], [pushHeaders.id, "ambiguous.id"],
  ] as const) {
    const changed = new Headers(headers)
    changed.set(name, value)
    expect(verifyPush(secret, changed, bytes, at)).toBeUndefined()
  }
  for (const name of Object.values(pushHeaders)) {
    const changed = new Headers(headers)
    changed.append(name, headers.get(name)!)
    expect(verifyPush(secret, changed, bytes, at)).toBeUndefined()
    changed.delete(name)
    expect(verifyPush(secret, changed, bytes, at)).toBeUndefined()
  }
})

test("bad destinations, oversize bodies and invalid signing material fail before network access", async () => {
  let lookups = 0
  let calls = 0
  const layer = network(() => { lookups++; return [address] }, () => { calls++; return new Response() })
  await Effect.runPromise(Effect.gen(function* () {
    const push = yield* Push
    for (const url of [
      "http://hooks.example.net", "https://hooks.example.net:8443", "https://user:pass@hooks.example.net",
      "https://@hooks.example.net", "https://hooks.example.net/#", "https://hooks.example.net#fragment",
      "https://127.0.0.1", "https://[::1]", "https://2130706433/", "https://0x7f.0.0.1",
      "https://localhost", "https://token.localhost/", "https://foo.local/", "https://foo.internal",
      "https://bad..example.net", "https://name", "https://example.net.", "https://example.net\\@host.net",
      "https://example.net/\nsecond", " https://example.net", "https://example.net/" + "a".repeat(2048),
    ]) {
      expect((yield* Effect.flip(push.validate(Redacted.make(url)))).kind).toBe("BadRequest")
    }
    const oversize = Redacted.make("é".repeat(pushBodyLimit / 2 + 1))
    expect((yield* Effect.flip(push.send({ ...job, body: oversize }))).kind).toBe("TooLarge")
    expect((yield* Effect.flip(push.send({ ...job, attempts: 0 }))).kind).toBe("BadRequest")
    expect((yield* Effect.flip(push.send({ ...job, id: "bad\r\ninjection" }))).kind).toBe("BadRequest")
    expect((yield* Effect.flip(push.send({ ...job, key: Redacted.make("bad") }))).kind).toBe("BadRequest")
  }).pipe(Effect.provide(layer)))
  expect(lookups).toBe(0)
  expect(calls).toBe(0)
})

test("resolve every attempt and reject a single unsafe result in either address family", async () => {
  let records = [address]
  let lookups = 0
  let calls = 0
  const layer = network(() => { lookups++; return records }, () => { calls++; return new Response() })
  await Effect.runPromise(Effect.gen(function* () {
    const push = yield* Push
    yield* push.validate(job.url)
    const privateAddresses = [
      "0.0.0.0", "10.0.0.1", "127.0.0.1", "100.100.100.200", "168.63.129.16", "169.254.169.254",
      "172.18.1.2", "192.168.0.1", "192.0.0.8", "192.0.2.5", "198.18.1.1", "198.51.100.1",
      "203.0.113.35", "224.0.0.1", "255.255.255.255", "::", "::1", "::ffff:127.0.0.1", "fc00::1",
      "fe80::1", "ff02::1", "64:ff9b::a00:1", "2001::1", "2001:db8::1", "2002:7f00:1::", "3fff::1",
    ]
    for (const unsafe of privateAddresses) {
      records = [address, unsafe]
      expect((yield* Effect.flip(push.send(job))).kind).toBe("Forbidden")
    }
    records = []
    expect((yield* Effect.flip(push.send(job))).kind).toBe("Upstream")
    expect(lookups).toBe(privateAddresses.length + 2)
  }).pipe(Effect.provide(layer)))
  expect(calls).toBe(0)
})

test("pin a checked address, preserve Host and TLS identity, sign raw bytes and abort unread responses", async () => {
  const v6 = "2606:4700:4700::1111"
  const lookups: string[] = []
  const requests: { url: string; init: BunFetchRequestInit }[] = []
  const layer = network((name) => { lookups.push(name); return [address, v6] }, (url, init) => {
    requests.push({ url, init })
    return new Response(new ReadableStream({ start() {} }), {
      status: 302, headers: { location: "https://unsafe.example.net", "retry-after": "30" },
    })
  })
  await Effect.runPromise(Effect.gen(function* () {
    const push = yield* Push
    for (const attempts of [1, 2]) {
      const result = yield* push.send({ ...job, attempts })
      expect(result).toEqual({ status: 302, retryAfter: 30 })
    }
  }).pipe(Effect.provide(layer), Effect.provide(TestClock.layer())))
  expect(lookups.every((host) => host === "hooks.example.net.")).toBe(true)
  expect(lookups.length).toBe(2)
  expect(requests.length).toBe(2)
  for (const [index, { url, init }] of requests.entries()) {
    const host = index === 0 ? address : "[" + v6 + "]"
    expect(url === "https://" + host + "/canary%20path?q=one%20two").toBe(true)
    expect(init.method).toBe("POST")
    expect(init.redirect).toBe("manual")
    expect(init.keepalive).toBe(false)
    expect(init.proxy).toBe(false)
    expect(init.decompress).toBe(false)
    expect(init.credentials).toBe("omit")
    expect(init.tls?.serverName === "hooks.example.net").toBe(true)
    expect(init.tls?.rejectUnauthorized).toBe(true)
    expect(init.signal?.aborted).toBe(true)
    const headers = new Headers(init.headers)
    expect(headers.get("host") === "hooks.example.net").toBe(true)
    expect(headers.get("content-type")).toBe("application/json")
    for (const name of ["authorization", "cookie", "traceparent", "b3", "x-forwarded-for"]) {
      expect(headers.has(name)).toBe(false)
    }
    const bytes = init.body
    expect(bytes instanceof Uint8Array && Buffer.from(bytes).equals(Buffer.from(payload))).toBe(true)
    expect(bytes instanceof Uint8Array && verifyPush(secret, headers, bytes, 0) === eventId).toBe(true)
  }
})

test("revocation after DNS and expiration before dispatch prevent any callback", async () => {
  let lookedUp = false
  let calls = 0
  const layer = network(() => { lookedUp = true; return [address] }, () => { calls++; return new Response() })
  const reauthorize = () => Effect.fail(new GatewayError({ kind: lookedUp ? "Forbidden" : "Unavailable" }))
  await Effect.runPromise(Effect.gen(function* () {
    const push = yield* Push
    expect((yield* Effect.flip(push.send({ ...job, reauthorize }))).kind).toBe("Forbidden")
    expect((yield* Effect.flip(push.send({ ...job, expiresAt: 0 }))).kind).toBe("Forbidden")
  }).pipe(Effect.provide(layer)))
  expect(calls).toBe(0)
})

test("the deadline covers DNS both at registration and on every delivery", async () => {
  const stalled = Dns.make({ lookup: () => Effect.never })
  let calls = 0
  const mock = Object.assign(async () => { calls++; return new Response() }, { preconnect: fetch.preconnect })
  const layer = PushFromNetwork.pipe(
    Layer.provide([Layer.succeed(Dns.Dns, stalled), FetchHttpClient.layer]),
    Layer.provide(Layer.succeed(FetchHttpClient.Fetch, mock)),
  )
  await Effect.runPromise(Effect.gen(function* () {
    const push = yield* Push
    const validation = yield* Effect.forkChild(Effect.flip(push.validate(job.url)))
    const dispatch = yield* Effect.forkChild(Effect.flip(push.send(job)))
    yield* TestClock.adjust("11 seconds")
    expect((yield* Fiber.join(validation)).kind).toBe("Timeout")
    expect((yield* Fiber.join(dispatch)).kind).toBe("Timeout")
  }).pipe(Effect.provide(layer), Effect.provide(TestClock.layer())))
  expect(calls).toBe(0)
})

test("a stalled webhook times out once and interrupted HTTP requests release their connection", async () => {
  const signals: AbortSignal[] = []
  const layer = network(() => [address], (_, init) => {
    signals.push(init.signal!)
    return new Promise(() => {})
  })
  await Effect.runPromise(Effect.gen(function* () {
    const push = yield* Push
    const fiber = yield* Effect.forkChild(Effect.flip(push.send(job)))
    yield* TestClock.adjust("11 seconds")
    expect((yield* Fiber.join(fiber)).kind).toBe("Timeout")
  }).pipe(Effect.provide(layer), Effect.provide(TestClock.layer())))
  expect(signals.length).toBe(1)
  expect(signals[0]?.aborted).toBe(true)
})

test("transport failures and spans hide the destination, signature, body and key", async () => {
  const spans: Tracer.Span[] = []
  const tracer = Tracer.make({
    span: (options) => {
      const span = Tracer.nativeTracer.span(options)
      spans.push(span)
      return span
    },
  })
  const layer = network(() => [address], () => { throw new Error(endpoint + payload + secret) })
  const error = await Effect.runPromise(Effect.gen(function* () {
    return yield* Effect.flip((yield* Push).send(job))
  }).pipe(Effect.provide(layer), Effect.withTracer(tracer)))
  expect(error.kind).toBe("Upstream")
  const visible = JSON.stringify(
    [error, ...spans.map((span) => [span.name, Object.fromEntries(span.attributes), span.status])],
    (_, value) => typeof value === "bigint" ? String(value) : value,
  )
  expect(visible.includes("Push.send")).toBe(true)
  for (const term of [secret, "canary", "hooks.example.net", address, "تأیید", "v1="]) {
    expect(visible.includes(term)).toBe(false)
  }
})
