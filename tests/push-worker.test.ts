import { expect, test } from "bun:test"
import { Deferred, Effect, Fiber, Layer, Logger, Redacted } from "effect"
import { TestClock } from "effect/testing"
import { Inbox } from "../src/inbound/inbox.ts"
import { Push, PushWorkerLive, processPush, type PushCompletion, type PushJob } from "../src/inbound/push.ts"
import { GatewayError } from "../src/services/contracts.ts"

const job: PushJob = {
  reauthorize: () => Effect.void,
  id: "evt_canary", url: Redacted.make("webhook"), key: Redacted.make("key"), body: Redacted.make("private"),
  attempts: 1, expiresAt: 86_400_000,
}

function workers(takePush: Inbox["Service"]["takePush"], send: Push["Service"]["send"]) {
  const completions: PushCompletion[] = []
  const layer = Layer.mergeAll(
    Layer.mock(Inbox, {
      takePush, finishPush: (_, result) => Effect.sync(() => { completions.push(result) }),
    }),
    Layer.mock(Push, { send }),
    TestClock.layer(),
    Logger.layer([]),
  )
  return { completions, layer }
}

test("the worker settles each claim once, retries transient failures and stops before expiry or exhaustion", async () => {
  type Case = [Partial<PushJob>, ReturnType<Push["Service"]["send"]>, PushCompletion]
  const failed = (kind: GatewayError["kind"]) => Effect.fail(new GatewayError({ kind }))
  const cases: Case[] = [
    [{}, Effect.succeed({ status: 200 }), { state: "delivered", status: 200, nextAt: null }],
    [{ attempts: 8 }, Effect.succeed({ status: 299 }), { state: "delivered", status: 299, nextAt: null }],
    [{}, Effect.succeed({ status: 303 }), { state: "dead", status: 303, nextAt: null }],
    [{}, Effect.succeed({ status: 400 }), { state: "dead", status: 400, nextAt: null }],
    [{}, Effect.succeed({ status: 408 }), { state: "retry", status: 408, nextAt: 5_000 }],
    [{}, Effect.succeed({ status: 425 }), { state: "retry", status: 425, nextAt: 5_000 }],
    [{}, Effect.succeed({ status: 429, retryAfter: 60 }), { state: "retry", status: 429, nextAt: 60_000 }],
    [{ attempts: 2 }, Effect.succeed({ status: 503, retryAfter: 2 }), { state: "retry", status: 503, nextAt: 10_000 }],
    [{ attempts: 7 }, Effect.succeed({ status: 502 }), { state: "retry", status: 502, nextAt: 300_000 }],
    [{ attempts: 8 }, Effect.succeed({ status: 500 }), { state: "dead", status: 500, nextAt: null }],
    [{ expiresAt: 5_000 }, failed("Timeout"), { state: "dead", status: null, nextAt: null }],
    [{}, failed("Forbidden"), { state: "dead", status: null, nextAt: null }],
    [{}, failed("BadRequest"), { state: "dead", status: null, nextAt: null }],
    [{}, failed("Upstream"), { state: "retry", status: null, nextAt: 5_000 }],
    [{ attempts: 3 }, failed("Unavailable"), { state: "retry", status: null, nextAt: 20_000 }],
    [{}, Effect.die("sensitive upstream fault"), { state: "retry", status: null, nextAt: 5_000 }],
  ]
  let index = 0
  const { layer, completions } = workers(
    () => Effect.succeed(index < cases.length ? { ...job, ...cases[index]![0] } : undefined),
    () => cases[index++]![1],
  )
  await Effect.runPromise(Effect.gen(function* () {
    for (const [, , expected] of cases) {
      expect(yield* processPush).toBe(true)
      expect(completions.at(-1)).toEqual(expected)
    }
    expect(yield* processPush).toBe(false)
  }).pipe(Effect.provide(layer)))
  expect(completions.length).toBe(cases.length)
})

test("an expired job or an exhausted lease never initiates another delivery", async () => {
  let dispatched = false
  const jobs = [{ ...job, expiresAt: 0 }, { ...job, attempts: 9 }]
  const { layer, completions } = workers(() => Effect.succeed(jobs.shift()), () => {
    dispatched = true
    return Effect.succeed({ status: 204 })
  })
  await Effect.runPromise(processPush.pipe(Effect.andThen(processPush), Effect.provide(layer)))
  expect(dispatched).toBe(false)
  expect(completions.map(({ state }) => state)).toEqual(["dead", "dead"])
})

test("interruption releases a claim for at-least-once delivery and preserves its retry budget", async () => {
  await Effect.runPromise(Effect.gen(function* () {
    const started = yield* Deferred.make<void>()
    const { layer, completions } = workers(
      () => Effect.succeed({ ...job, attempts: 2 }),
      () => Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never)),
    )
    const fiber = yield* Effect.forkChild(processPush.pipe(Effect.provide(layer)))
    yield* Deferred.await(started)
    yield* Fiber.interrupt(fiber)
    expect(completions).toEqual([{ state: "retry", status: null, nextAt: 10_000 }])
  }))
})

test("four scoped workers bound concurrency and let a fast receiver pass a stalled receiver", async () => {
  const jobs = ["stall1", "fast", "stall2", "stall3", "stall4", "waiting"].map((id) => ({ ...job, id }))
  const { layer, completions } = workers(
    () => Effect.sync(() => jobs.shift()),
    ({ id }) => id === "fast" ? Effect.succeed({ status: 204 }) : Effect.never,
  )
  await Effect.runPromise(Effect.gen(function* () {
    yield* Effect.scoped(Effect.gen(function* () {
      yield* Layer.build(PushWorkerLive)
      yield* TestClock.adjust("800 millis")
      expect(completions.map(({ state }) => state)).toEqual(["delivered"])
      expect(jobs.map(({ id }) => id)).toEqual(["waiting"])
    }))
    expect(completions.filter(({ state }) => state === "retry").length).toBe(4)
  }).pipe(Effect.provide(layer)))
})

test("the scoped worker survives a claim fault, then stops when its scope closes", async () => {
  let polls = 0
  const { layer, completions } = workers(() => {
    polls++
    return polls === 1 ? Effect.fail(new GatewayError({ kind: "Unavailable" })) : Effect.succeed(job)
  }, () => Effect.succeed({ status: 204 }))
  await Effect.runPromise(Effect.gen(function* () {
    yield* Effect.scoped(Effect.gen(function* () {
      yield* Layer.build(PushWorkerLive)
      yield* TestClock.adjust("750 millis")
    }))
    expect(polls).toBeGreaterThanOrEqual(2)
    expect(completions[0]?.state).toBe("delivered")
    const previous = polls
    yield* TestClock.adjust("1 second")
    expect(polls).toBe(previous)
  }).pipe(Effect.provide(layer)))
})
