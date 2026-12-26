import { expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Context, Effect, Redacted } from "effect"
import { SqlClient } from "effect/sql"
import { TestClock } from "effect/testing"
import { handleRequest } from "../src/gateway/http.ts"
import { Registry, Settings } from "../src/services/contracts.ts"
import { processDelivery } from "../src/services/delivery/worker.ts"
import { fixture, fixtureTokens, provision } from "./http.fixture.ts"
import { actor, approve, issue, rejects, request, run, secret, target } from "./registry.fixture.ts"

for (const kind of ["virtual", "relay"] as const) {
  test(kind + " rotation shares identity, persists, notifies once and retires at the exact deadline", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rotation-resume-"))
    const file = join(dir, "gateway.sqlite")
    const botToken = secret("719:rotation_fixture")
    const auth = (value: typeof botToken) =>
      kind === "virtual" ? { token: value, key: null } : { token: botToken, key: value }
    try {
      const versions = await run(Effect.gen(function* () {
        const registry = yield* Registry
        const bot = yield* approve(kind === "virtual" ? "managed" : "relay", botToken)
        const { row, value } = yield* issue(kind, [bot])
        yield* rejects(registry.admin(actor, { op: "rotate", target: target(row), overlapMinutes: 10_081 }), "BadRequest")
        const claim = yield* request({ op: "rotate", target: target(row), overlapMinutes: 1 })
        yield* registry.authenticate(auth(value), "getMe")
        const replacement = yield* registry.claim(claim)
        return { old: value, current: replacement, id: row.id }
      }), file)
      await run(Effect.gen(function* () {
        const registry = yield* Registry
        const sql = yield* SqlClient.SqlClient
        const old = registry.authenticate(auth(versions.old), "getMe")
        const current = registry.authenticate(auth(versions.current), "getMe")
        const both = yield* Effect.all([old, current, current], { concurrency: "unbounded" })
        expect(both.map((access) => access.credentialId)).toEqual(Array(3).fill(versions.id))
        expect(yield* sql`SELECT kind FROM incidents ORDER BY rowid`).toEqual([
          { kind: "credential_rotated" }, { kind: "replacement_used" },
        ])
        yield* TestClock.adjust(59_999)
        yield* old
        const row = (yield* registry.snapshot()).credentials[0]!
        expect([row.previousUsed, row.currentUsed, row.previousUntil]).toEqual([59_999, 0, 60_000])
        yield* TestClock.adjust(1)
        yield* rejects(old)
        yield* current
        yield* registry.prune()
        expect(yield* sql`SELECT 1 FROM credentials WHERE previousFingerprint IS NOT NULL`).toBeEmpty()
        const next = yield* registry.claim(yield* request({ op: "rotate", target: target(row), overlapMinutes: 60 }))
        const updated = (yield* registry.snapshot()).credentials[0]!
        yield* registry.admin(actor, { op: "revoke", target: target(updated) })
        yield* rejects(current)
        yield* rejects(registry.authenticate(auth(next), "getMe"))
      }), file)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
}

test("owner lockdown is scoped, audited and durable, and stale recovery cannot undo a new lock", async () => {
  const dir = mkdtempSync(join(tmpdir(), "lockdown-"))
  const file = join(dir, "gateway.sqlite")
  try {
    const data = await run(Effect.gen(function* () {
      const registry = yield* Registry
      const bot = yield* approve("managed", secret("511:bot"))
      const a = yield* issue("virtual", [bot])
      const b = yield* issue("virtual", [bot])
      const other = yield* issue("virtual", [yield* approve("managed", secret("512:other"))])
      const check = (v: typeof a) => registry.authenticate({ token: v.value, key: null }, "getMe")
      const lock = { revision: 0, active: true }
      yield* rejects(registry.lockdown("4", "gateway", "", lock), "Forbidden")
      yield* registry.lockdown(actor, "credential", a.row.id, lock)
      yield* rejects(check(a), "Forbidden")
      yield* check(b)
      yield* registry.lockdown(actor, "bot", bot.id, lock)
      yield* rejects(check(b), "Forbidden")
      yield* check(other)
      yield* registry.lockdown(actor, "gateway", "", lock)
      yield* rejects(check(other), "Forbidden")
      return { bot, a, b, other }
    }), file)
    await run(Effect.gen(function* () {
      const registry = yield* Registry
      const check = (v: typeof data.a) => registry.authenticate({ token: v.value, key: null }, "getMe")
      const recover = { revision: 1, active: false }
      yield* rejects(check(data.other), "Forbidden")
      yield* registry.lockdown(actor, "gateway", "", recover)
      yield* check(data.other)
      yield* registry.lockdown(actor, "gateway", "", { revision: 2, active: true })
      yield* rejects(registry.lockdown(actor, "gateway", "", recover), "Conflict")
      yield* registry.lockdown(actor, "gateway", "", { revision: 3, active: false })
      yield* rejects(check(data.b), "Forbidden")
      yield* registry.lockdown(actor, "bot", data.bot.id, recover)
      yield* check(data.b)
      yield* rejects(check(data.a), "Forbidden")
      yield* registry.lockdown(actor, "credential", data.a.row.id, recover)
      yield* check(data.a)
      expect((yield* registry.audits(0, 100)).filter((a) => a.action.startsWith("lockdown."))).toHaveLength(8)
    }), file)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("lockdown cancels pending sends permanently and protects token-only relays", () =>
  Effect.runPromise(Effect.gen(function* () {
    const fx = yield* fixture
    const { virtual } = yield* provision(fx)
    const calls = fx.upstream.calls
    const path = "/bot" + virtual + "/sendMessage"
    const send = (prefer: string) => fx.call(path, {
      method: "POST", headers: { "content-type": "application/json", "idempotency-key": "queued-alert", prefer },
      body: JSON.stringify({ chat_id: "-10012345", text: "canary" }),
    })
    expect((yield* send("respond-async")).status).toBe(202)
    yield* fx.registry.lockdown(actor, "gateway", "", { active: true, revision: 0 })
    expect((yield* fx.call("/bot" + fixtureTokens.plain + "/getMe")).status).toBe(403)
    yield* fx.registry.lockdown(actor, "gateway", "", { active: false, revision: 1 })
    expect(yield* processDelivery.pipe(Effect.provideContext(fx.context))).toBe(false)
    const receipt = yield* send("status-only")
    expect((yield* Effect.promise(() => receipt.json() as Promise<{ result: { status: number } }>)).result.status).toBe(403)
    expect(fx.upstream.calls).toBe(calls)
  }).pipe(Effect.scoped)))

test("internal metrics require a separate bearer secret and have bounded labels", () =>
  Effect.runPromise(Effect.gen(function* () {
    const fx = yield* fixture
    expect((yield* fx.call("/metrics")).status).toBe(404)
    const bearer = "metrics_canary_" + "Z".repeat(34)
    const settings = { ...Context.get(fx.context, Settings), metricsToken: Redacted.make(bearer) }
    const scrape = (token: string, method = "GET") => handleRequest(new Request("http://localhost/metrics", {
      method, headers: { authorization: "Bearer " + token },
    })).pipe(Effect.provideService(Settings, settings), Effect.provideContext(fx.context))
    expect((yield* scrape("invalid")).status).toBe(401)
    expect((yield* scrape(bearer, "POST")).status).toBe(405)
    yield* fx.call("/unknown")
    const response = yield* scrape(bearer)
    expect(response.status).toBe(200)
    expect(response.headers.get("content-type")).toContain("text/plain")
    const body = yield* Effect.promise(() => response.text())
    expect(body).toContain('tng_requests_total{outcome="denied"}')
    expect(body).toContain('tng_request_duration_seconds_bucket{le="+Inf"}')
    expect(body).not.toContain("canary")
    expect(body).not.toContain("/unknown")
    expect(fx.logs.join("").includes(bearer)).toBeFalse()
  }).pipe(Effect.scoped)))

test("overlap shares quotas and policies while async receipts and dispatch stay tied to the submitted version", () =>
  Effect.runPromise(Effect.gen(function* () {
    const fx = yield* fixture
    const { virtual } = yield* provision(fx)
    const sql = Context.get(fx.context, SqlClient.SqlClient)
    const { registry } = fx
    const state = yield* registry.snapshot()
    const grant = state.credentials.find((row) => row.kind === "virtual")!
    const bot = state.bots.find((bot) => bot.id === grant.botIds[0])!
    const enqueue = (value: string, key: string, prefer = "respond-async") => fx.call("/bot" + value + "/sendMessage", {
      method: "POST", headers: { "content-type": "application/json", "idempotency-key": key, prefer },
      body: JSON.stringify({ chat_id: "-10012345", text: "scheduled" }),
    })
    expect((yield* enqueue(virtual, "early")).status).toBe(202)
    expect((yield* enqueue(virtual, "late")).status).toBe(202)
    const code = yield* registry.admin(actor, { op: "rotate", target: target(grant), overlapMinutes: 3 })
    const next = Redacted.value(yield* registry.claim(code!))
    expect((yield* enqueue(next, "early", "status-only")).status).toBe(404)
    const tick = processDelivery.pipe(Effect.provideContext(fx.context))
    expect(yield* tick).toBeTrue()
    const current = (yield* registry.snapshot()).credentials.find((row) => row.id === grant.id)!
    yield* registry.admin(actor, {
      op: "credentialPolicy", target: target(current), bots: [target(bot)],
      policy: { ...grant.policy, limit: 1 }, expiresAt: null,
    })
    const calls = fx.upstream.calls
    for (const token of [virtual, next]) expect((yield* fx.call("/bot" + token + "/getMe")).status).toBe(429)
    yield* sql`UPDATE credentials SET previousUntil = 0 WHERE id = ${grant.id}`
    expect(yield* tick).toBeTrue()
    expect(yield* sql`SELECT state, status FROM deliveries ORDER BY rowid`).toEqual([
      { state: "delivered", status: 200 }, { state: "failed", status: 401 },
    ])
    expect(fx.upstream.calls).toBe(calls)
  }).pipe(Effect.scoped)))
