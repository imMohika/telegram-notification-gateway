import { expect, test } from "bun:test"
import { Deferred, Effect, Fiber, Layer, Redacted, Result } from "effect"
import { TestClock } from "effect/testing"
import { Limits, LimitsLive } from "../src/services/limits.ts"

const layer = Layer.merge(LimitsLive, TestClock.layer())
const access = {
  botId: "bot", credentialId: "key", token: Redacted.make("fixture"),
  botLimit: 3, credentialLimit: 2,
}
const item = { chatId: "-100", units: 1, body: null }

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
