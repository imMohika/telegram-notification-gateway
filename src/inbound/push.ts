import { Clock, Effect, Layer, Schedule } from "effect"
import { GatewayError } from "../services/contracts.ts"
import { Inbox } from "./inbox.ts"
import { Push, type PushJob, type PushResponse } from "./push-transport.ts"

export { Push, PushFromNetwork, PushLive, type PushJob, type PushResponse } from "./push-transport.ts"

export interface PushCompletion {
  state: "delivered" | "retry" | "dead"
  status: number | null
  nextAt: number | null
}

const unavailable = () => new GatewayError({ kind: "Unavailable" })
const maxAttempts = 8

function completion(job: PushJob, at: number, result: PushResponse | GatewayError): PushCompletion {
  const status = "status" in result ? result.status : null
  if (status !== null && status >= 200 && status < 300) {
    return { state: "delivered", status, nextAt: null }
  }
  const retryable = "kind" in result
    ? ["Unavailable", "Timeout", "Upstream", "RateLimited"].includes(result.kind)
    : [408, 425, 429].includes(result.status) || (result.status >= 500 && result.status < 600)
  const backoff = Math.min(300, 5 * 2 ** (job.attempts - 1))
  const nextAt = at + Math.max(backoff, result.retryAfter ?? 0) * 1_000
  if (!retryable || job.attempts >= maxAttempts || nextAt >= job.expiresAt) {
    return { state: "dead", status, nextAt: null }
  }
  return { state: "retry", status, nextAt }
}

// Claims and settlements must survive interruption. A lost acknowledgement can
// cause a duplicate, so every retry uses the same ID and exact payload bytes.
export const processPush = Effect.uninterruptibleMask((restore) => Effect.gen(function* () {
  const inbox = yield* Inbox
  const push = yield* Push
  const job = yield* inbox.takePush()
  if (!job) return false

  const started = yield* Clock.currentTimeMillis
  const requestId = crypto.randomUUID()
  const settle = Effect.fnUntraced(function* (result: PushResponse | GatewayError) {
    const now = yield* Clock.currentTimeMillis
    const outcome = completion(job, now, result)
    yield* inbox.finishPush(job, outcome)
    yield* Effect.logInfo("Callback delivery attempt completed").pipe(Effect.annotateLogs({
      outcome: outcome.state, status: outcome.status, durationMs: Math.max(0, now - started),
    }))
  })
  const attempt = started >= job.expiresAt || job.attempts > maxAttempts
    ? Effect.fail(new GatewayError({ kind: "Forbidden" }))
    : push.send(job)
  return yield* restore(attempt).pipe(
    Effect.catchDefect(() => Effect.fail(unavailable())),
    Effect.catch((error) => Effect.succeed(error)),
    Effect.onInterrupt(() => settle(unavailable()).pipe(
      Effect.catch(() => Effect.logError("Could not close an interrupted callback delivery")),
    )),
    Effect.flatMap(settle),
    Effect.as(true),
    Effect.annotateLogs({ requestId }),
    Effect.withSpan("inbound.push.attempt", { attributes: { requestId } }),
  )
}))

const worker = processPush.pipe(
  Effect.catchDefect(() => Effect.fail(unavailable())),
  Effect.catch(() => Effect.logError("Callback worker could not process a job")),
  Effect.repeat(Schedule.spaced("250 millis")),
)

// Stagger four independent leases so a slow receiver cannot block the queue.
export const PushWorkerLive = Layer.effectDiscard(Effect.forEach(
  [0, 60, 120, 180],
  (delay) => worker.pipe(Effect.delay(delay), Effect.forkScoped),
  { discard: true },
))
