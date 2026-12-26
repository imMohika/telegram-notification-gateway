import { expect, test } from "bun:test"
import { Clock, Deferred, Effect, Fiber, Layer, Redacted } from "effect"
import { SqlClient } from "effect/sql"
import { Bot, InputFile } from "grammy"
import { Telegram } from "../src/services/contracts.ts"
import { Delivery, DeliveryLive, DeliveryWorkerLive, processDelivery } from "../src/services/delivery.ts"
import { fixture, fixtureTokens, provision, type Fixture } from "./http.fixture.ts"
import { actor, issue } from "./registry.fixture.ts"

const setup = Effect.gen(function* () {
  const fx = yield* fixture
  const credentials = yield* provision(fx)
  const sql = yield* Effect.service(SqlClient.SqlClient).pipe(Effect.provideContext(fx.context))
  const delivery = yield* Effect.service(Delivery).pipe(Effect.provideContext(fx.context))
  const tick = processDelivery.pipe(Effect.provideContext(fx.context))
  return { fx, ...credentials, sql, delivery, tick }
})

const chat = "-10012345"
const key = "idempotency-canary-947"
const content = "delivery-private-content-96"

function send(fx: Fixture, token: string, text = content, id = key, queue = false) {
  return fx.call("/bot" + token + "/sendMessage", {
    method: "POST",
    headers: {
      "content-type": "application/json", "idempotency-key": id, ...(queue ? { prefer: "respond-async" } : {}),
    },
    body: JSON.stringify({ chat_id: chat, text }),
  })
}

const receipt = (response: Response) => Effect.promise(() => response.json())

test("idempotent sends preserve Telegram replies and isolate credentials, payloads and hot keys", () =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const { fx, virtual, sql } = yield* setup
    const concurrent = yield* Effect.all(Array.from({ length: 6 }, () => send(fx, virtual)), { concurrency: 6 })
    expect(concurrent.some((res) => res.status === 200)).toBe(true)
    expect(concurrent.every((res) => [200, 409].includes(res.status))).toBe(true)
    const first = concurrent.find((res) => res.status === 200)!
    const replay = yield* send(fx, virtual)
    expect(replay.status).toBe(200)
    expect(replay.headers.get("x-request-id")).not.toBe(first.headers.get("x-request-id"))
    const original = yield* Effect.promise(() => first.text())
    expect((yield* Effect.promise(() => replay.text())) === original).toBe(true)
    expect((yield* send(fx, virtual, "changed")).status).toBe(409)
    expect((yield* send(fx, virtual, content, key, true)).status).toBe(409)
    expect(fx.upstream.calls).toBe(4)
    const bot = (yield* fx.registry.snapshot()).bots.find((row) => row.mode === "managed")!
    const second = yield* issue("virtual", [bot]).pipe(Effect.provideContext(fx.context))
    expect((yield* send(fx, Redacted.value(second.value))).status).toBe(200)
    expect(fx.upstream.calls).toBe(5)
    const audit = JSON.stringify([yield* sql`SELECT * FROM deliveries`, fx.logs])
    for (const forbidden of [content, virtual, key, fixtureTokens.managed]) expect(audit.includes(forbidden)).toBe(false)
    const history = yield* fx.registry.history({ offset: 0, limit: 20 })
    expect(history.filter((entry) => entry.outcome === "accepted")).toHaveLength(2)
    expect(history.some((entry) => entry.outcome === "replayed")).toBe(true)
  }))))

test("same-key multipart retransmits compare bytes independently of wire boundaries", () =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const { fx, relay } = yield* setup
    const path = "/bot" + fixtureTokens.keyed + "/sendDocument"
    const doc = (data: string, bearer = false, name = "doc.txt") => {
      const body = new FormData()
      body.append("chat_id", chat)
      body.append("document", new Blob([data]), name)
      return fx.call(bearer ? path : "/r/" + relay + path, {
        method: "POST", body,
        headers: { "idempotency-key": key, ...(bearer ? { authorization: "Bearer " + relay } : {}) },
      })
    }
    expect((yield* doc("document")).status).toBe(200)
    expect((yield* doc("document", true)).status).toBe(200)
    expect((yield* doc("different")).status).toBe(409)
    expect((yield* doc("document", false, "renamed.txt")).status).toBe(409)
    expect(fx.upstream.calls).toBe(4)
  }))))

test("an ambiguous send is never retried and expiry is the only automatic release", () =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const { fx, virtual, sql, delivery } = yield* setup
    expect((yield* send(fx, virtual, "drop")).status).toBe(502)
    expect((yield* send(fx, virtual, "drop")).status).toBe(409)
    expect(fx.upstream.calls).toBe(4)
    expect((yield* sql`SELECT state, reserved FROM deliveries`)[0]).toEqual({ state: "unknown", reserved: 0 })
    yield* sql`UPDATE deliveries SET expiresAt = 0`
    yield* delivery.prune
    expect(yield* sql`SELECT id FROM deliveries`).toHaveLength(0)
    expect((yield* send(fx, virtual)).status).toBe(200)
    expect(fx.upstream.calls).toBe(5)
  }))))

test("async requests require explicit supported inputs and protect content until the worker completes", () =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const { fx, virtual, sql, tick } = yield* setup
    const path = "/bot" + virtual + "/sendMessage"
    const query = "?chat_id=" + chat + "&text=testing"
    const headers = { prefer: "respond-async" }
    expect((yield* fx.call(path + query, { headers })).status).toBe(400)
    expect((yield* fx.call(path + query, { headers: { ...headers, "idempotency-key": key } })).status).toBe(400)
    expect((yield* send(fx, fixtureTokens.plain, content, key, true)).status).toBe(400)
    expect((yield* send(fx, virtual, content, "x,y")).status).toBe(400)
    const queued = yield* send(fx, virtual, content, key, true)
    expect(queued.status).toBe(202)
    const id = queued.headers.get("x-request-id")
    expect(yield* receipt(queued)).toMatchObject({ result: { delivery_id: id, state: "queued", attempts: 0 } })
    expect((yield* send(fx, virtual, content, key, true)).status).toBe(202)
    expect(fx.upstream.calls).toBe(3)
    const data = JSON.stringify(yield* sql`SELECT * FROM deliveries`)
    for (const forbidden of [content, key, virtual, fixtureTokens.managed]) expect(data.includes(forbidden)).toBe(false)
    expect((yield* Effect.all([tick, tick], { concurrency: 2 })).filter(Boolean)).toHaveLength(1)
    expect(fx.upstream.calls).toBe(4)
    const final = yield* send(fx, virtual, content, key, true)
    expect(final.status).toBe(200)
    expect(yield* receipt(final)).toMatchObject({ result: { delivery_id: id, state: "delivered", attempts: 1, status: 200 } })
    expect(yield* tick).toBe(false)
    expect((yield* sql`SELECT ciphertext, reserved FROM deliveries`)[0]).toEqual({ ciphertext: null, reserved: 0 })
    expect((yield* fx.registry.snapshot()).today).toBe(1)
  }))))

test("worker rechecks revocation and an unknown response remains terminal across a restart", () =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const { fx, virtual, sql, delivery, tick } = yield* setup
    expect((yield* send(fx, virtual, "drop", "unknown", true)).status).toBe(202)
    expect(yield* tick).toBe(true)
    expect(yield* tick).toBe(false)
    expect((yield* send(fx, virtual, "claimed", "interrupted", true)).status).toBe(202)
    expect(yield* delivery.take().pipe(Effect.map(Boolean))).toBe(true)
    expect((yield* send(fx, virtual, "pending", "pending", true)).status).toBe(202)
    const restored = yield* Layer.build(Layer.fresh(DeliveryLive)).pipe(Effect.provideContext(fx.context))
    const credential = (yield* fx.registry.snapshot()).credentials.find((row) => row.kind === "virtual")!
    yield* fx.registry.admin(actor, { op: "revoke", target: credential })
    const restart = processDelivery.pipe(Effect.provideContext(restored), Effect.provideContext(fx.context))
    expect(yield* restart).toBe(true)
    expect(yield* restart).toBe(false)
    expect(fx.upstream.calls).toBe(4)
    expect(yield* sql`SELECT state, ciphertext FROM deliveries ORDER BY rowid`).toEqual([
      { state: "unknown", ciphertext: null }, { state: "unknown", ciphertext: null }, { state: "failed", ciphertext: null },
    ])
    expect((yield* send(fx, virtual, "pending", "pending", true)).status).toBe(401)
  }))))

test("only an explicit flood refusal schedules another attempt, with a strict retry budget", () =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const { fx, virtual, sql, tick } = yield* setup
    const queued = yield* send(fx, virtual, "throttle", key, true)
    expect(queued.status).toBe(202)
    for (let attempt = 1; attempt <= 5; attempt++) {
      const before = yield* Clock.currentTimeMillis
      expect(yield* tick).toBe(true)
      expect(yield* tick).toBe(false)
      const [record] = yield* sql<{ state: string; attempts: number; nextAt: number }>`
        SELECT state, attempts, nextAt FROM deliveries`
      expect(record?.attempts).toBe(attempt)
      expect(record?.state).toBe(attempt === 5 ? "rejected" : "queued")
      if (attempt < 5) expect(record!.nextAt).toBeGreaterThanOrEqual(before + 9000)
      yield* sql`UPDATE deliveries SET nextAt = 0`
    }
    expect(yield* tick).toBe(false)
    expect(fx.upstream.calls).toBe(8)
  }))))

test("a changed grant blocks both cached replies and queued delivery without a new network attempt", () =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const { fx, virtual, sql, tick } = yield* setup
    expect((yield* send(fx, virtual)).status).toBe(200)
    expect((yield* send(fx, virtual, content, "pending", true)).status).toBe(202)
    const snapshot = yield* fx.registry.snapshot()
    const bot = snapshot.bots.find((row) => row.mode === "managed")!
    yield* fx.registry.admin(actor, { op: "botPolicy", target: bot, policy: { ...bot.policy, chats: [] } })
    expect((yield* send(fx, virtual)).status).toBe(403)
    expect(yield* tick).toBe(true)
    expect((yield* sql`SELECT state, status FROM deliveries WHERE async = 1`)[0]).toEqual({ state: "failed", status: 403 })
    expect(fx.upstream.calls).toBe(4)
  }))))

test("queued templates are revalidated before dispatch, and queue data is bound to its own row", () =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const { fx, virtual, sql, tick } = yield* setup
    const bot = (yield* fx.registry.snapshot()).bots.find((row) => row.mode === "managed")!
    yield* fx.registry.admin(actor, {
      op: "botPolicy", target: bot, policy: {
        ...bot.policy, templates: [{ name: "status", text: "{{service}} is online" }], templateNames: ["status"],
      },
    })
    const enqueue = (id: string) => fx.call("/bot" + virtual + "/sendMessage", {
      method: "POST",
      headers: { "content-type": "application/json", "idempotency-key": id, prefer: "respond-async" },
      body: JSON.stringify({ template: "status", variables: { service: id }, chat_id: chat }),
    })
    expect((yield* enqueue("one")).status).toBe(202)
    expect(yield* tick).toBe(true)
    expect(fx.upstream.calls).toBe(4)
    expect((yield* enqueue("two")).status).toBe(202)
    expect((yield* enqueue("three")).status).toBe(202)
    yield* sql`UPDATE deliveries SET ciphertext = (SELECT ciphertext FROM deliveries WHERE rowid = 3) WHERE rowid = 2`
    expect(yield* tick).toBe(true)
    expect((yield* sql`SELECT state FROM deliveries WHERE rowid = 2`)[0]).toEqual({ state: "failed" })
    yield* fx.registry.admin(actor, {
      op: "botPolicy", target: { ...bot, revision: bot.revision + 1 }, policy: bot.policy,
    })
    expect(yield* tick).toBe(true)
    expect((yield* sql`SELECT state, status FROM deliveries WHERE rowid = 3`)[0]).toEqual({ state: "failed", status: 403 })
    expect(fx.upstream.calls).toBe(4)
  }))))

test("saturation rejects new work while preserving existing receipts and the queue deadline", () =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const { fx, virtual, sql, delivery, tick } = yield* setup
    expect((yield* send(fx, virtual, content, key, true)).status).toBe(202)
    yield* sql`UPDATE deliveries SET reserved = 134217728`
    expect((yield* send(fx, virtual, content, "other", true)).status).toBe(429)
    expect((yield* send(fx, virtual, content, key, true)).status).toBe(202)
    yield* sql`UPDATE deliveries SET deadline = 0`
    expect(yield* tick).toBe(false)
    yield* delivery.prune
    const expired = yield* send(fx, virtual, content, key, true)
    expect(yield* receipt(expired)).toMatchObject({ result: { state: "failed", status: 408 } })
    expect(fx.upstream.calls).toBe(3)
  }))))

test("the idle scheduler only reads and an interrupted live worker never resends a claimed job", () =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const { fx, virtual, sql, tick } = yield* setup
    yield* sql`PRAGMA query_only = ON`
    expect(yield* tick).toBe(false)
    yield* sql`PRAGMA query_only = OFF`
    expect((yield* send(fx, virtual, content, key, true)).status).toBe(202)
    const started = yield* Deferred.make<void>()
    const worker = yield* Layer.launch(DeliveryWorkerLive).pipe(
      Effect.provideService(Telegram, {
        verify: () => Effect.die("unexpected verification"),
        send: () => Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never)),
      }),
      Effect.provideContext(fx.context),
      Effect.forkScoped,
    )
    yield* Deferred.await(started).pipe(Effect.timeout("3 seconds"))
    yield* Fiber.interrupt(worker).pipe(Effect.timeout("2 seconds"))
    expect(yield* tick).toBe(false)
    expect((yield* sql`SELECT state, status, reserved FROM deliveries`)[0])
      .toEqual({ state: "unknown", status: 499, reserved: 0 })
    expect(fx.upstream.calls).toBe(3)
  }))))

test("cached flood refusals expire with the upstream delay and local denials leave no reservation", () =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const { fx, virtual, sql } = yield* setup
    const snapshot = yield* fx.registry.snapshot()
    const bot = snapshot.bots.find((row) => row.mode === "managed")!
    yield* fx.registry.admin(actor, { op: "botPolicy", target: bot, policy: { ...bot.policy, limit: 1 } })
    const before = yield* Clock.currentTimeMillis
    expect((yield* send(fx, virtual, "throttle")).status).toBe(429)
    const replay = yield* send(fx, virtual, "throttle")
    expect(yield* receipt(replay)).toMatchObject({ parameters: { retry_after: 9 } })
    expect((yield* send(fx, virtual, content, "slow")).status).toBe(429)
    const after = yield* Clock.currentTimeMillis
    const rows = yield* sql<{ expiresAt: number }>`SELECT expiresAt FROM deliveries`
    expect(rows).toHaveLength(1)
    expect(rows[0]!.expiresAt).toBeGreaterThanOrEqual(before + 9000)
    expect(rows[0]!.expiresAt).toBeLessThanOrEqual(after + 9000)
    expect(fx.upstream.calls).toBe(4)
  }))))

test("a read-only receipt lookup cannot enqueue a missing or expired job", () =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const { fx, virtual, sql } = yield* setup
    const lookup = fx.call("/bot" + virtual + "/sendMessage", {
      method: "POST", body: JSON.stringify({ chat_id: chat, text: content }),
      headers: { "content-type": "application/json", "idempotency-key": key, prefer: "status-only" },
    })
    expect((yield* lookup).status).toBe(404)
    expect(yield* sql`SELECT id FROM deliveries`).toHaveLength(0)
    const queued = yield* send(fx, virtual, content, key, true)
    expect(yield* receipt(yield* lookup)).toMatchObject({ result: {
      delivery_id: queued.headers.get("x-request-id"), state: "queued",
    } })
    yield* sql`UPDATE deliveries SET expiresAt = 0`
    expect((yield* lookup).status).toBe(404)
    expect(yield* sql`SELECT id FROM deliveries WHERE expiresAt > 0`).toHaveLength(0)
    expect(fx.upstream.calls).toBe(3)
  }))))

test("rotation invalidates both an old queued credential and its receipt lookup scope", () =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const { fx, virtual, sql, tick } = yield* setup
    const credential = (yield* fx.registry.snapshot()).credentials.find((row) => row.kind === "virtual")!
    expect((yield* send(fx, virtual, content, key, true)).status).toBe(202)
    const claim = yield* fx.registry.admin(actor, { op: "rotate", target: credential })
    const current = Redacted.value(yield* fx.registry.claim(claim!))
    const status = (token: string) => fx.call("/bot" + token + "/sendMessage", {
      method: "POST", body: JSON.stringify({ chat_id: chat, text: content }),
      headers: { "content-type": "application/json", "idempotency-key": key, prefer: "status-only" },
    })
    expect((yield* status(virtual)).status).toBe(401)
    expect((yield* status(current)).status).toBe(404)
    expect(yield* tick).toBe(true)
    expect(yield* sql`SELECT state, status FROM deliveries`).toEqual([{ state: "failed", status: 401 }])
    expect(fx.upstream.calls).toBe(3)
  }))))

test("grammY retries can regenerate multipart aliases without bypassing idempotency", () =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const { fx, virtual } = yield* setup
    const bot = new Bot(virtual, { client: {
      apiRoot: fx.origin,
      fetch: (url: string, options: RequestInit) => {
        const headers = new Headers(options.headers)
        headers.set("idempotency-key", key)
        return fetch(url, { ...options, headers })
      },
    } })
    const upload = () => Effect.promise(() => bot.api.sendDocument(chat, new InputFile(Buffer.from(content), "x.txt"))
      .then(() => true, () => false))
    expect(yield* upload()).toBe(true)
    expect(yield* upload()).toBe(true)
    expect(fx.upstream.calls).toBe(4)
  }))))

test("album aliases may change but item ordering, filenames, byte contents and captions must match", () =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const { fx, virtual } = yield* setup
    const album = (suffix: string, changes: { swapped?: boolean; file?: string; bytes?: string; caption?: string } = {}) => {
      const body = new FormData()
      const first = "first" + suffix
      const next = "next" + suffix
      body.append("chat_id", chat)
      body.append("media", JSON.stringify([
        { type: "document", media: "attach://" + (changes.swapped ? next : first), caption: changes.caption ?? "attach://first" },
        { type: "document", media: "attach://" + (changes.swapped ? first : next) },
      ]))
      body.append(first, new Blob([changes.bytes ?? "abc"]), changes.file ?? "a.bin")
      body.append(next, new Blob(["xyz"]), "b.bin")
      return fx.call("/bot" + virtual + "/sendMediaGroup", {
        method: "POST", body, headers: { "idempotency-key": key },
      })
    }
    expect((yield* album("")).status).toBe(200)
    expect((yield* album("again")).status).toBe(200)
    expect((yield* album("again", { swapped: true })).status).toBe(409)
    expect((yield* album("again", { file: "different.bin" })).status).toBe(409)
    expect((yield* album("again", { bytes: "abd" })).status).toBe(409)
    expect((yield* album("again", { caption: "attach://firstagain" })).status).toBe(409)
    expect(fx.upstream.calls).toBe(4)
  }))))
