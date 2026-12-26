import { Clock, Effect, Layer, Schedule, Schema } from "effect"
import { dispatchQueued } from "../../gateway/queued.ts"
import { preparePayload } from "../../telegram/payload.ts"
import { Registry, Vault, failures, type Activity, type GatewayError } from "../contracts.ts"
import { decodeJob, floodDelay, unavailable } from "./codec.ts"
import { Delivery, type DeliveryRow, type Completion } from "./service.ts"

const Fields = Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown))

// Only explicit rate refusals prove that retrying is safe. An interruption,
// deadline or malformed Telegram reply must never cause a second send.
const deliver = Effect.fnUntraced(function* (job: DeliveryRow, entry: Activity): Effect.fn.Return<
  Completion, GatewayError, Vault | Effect.Services<ReturnType<typeof dispatchQueued>>
> {
  const { botId, credentialId, ciphertext } = job
  if (!credentialId || !ciphertext) return yield* unavailable()
  const { body, fingerprint, channel, clientIp } = yield* decodeJob(yield* Vault, job, ciphertext)
  const fields = yield* Schema.decodeUnknownEffect(Fields)(body).pipe(Effect.mapError(unavailable))
  const payload = yield* preparePayload("sendMessage", fields)
  const response = yield* dispatchQueued({
    botId, credentialId, fingerprint, payload, entry, channel: channel ?? null, ...(clientIp && { clientIp }),
  })
  const status = response.status
  if (entry.outcome === "accepted") return {
    state: "delivered", status, inactive: response.headers.get("x-gateway-callbacks") === "inactive",
  }
  const retrySeconds = yield* floodDelay(response, job.attempts)
  return retrySeconds ? { state: "rejected", status, retrySeconds } : { state: "rejected", status }
})

const failure = (entry: Activity, error: GatewayError): Completion => {
  entry.category = error.kind
  if (entry.outcome === "unknown") return { state: "unknown", status: failures[error.kind] }
  if (error.kind === "Unavailable") entry.outcome = "failed"
  if (error.kind === "RateLimited") return { state: "failed", status: 429, retrySeconds: error.retryAfter ?? 1 }
  return { state: "failed", status: failures[error.kind] }
}

// A single atomic claim precedes all network I/O. We never hold a transaction
// across an authorization check or Telegram request.
export const processDelivery = Effect.uninterruptibleMask((restore) => Effect.gen(function* () {
  const delivery = yield* Delivery
  const job = yield* delivery.take()
  if (!job) return false
  const entry: Activity = {
    at: yield* Clock.currentTimeMillis,
    requestId: crypto.randomUUID(), botId: job.botId, credentialId: job.credentialId,
    method: "sendMessage", outcome: "denied", status: 499, durationMs: 0, category: null,
  }
  const registry = yield* Registry
  const settle = Effect.fnUntraced(function* (completion: Completion) {
    entry.durationMs = Math.max(0, (yield* Clock.currentTimeMillis) - entry.at)
    entry.status = completion.status
    yield* delivery.finish(job, completion)
    yield* registry.record(entry).pipe(Effect.catch(() => Effect.logError("Could not record queued delivery")))
    yield* Effect.logInfo("Queued delivery attempt completed").pipe(Effect.annotateLogs({
      outcome: entry.outcome, status: entry.status, durationMs: entry.durationMs,
    }))
  })
  return yield* restore(deliver(job, entry)).pipe(
    Effect.catchDefect(() => Effect.fail(unavailable())),
    Effect.catch((error) => Effect.succeed(failure(entry, error))),
    Effect.onInterrupt(() => settle({
      state: entry.outcome === "denied" ? "failed" : "unknown", status: 499,
    }).pipe(Effect.catch(() => Effect.logError("Could not close an interrupted delivery")))),
    Effect.flatMap(settle),
    Effect.as(true),
    Effect.annotateLogs({ requestId: entry.requestId, deliveryId: job.id }),
    Effect.withSpan("delivery.attempt", { attributes: { requestId: entry.requestId } }),
  )
}))

export const DeliveryWorkerLive = Layer.effectDiscard(Effect.gen(function* () {
  const delivery = yield* Delivery
  yield* delivery.prune.pipe(
    Effect.catch(() => Effect.logError("Delivery cleanup failed")),
    Effect.schedule(Schedule.spaced("1 minute")),
    Effect.forkScoped,
  )
  yield* processDelivery.pipe(
    Effect.catchDefect(() => Effect.fail(unavailable())),
    Effect.catch(() => Effect.logError("Delivery worker could not process a job")),
    Effect.schedule(Schedule.spaced("250 millis")),
    Effect.forkScoped,
  )
}))
