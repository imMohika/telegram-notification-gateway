import { expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { SqliteClient } from "@effect/sql-sqlite-bun"
import { Deferred, Effect, Fiber, Layer, Redacted, Result } from "effect"
import { SqlClient } from "effect/sql"
import { TestClock } from "effect/testing"
import { MigrationLive } from "../src/database/migrations.ts"
import { VaultLive } from "../src/security/vault.ts"
import { Settings } from "../src/services/contracts.ts"
import { Limits, LimitsLive } from "../src/services/limits.ts"
import { syntheticSettings } from "./registry.fixture.ts"

const limitsLayer = (filename: string) => LimitsLive.pipe(
  Layer.provideMerge([
    MigrationLive.pipe(Layer.provideMerge(SqliteClient.layer({ filename, foreignKeys: true }))),
    VaultLive.pipe(Layer.provide(Layer.succeed(Settings, syntheticSettings(filename)))),
  ]),
  Layer.provideMerge(TestClock.layer()),
)
const layer = limitsLayer(":memory:")
const access = {
  botId: "bot", credentialId: "key", token: Redacted.make("fixture"),
  botLimit: 3, credentialLimit: 2,
}
const item = { chatId: "-100", units: 1, body: null }

test("rolling reservations survive restart, hide destinations and fail closed on storage loss", async () => {
  const dir = mkdtempSync(join(tmpdir(), "limit-restart-"))
  try {
    const file = join(dir, "gateway.sqlite")
    await Effect.runPromise(Effect.gen(function* () {
      yield* (yield* Limits).reserve(access, { ...item, units: 2 })
      const sql = yield* SqlClient.SqlClient
      expect(yield* sql`SELECT bucket FROM rate_events WHERE instr(bucket, '-100') > 0`).toBeEmpty()
    }).pipe(Effect.provide(limitsLayer(file))))
    await Effect.runPromise(Effect.gen(function* () {
      const send = (yield* Limits).reserve(access, item)
      expect((yield* Effect.flip(send)).retryAfter).toBe(60)
      yield* TestClock.adjust("1 minute")
      yield* send
      const sql = yield* SqlClient.SqlClient
      yield* sql`DROP TABLE rate_events`
      expect((yield* Effect.flip(send)).kind).toBe("Unavailable")
    }).pipe(Effect.provide(limitsLayer(file))))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("reservation is atomic across concurrent calls and rolls over exactly", () =>
  Effect.runPromise(Effect.gen(function* () {
    const limits = yield* Limits
    const send = limits.reserve(access, item)
    const results = yield* Effect.all(Array.from({ length: 8 }, () => Effect.result(send)), { concurrency: "unbounded" })
    expect(results.filter(Result.isSuccess)).toHaveLength(2)
    const other = limits.reserve({ ...access, credentialId: "other" }, item)
    yield* other
    yield* TestClock.adjust(59_001)
    expect((yield* Effect.flip(other)).retryAfter).toBe(1)
    yield* TestClock.adjust(999)
    yield* send
  }).pipe(Effect.provide(layer))))

test("albums count by item, and getMe and other chats are independent", () =>
  Effect.runPromise(Effect.gen(function* () {
    const limits = yield* Limits
    const bot = { ...access, botLimit: 30, credentialLimit: null, credentialId: null }
    const tooLarge = yield* Effect.flip(limits.reserve(access, { ...item, units: 3 }))
    expect(tooLarge.kind).toBe("Forbidden")
    expect(tooLarge.retryAfter).toBeUndefined()
    const album = limits.reserve(bot, { ...item, units: 10 })
    yield* album
    yield* album
    expect((yield* Effect.flip(limits.reserve(bot, item))).kind).toBe("RateLimited")
    yield* limits.reserve(bot, { ...item, chatId: null, units: 0 })
    yield* limits.reserve(bot, { ...item, chatId: "-200" })
    yield* limits.reserve({ ...bot, botId: "other" }, item)
    yield* Effect.repeat(limits.exchange, { times: 59 })
    expect((yield* Effect.flip(limits.exchange)).retryAfter).toBe(60)
    yield* TestClock.adjust("1 minute")
    yield* limits.exchange
  }).pipe(Effect.provide(layer))))

test("a saturated upload pool rejects immediately and releases permits on interruption", () =>
  Effect.runPromise(Effect.gen(function* () {
    const limits = yield* Limits
    const tasks = []
    for (let i = 0; i < 4; i++) {
      const started = yield* Deferred.make<void>()
      tasks.push(yield* Effect.forkChild(limits.withUploadSlot(
        Effect.andThen(Deferred.succeed(started, undefined), Effect.never),
      )))
      yield* Deferred.await(started)
    }
    expect((yield* Effect.flip(limits.withUploadSlot(Effect.void))).retryAfter).toBe(1)
    yield* Fiber.interrupt(tasks[0]!)
    yield* limits.withUploadSlot(Effect.void)
  }).pipe(Effect.provide(layer))))
