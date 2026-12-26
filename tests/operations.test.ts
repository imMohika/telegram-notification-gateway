import { incident } from "../src/services/incidents.ts"
import { expect, test } from "bun:test"
import { SqliteClient } from "@effect/sql-sqlite-bun"
import { Clock, Effect, Layer, Redacted } from "effect"
import { SqlClient } from "effect/sql"
import { TestClock } from "effect/testing"
import { MigrationLive } from "../src/database/migrations.ts"
import { VaultLive } from "../src/security/vault.ts"
import { Registry, Settings, Telegram, type Activity } from "../src/services/contracts.ts"
import { sendNotices } from "../src/services/notices.ts"
import { MessageOwnership, MessageOwnershipLive } from "../src/services/ownership.ts"
import { RegistryLive } from "../src/services/registry.ts"
import { Reports, ReportsLive } from "../src/services/reports.ts"
import { actor, approve, issue, rejects, secret, syntheticSettings } from "./registry.fixture.ts"

const day = 86_400_000
const hour = day / 24
const ops = (messages: string[] = []) => {
  const db = MigrationLive.pipe(Layer.provideMerge(SqliteClient.layer({ filename: ":memory:" })))
  const telegram = Layer.succeed(Telegram, Telegram.of({
    verify: (token) => Effect.succeed({ id: Redacted.value(token).split(":")[0]!, username: "fixture_bot" }),
    send: (token, method, payload) => Effect.sync(() => {
      expect(Redacted.value(token) === "555:controller").toBeTrue()
      expect(method).toBe("sendMessage")
      expect(payload.chatId).toBe(actor)
      const body = JSON.parse(String(payload.body))
      expect(body.protect_content).not.toBe(true)
      expect(body.entities[0].type).toBe("bold")
      messages.push(body.text)
      return Response.json({ ok: true, result: {} })
    }),
  }))
  const config = Layer.succeed(Settings, {
    ...syntheticSettings(":memory:"), viewers: new Set(["87"]), operators: new Set(["88"]),
  })
  return Layer.mergeAll(RegistryLive, ReportsLive, MessageOwnershipLive).pipe(
    Layer.provideMerge([telegram, VaultLive, db]),
    Layer.provideMerge(config),
  )
}

test("subscriptions require an owner, are private, and emit each completed UTC period only once", () =>
  Effect.runPromise(Effect.gen(function* () {
    const reports = yield* Reports
    const registry = yield* Registry
    const bot = yield* approve("managed", secret("331:synthetic"))
    yield* rejects(reports.toggle("88", 0, "daily"), "Forbidden")
    yield* rejects(reports.settings("87"), "Forbidden")
    yield* rejects(reports.summary("45", "daily"), "Forbidden")
    yield* reports.toggle(actor, 0, "daily")
    yield* rejects(reports.toggle(actor, 0, "alerts"), "Forbidden")
    yield* reports.toggle(actor, 1, "weekly")
    expect(yield* reports.due).toBeEmpty()
    yield* TestClock.adjust(3 * day + hour)
    const outcomes: Activity["outcome"][] = ["queued", "accepted", "replayed", "denied", "unknown", "failed"]
    for (const outcome of outcomes) {
      yield* registry.record({
        requestId: crypto.randomUUID(), at: yield* Clock.currentTimeMillis, durationMs: 1,
        botId: bot.id, credentialId: null, method: "sendMessage", category: null, status: 200, outcome,
      })
    }
    expect((yield* registry.snapshot()).failed).toBe(3)
    yield* TestClock.adjust(day - hour) // Monday at 00:00 UTC.
    const both = yield* Effect.all([reports.due, reports.due], { concurrency: 2 })
    expect(both.flat().map((n) => n.kind).sort()).toEqual(["daily", "weekly"])
    for (const notice of both.flat()) {
      expect(notice.actor).toBe(actor)
      expect(notice.text).toContain("Accepted sends · 1")
      expect(notice.text).toContain("Delivery unknown · 1")
      expect(notice.text).toContain("@fixture_bot · 1")
      expect(notice.text).toContain("Replays · 1")
    }
    expect(yield* reports.summary("87", "daily")).toContain("Denied · 1")
    expect(yield* reports.summary("88", "weekly")).toContain("Queued · 1")
    expect(yield* reports.due).toBeEmpty()
    yield* reports.toggle(actor, 2, "daily")
    yield* TestClock.adjust(day)
    expect(yield* reports.due).toBeEmpty()
  }).pipe(Effect.provide(ops()), Effect.provide(TestClock.layer()))))

test("incident alerts are opt-in and aggregate anonymous refusals without storing them", async () => {
  const messages: string[] = []
  await Effect.runPromise(Effect.gen(function* () {
    const reports = yield* Reports
    const sql = yield* SqlClient.SqlClient
    yield* TestClock.adjust(14 * 60_000)
    for (let i = 0; i < 5; i++) yield* reports.refusal
    expect(yield* reports.due).toBeEmpty()
    yield* reports.toggle(actor, 0, "alerts")
    yield* sendNotices
    yield* TestClock.adjust(60_000) // A quarter-hour boundary must not repeat a rolling-window alert.
    yield* sendNotices
    expect(messages).toHaveLength(1)
    expect(messages[0]).toContain("5 denied requests")
    expect(yield* sql`SELECT * FROM activity`).toBeEmpty()
    yield* TestClock.adjust(16 * 60_000)
    expect(yield* reports.due).toBeEmpty()
    const bot = yield* approve("managed", secret("332:fixture"))
    const key = yield* issue("virtual", [bot], day)
    const reg = yield* Registry
    for (const status of [429, 429, 429, 500, 500, 500, 504]) {
      yield* reg.record({
        at: yield* Clock.currentTimeMillis, botId: bot.id, credentialId: key.row.id,
        requestId: crypto.randomUUID(), status, durationMs: 2, category: null,
        outcome: status === 504 ? "unknown" : "rejected", method: "sendMessage",
      })
    }
    const due = yield* reports.due
    expect(due).toHaveLength(2)
    const text = due.map((item) => item.text).join("\n")
    expect(text).toContain("3 rate limits")
    expect(text).toContain("3 failures")
    expect(text).toContain("1 unknown delivery")
    expect(text).toContain("72 hours · 1")
    expect(text.includes(Redacted.value(key.value))).toBeFalse()
    expect(yield* reports.due).toBeEmpty()
    yield* TestClock.adjust(day)
    expect(yield* reports.due).toBeEmpty()
  }).pipe(Effect.provide(ops(messages)), Effect.provide(TestClock.layer())))
})

test("ownership binds the bot, chat, message, topic and credential and expires at 30 days", () =>
  Effect.runPromise(Effect.gen(function* () {
    const bot = yield* approve("managed", secret("333:fixture"))
    const first = yield* issue("virtual", [bot])
    const other = yield* issue("virtual", [bot])
    const owner = { botId: bot.id, credentialId: first.row.id, tokenRevision: 1 }
    const second = { ...owner, credentialId: other.row.id }
    const sent = { chat: { id: -999 }, message_id: 14, message_thread_id: 11 }
    const ownership = yield* MessageOwnership
    yield* ownership.record(owner, sent)
    yield* ownership.record(second, sent)
    expect(yield* ownership.check(owner, "-999", 14)).toBe(11)
    yield* rejects(ownership.check(second, "-999", 14), "Forbidden")
    yield* rejects(ownership.check({ ...owner, credentialId: null }, "-999", 14), "Forbidden")
    yield* rejects(ownership.check({ ...owner, botId: "other" }, "-999", 14), "Forbidden")
    yield* rejects(ownership.check(owner, "@alias", 14), "Forbidden")
    yield* rejects(ownership.check(owner, "-998", 14), "Forbidden")
    yield* rejects(ownership.check(owner, "-999", 15), "Forbidden")
    yield* TestClock.adjust(30 * day)
    yield* rejects(ownership.check(owner, "-999", 14), "Forbidden")
    yield* (yield* Registry).prune()
    const sql = yield* SqlClient.SqlClient
    expect(yield* sql`SELECT * FROM message_owners`).toBeEmpty()
  }).pipe(Effect.provide(ops()), Effect.provide(TestClock.layer()))))

test("a replacement token cannot edit the previous token-only relay's messages, even after a late response", () =>
  Effect.runPromise(Effect.gen(function* () {
    const before = yield* approve("relay", secret("334:original"))
    const owner = { botId: before.id, credentialId: null, tokenRevision: 1 }
    const ownership = yield* MessageOwnership
    const message = { chat: { id: -123 }, message_id: 22 }
    yield* ownership.record(owner, message)
    expect(yield* ownership.check(owner, "-123", 22)).toBeNull()
    const after = yield* approve("relay", secret("334:replacement"), before)
    expect(before.id).toBe(after.id)
    yield* ownership.record(owner, { ...message, message_id: 23 })
    yield* rejects(ownership.check(owner, "-123", 22), "Forbidden")
    yield* rejects(ownership.check(owner, "-123", 23), "Forbidden")
    yield* ownership.record({ ...owner, tokenRevision: 2 }, { ...message, message_id: 24 })
    expect(yield* ownership.check(owner, "-123", 24)).toBeNull()
  }).pipe(Effect.provide(ops()), Effect.provide(TestClock.layer()))))

test("owner incident preferences filter categories, quiet hours, severity and rolling duplicates", () =>
  Effect.runPromise(Effect.gen(function* () {
    const reports = yield* Reports
    const sql = yield* SqlClient.SqlClient
    yield* reports.toggle(actor, 0, "alerts")
    const filters = { categories: 15, severity: 0, quietStart: 22, quietEnd: 7 } as const
    yield* reports.filter(actor, 1, filters)
    yield* rejects(reports.filter(actor, 1, filters), "Forbidden")
    yield* incident(sql, "webhook_failed", null, null)
    yield* incident(sql, "backup_failed", null, null, "snapshot")
    yield* incident(sql, "backup_failed", null, null, "snapshot")
    const first = yield* reports.due
    expect(first).toHaveLength(1)
    expect(first[0]?.text).toContain("backup failed × 2")
    expect(first[0]?.text).toContain("Reference")
    expect(yield* reports.due).toBeEmpty()
    yield* reports.filter(actor, 2, { ...filters, quietStart: 7, severity: 2 })
    expect(yield* reports.due).toBeEmpty()
    yield* reports.filter(actor, 3, { ...filters, quietStart: 7, categories: 1 })
    expect(yield* reports.due).toBeEmpty()
    yield* reports.filter(actor, 4, { ...filters, quietStart: 7, categories: 2 })
    expect((yield* reports.due)[0]?.text).toContain("webhook failed")
  }).pipe(Effect.provide(ops()), Effect.provide(TestClock.layer()))))
