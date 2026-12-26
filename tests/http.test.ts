import { expect, test } from "bun:test"
import { Deferred, Effect, Exit, Fiber, FileSystem, Redacted, Tracer } from "effect"
import { SqlClient } from "effect/sql"
import { handleRequest } from "../src/gateway/http.ts"
import { GatewayError, Registry, Telegram, methods } from "../src/services/contracts.ts"
import { UploadDirectory } from "../src/telegram/index.ts"
import { fixture, fixtureTokens, provision, type Fixture } from "./http.fixture.ts"
import { actor, issue, target } from "./registry.fixture.ts"

function telemetryDump(fx: Fixture) {
  const traces = fx.spans.map((span) => {
    if (span.status._tag === "Ended" && Exit.isSuccess(span.status.exit)) {
      expect(span.status.exit.value === undefined, span.name).toBe(true)
    }
    const events = span instanceof Tracer.NativeSpan ? span.events : []
    return [span.name, Object.fromEntries(span.attributes), span.status, events]
  })
  return JSON.stringify([fx.logs, traces], (_, value) => typeof value === "bigint" ? String(value) : value)
}

test("runtime binds privately, verifies enrollment, routes allowed sends and sanitizes telemetry", () =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const fx = yield* fixture
    expect((yield* fx.call("/health/live")).status).toBe(200)
    expect((yield* fx.call("/health/ready")).status).toBe(200)
    const credentials = yield* provision(fx)
    expect(fx.upstream.calls).toBe(3)
    const url = "/bot" + credentials.virtual + "/sEnDmEsSaGe"
    const send = yield* fx.call(url + "?chat_id=-10012345&text=canary-text", {
      headers: { cookie: "canary-header", "user-agent": "canary-agent" },
    })
    expect(send.status).toBe(200)
    expect(send.headers.get("cache-control")).toBe("no-store")
    expect(send.headers.get("x-request-id")).toBeTruthy()
    expect(fx.upstream.lastMethod).toBe("sendMessage")
    expect(fx.upstream.lastId).toBe("103")
    expect(fx.upstream.mismatch).toBe(false)
    expect(fx.upstream.leakedHeader).toBe(false)
    const history = yield* fx.registry.history({ limit: 20, offset: 0 })
    expect(history[0]?.requestId).toBe(send.headers.get("x-request-id")!)
    expect(history[0]?.outcome).toBe("accepted")
    const telemetry = telemetryDump(fx) + JSON.stringify(history)
    expect(telemetry.includes("gateway.request")).toBe(true)
    expect(telemetry.includes("Gateway request completed")).toBe(true)
    for (const canary of [...Object.values(fixtureTokens), credentials.virtual, credentials.relay,
      "canary-text", "canary-header", "canary-agent", "Bearer ex_"]) {
      expect(telemetry.includes(canary)).toBe(false)
    }
  }))))

test("the HTTP contract denies ambiguous credentials and invalid payloads locally", () =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const fx = yield* fixture
    const { relay, virtual } = yield* provision(fx)
    const plain = "/bot" + fixtureTokens.plain
    const keyed = "/bot" + fixtureTokens.keyed
    const withKey = "/r/" + relay + keyed
    const headers = { authorization: "Bearer " + relay }
    const json = { "content-type": "application/json" }
    const denied: Array<[number, string, RequestInit?]> = [
      [404, "/other"],
      [404, plain + "/get%"],
      [404, plain + "/getMe/extra"],
      [404, plain + "/getMe%2Fignored"],
      [405, plain + "/getMe", { method: "DELETE" }],
      [401, "/bot555:controller/getMe"],
      [401, "/bot" + fixtureTokens.managed + "/getMe"],
      [401, keyed + "/getMe"],
      [401, "/r/other" + keyed + "/getMe"],
      [401, plain + "/getMe", { headers }],
      [401, "/bot" + virtual + "/getMe", { headers }],
      [400, withKey + "/getMe", { headers }],
      [400, keyed + "/getMe", { headers: { authorization: "Bearer one, Bearer two" } }],
      [403, plain + "/setWebhook"],
      [403, plain + "/editMessageText?chat_id=-10012345&message_id=7&text=edit"],
      [403, plain + "/sendMessage?chat_id=@another&text=hello"],
      [400, plain + "/sendMessage?chat_id=-10012345", {
        method: "POST", headers: json, body: '{"chat_id":-10012345,"text":"duplicate"}',
      }],
      [400, plain + "/sendMessage", {
        method: "POST", headers: json, body: '{"chat_id":-10012345,"text":"a","text":"b"}',
      }],
      [400, plain + "/sendMessage?chat_id=1&allow_paid_broadcast=true&text=unsafe"],
      [413, plain + "/sendMessage", { method: "POST", headers: json, body: "x".repeat(1024 * 1024 + 1) }],
      [415, plain + "/sendMessage", { method: "POST", body: "unrecognized" }],
      [400, "/exchange/bots", {
        method: "POST", headers: { ...headers, ...json }, body: '{"token":"999:bad/segment"}',
      }],
      [401, "/exchange/credentials", { method: "POST" }],
      [400, "/exchange/credentials?code=bad", { method: "POST" }],
      [401, "/exchange/bots", { method: "POST", headers: { ...headers, ...json }, body: '{"token":"111:valid"}' }],
    ]
    for (const [index, [status, path, init]] of denied.entries()) {
      const response = yield* fx.call(path, init)
      expect(response.status, "denial case " + index).toBe(status)
      expect(response.headers.get("x-request-id")).toBeTruthy()
      expect(yield* Effect.promise(() => response.json())).toMatchObject({ ok: false, error_code: status })
    }
    expect(fx.upstream.calls).toBe(3)
    const telemetry = telemetryDump(fx)
    for (const value of [virtual, relay, "bad/segment", ...Object.values(fixtureTokens)]) {
      expect(telemetry.includes(value)).toBe(false)
    }
  }))))

test("lost replies have an unknown outcome and do not trigger retries", () =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const fx = yield* fixture
    const credentials = yield* provision(fx)
    const path = "/bot" + credentials.virtual + "/sendMessage?chat_id=-10012345&text=drop"
    const response = yield* fx.call(path)
    expect(response.status).toBe(502)
    expect((yield* Effect.promise(() => response.text())).includes("private upstream")).toBe(false)
    const [entry] = yield* fx.registry.history({ offset: 0, limit: 1 })
    expect(entry).toMatchObject({ status: 502, outcome: "unknown", category: "Upstream" })
    expect(fx.upstream.calls).toBe(4)
  }))))

test("rate limits, permission changes and revocation take effect on the next request", () =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const fx = yield* fixture
    const credentials = yield* provision(fx)
    const path = "/bot" + credentials.virtual + "/sendMessage?chat_id=-10012345&text=notify"
    const snapshot = yield* fx.registry.snapshot()
    const credential = snapshot.credentials.find((row) => row.kind === "virtual")!
    const bot = snapshot.bots.find((row) => row.mode === "managed")!
    yield* fx.registry.admin("99", {
      op: "credentialPolicy", target: credential, policy: { ...credential.policy, limit: 1 },
      expiresAt: null, bots: [bot],
    })
    expect((yield* fx.call(path)).status).toBe(200)
    const limited = yield* fx.call(path)
    expect(limited.status).toBe(429)
    const seconds = Number(limited.headers.get("retry-after"))
    expect(seconds).toBeGreaterThan(0)
    expect(yield* Effect.promise(() => limited.json())).toMatchObject({ parameters: { retry_after: seconds } })
    yield* fx.registry.admin("99", { op: "revoke", target: { id: credential.id, revision: credential.revision + 1 } })
    expect((yield* fx.call(path)).status).toBe(401)
    expect(fx.upstream.calls).toBe(4)
  }))))


test("revocation while multipart data is arriving removes the file and prevents dispatch", () =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const fx = yield* fixture
    const { virtual } = yield* provision(fx)
    const credential = (yield* fx.registry.snapshot()).credentials.find((c) => c.kind === "virtual")!
    const started = yield* Deferred.make<void>()
    const encoder = new TextEncoder()
    let stream!: ReadableStreamDefaultController<Uint8Array>
    const body = new ReadableStream<Uint8Array>({
      start(controller) { stream = controller },
      pull() {
        Effect.runSync(Deferred.succeed(started, undefined))
      },
    }, { highWaterMark: 0 })
    stream.enqueue(encoder.encode(
      '--test\r\nContent-Disposition: form-data; name="document"; filename="file.txt"\r\n' +
      'Content-Type: text/plain\r\n\r\npart one',
    ))
    const url = fx.origin + "/bot" + virtual + "/sendDocument"
    const req = new Request(url, {
      method: "POST", headers: { "content-type": "multipart/form-data; boundary=test" }, body,
    })
    const job = yield* handleRequest(req).pipe(Effect.provideContext(fx.context), Effect.forkChild)
    yield* Deferred.await(started).pipe(Effect.timeout("2 seconds"))
    yield* fx.registry.admin("99", { op: "revoke", target: credential })
    stream.enqueue(encoder.encode(
      'part two\r\n--test\r\nContent-Disposition: form-data; name="chat_id"\r\n\r\n-10012345\r\n--test--\r\n',
    ))
    stream.close()
    const response = yield* Fiber.join(job)
    expect(response.status).toBe(401)
    expect(fx.upstream.calls).toBe(3)
    const files = yield* Effect.gen(function* () {
      return yield* (yield* FileSystem.FileSystem).readDirectory(yield* UploadDirectory)
    }).pipe(Effect.provideContext(fx.context))
    expect(files).toEqual([])
  }))))

test("unavailable policy storage fails closed and deadlines mark uncertain delivery", () =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const fx = yield* fixture
    const { virtual } = yield* provision(fx)
    const url = fx.origin + "/bot" + virtual + "/sendMessage?chat_id=-10012345&text=test"
    const broken = () => Effect.fail(new GatewayError({ kind: "Unavailable" }))
    const failed = yield* handleRequest(new Request(url)).pipe(
      Effect.provideService(Registry, { ...fx.registry, authenticate: broken }),
      Effect.provideContext(fx.context),
    )
    expect(failed.status).toBe(503)
    let attempts = 0
    const timeout = yield* handleRequest(new Request(url)).pipe(
      Effect.provideService(Telegram, {
        verify: broken,
        send: () => {
          attempts++
          return Effect.fail(new GatewayError({ kind: "Timeout" }))
        },
      }),
      Effect.provideContext(fx.context),
    )
    expect(attempts).toBe(1)
    expect(timeout.status).toBe(504)
    const history = yield* fx.registry.history({ limit: 3, offset: 0 })
    expect(history).toHaveLength(1)
    expect(history[0]?.outcome).toBe("unknown")
  }))))

test("editing requires explicit permission and the same destination checks as sends", () =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const fx = yield* fixture
    yield* provision(fx)
    const bot = (yield* fx.registry.snapshot()).bots.find((b) => b.telegramId === "101")!
    yield* fx.registry.admin("99", {
      op: "botPolicy", target: bot, policy: { ...bot.policy, methods: [...bot.policy.methods, "editMessageText"] },
    })
    const edit = "/bot" + fixtureTokens.plain + "/editMessageText?text=edited"
    expect((yield* fx.call(edit + "&chat_id=-10012345")).status).toBe(400)
    expect((yield* fx.call(edit + "&chat_id=-123&message_id=12")).status).toBe(403)
    expect((yield* fx.call(edit + "&inline_message_id=unknown")).status).toBe(400)
    expect((yield* fx.call(edit + "&chat_id=-10012345&message_id=12")).status).toBe(403)
    expect(fx.upstream.calls).toBe(3)
    expect((yield* fx.call("/bot" + fixtureTokens.plain + "/sendMessage?chat_id=-10012345&text=first")).status).toBe(200)
    expect((yield* fx.call(edit + "&chat_id=-10012345&message_id=12")).status).toBe(200)
    expect(fx.upstream.lastMethod).toBe("editMessageText")
    expect(fx.upstream.calls).toBe(5)
  }))))

test("SQL failures do not expose diagnostics or turn confirmed sends into failures", () =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const fx = yield* fixture
    const { virtual } = yield* provision(fx)
    const path = "/bot" + virtual + "/sendMessage?chat_id=-10012345&text=sql-canary-text"
    const sql = yield* Effect.service(SqlClient.SqlClient).pipe(Effect.provideContext(fx.context))
    yield* sql`CREATE TRIGGER fail_activity BEFORE INSERT ON activity BEGIN
      SELECT RAISE(ABORT, 'sql-canary-detail'); END`
    expect((yield* fx.call(path)).status).toBe(200)
    expect(fx.upstream.calls).toBe(4)
    yield* sql`ALTER TABLE credentials RENAME TO unavailable_grants`
    expect((yield* fx.call("/health/ready")).status).toBe(503)
    expect((yield* fx.call("/health/live")).status).toBe(200)
    const failed = yield* fx.call(path)
    expect(failed.status).toBe(503)
    expect(fx.upstream.calls).toBe(4)
    const visible = telemetryDump(fx) + (yield* Effect.promise(() => failed.text()))
    expect(visible.includes("Unable to persist gateway activity")).toBe(true)
    expect(visible.includes("sql-canary")).toBe(false)
    expect(visible.includes("no such table")).toBe(false)
  }))))

test("an uncertain media send releases uploaded content without a second attempt", () =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const fx = yield* fixture
    const { virtual } = yield* provision(fx)
    const data = new FormData()
    data.set("chat_id", "-10012345")
    data.set("document", new File(["media-canary-body"], "media-canary-name.txt"))
    const req = new Request(fx.origin + "/bot" + virtual + "/sendDocument", { method: "POST", body: data })
    let attempts = 0
    const reply = yield* handleRequest(req).pipe(
      Effect.provideService(Telegram, {
        verify: () => Effect.die("unexpected enrollment"),
        send: () => {
          attempts++
          return Effect.fail(new GatewayError({ kind: "Timeout" }))
        },
      }),
      Effect.provideContext(fx.context),
    )
    expect(reply.status).toBe(504)
    expect(attempts).toBe(1)
    const files = yield* Effect.gen(function* () {
      return yield* (yield* FileSystem.FileSystem).readDirectory(yield* UploadDirectory)
    }).pipe(Effect.provideContext(fx.context))
    expect(files).toEqual([])
    expect(telemetryDump(fx).includes("media-canary")).toBe(false)
  }))))

test("two credentials sharing a bot cannot edit each other's messages, even when both may edit", () =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const fx = yield* fixture
    const { virtual } = yield* provision(fx)
    const managed = Effect.map(fx.registry.snapshot(), ({ bots }) => bots.find((row) => row.mode === "managed")!)
    const before = yield* managed
    yield* fx.registry.admin(actor, {
      op: "botPolicy", target: target(before), policy: { ...before.policy, methods },
    })
    const bot = yield* managed
    const other = yield* issue("virtual", [bot]).pipe(Effect.provideContext(fx.context))
    for (const grant of (yield* fx.registry.snapshot()).credentials.filter((row) => row.kind === "virtual")) {
      yield* fx.registry.admin(actor, {
        op: "credentialPolicy", target: target(grant), bots: [target(bot)], expiresAt: null,
        policy: { ...grant.policy, methods },
      })
    }
    const send = "/bot" + virtual + "/sendMessage?chat_id=-10012345&text=first"
    const edit = (key: string) => fx.call("/bot" + key + "/editMessageText?chat_id=-10012345&message_id=12&text=second")
    expect((yield* fx.call(send)).status).toBe(200)
    expect((yield* edit(Redacted.value(other.value))).status).toBe(403)
    expect(fx.upstream.calls).toBe(4)
    expect((yield* edit(virtual)).status).toBe(200)
    expect(fx.upstream.calls).toBe(5)
    const sql = yield* Effect.service(SqlClient.SqlClient).pipe(Effect.provideContext(fx.context))
    yield* sql`ALTER TABLE message_owners RENAME TO missing_owners`
    expect((yield* fx.call("/health/ready")).status).toBe(503)
    expect((yield* edit(virtual)).status).toBe(503)
    expect(fx.upstream.calls).toBe(5)
  }))))
