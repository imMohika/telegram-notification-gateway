import { Clock, Context, Effect, Exit, Layer, Schema } from "effect"
import { SqlClient } from "effect/sql"
import { GatewayError, Vault, type Activity, type Result } from "../contracts.ts"
import { protect } from "../registry/schema.ts"
import { checkLockdown } from "../registry/reliability.ts"
import { decodeResult, encodeResult, floodDelay, prepare, type DeliveryId, type Submission } from "./codec.ts"

const hour = 3_600_000
const ttl = 24 * hour
const capacity = 128 * 1024 * 1024
// TelegramLive bounds the wire response at 4 MiB. Allow for the cached
// envelope's base64 and then the authenticated ciphertext's base64 encoding.
const syncReservation = 8 * 1024 * 1024
const busy = () => new GatewayError({ kind: "RateLimited", retryAfter: 60 })
const conflict = () => new GatewayError({ kind: "Conflict" })

const Row = Schema.Struct({
  id: Schema.String,
  lookup: Schema.String,
  digest: Schema.String,
  botId: Schema.String,
  credentialId: Schema.NullOr(Schema.String),
  async: Schema.Literals([0, 1]),
  inactive: Schema.Literals([0, 1]),
  state: Schema.Literals(["queued", "sending", "delivered", "rejected", "failed", "unknown"]),
  attempts: Schema.Int,
  nextAt: Schema.Int,
  deadline: Schema.Int,
  status: Schema.NullOr(Schema.Int),
  ciphertext: Schema.NullOr(Schema.String),
})
const rows = Schema.decodeUnknownEffect(Schema.Array(Row))
export type DeliveryRow = typeof Row.Type
export type Completion = {
  state: "delivered" | "rejected" | "failed" | "unknown"
  status: number
  retrySeconds?: number
  inactive?: boolean
}

export class Delivery extends Context.Service<Delivery, {
  submit: <R>(
    input: Submission, send: Effect.Effect<Response, GatewayError, R>, recheck: Effect.Effect<unknown, GatewayError, R>,
  ) => Effect.Effect<Response, GatewayError, R>
  take: () => Result<DeliveryRow | undefined>
  finish: (row: DeliveryRow, completion: Completion) => Result<void>
  prune: Result<void>
}>()("gateway/Delivery") {}

function receipt(row: Pick<DeliveryRow, "id" | "state" | "status" | "attempts" | "inactive" | "nextAt">) {
  const pending = row.state === "queued" || row.state === "sending"
  // 410 is reserved for local cancellation. Telegram errors use "rejected".
  const state = row.state === "failed" && row.status === 410 ? "cancelled" : row.state
  return Response.json({
    ok: true,
    result: {
      delivery_id: row.id, state, attempts: row.attempts, status: row.status,
      ...(row.state === "queued" && { next_at: Math.ceil(row.nextAt / 1_000) }),
    },
  }, { status: pending ? 202 : 200, headers: row.inactive ? { "X-Gateway-Callbacks": "inactive" } : {} })
}

export const DeliveryLive = Layer.effect(Delivery, Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  const vault = yield* Vault
  // Single replica. A process that died after claiming a send cannot know
  // whether Telegram accepted it. Such jobs must never return to the queue.
  yield* sql`UPDATE deliveries SET state = 'unknown', status = NULL, ciphertext = NULL, reserved = 0
    WHERE state = 'sending'`.pipe(protect)

  const prune = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis
    yield* sql`DELETE FROM deliveries WHERE expiresAt <= ${now}`
    yield* sql`UPDATE deliveries SET state = 'failed', status = 408, ciphertext = NULL, reserved = 0
      WHERE state = 'queued' AND deadline <= ${now}`
  }).pipe(protect)
  yield* prune

  const reserve = Effect.fn("Delivery.reserve")(function* (
    row: DeliveryId & { ciphertext: string | null; statusOnly: boolean; cancel: boolean; scheduledAt: number | null },
  ) {
    const now = yield* Clock.currentTimeMillis
    const { lookup, digest, id, botId, credentialId, ciphertext } = row
    yield* checkLockdown(sql, botId, credentialId)
    const [prior] = yield* sql`SELECT * FROM deliveries
      WHERE lookup = ${lookup} AND expiresAt > ${now}`.pipe(Effect.flatMap(rows))
    if (row.statusOnly && !prior?.async) return yield* new GatewayError({ kind: "NotFound" })
    if (prior) {
      if (prior.digest !== digest || prior.botId !== botId || prior.credentialId !== credentialId) return yield* conflict()
      if (row.cancel && !(prior.state === "failed" && prior.status === 410)) {
        const [cancelled] = yield* sql`UPDATE deliveries SET state = 'failed', status = 410, ciphertext = NULL,
          reserved = 0 WHERE id = ${prior.id} AND state = 'queued' AND deadline > ${now} RETURNING *`
          .pipe(Effect.flatMap(rows))
        if (!cancelled) return yield* conflict()
        return cancelled
      }
      return prior
    }
    const due = row.scheduledAt ?? now
    if (due < now || due > now + 30 * ttl) return yield* new GatewayError({ kind: "BadRequest" })
    yield* sql`DELETE FROM deliveries WHERE expiresAt <= ${now}`
    // Never evict an unexpired reservation to admit another send.
    const [used] = yield* sql<{ count: number; size: number }>`
      SELECT COUNT(*) AS count, COALESCE(SUM(reserved), 0) AS size FROM deliveries`
    const reserved = ciphertext?.length ?? syncReservation
    if (!used || used.count >= 20_000 || used.size + reserved > capacity) return yield* busy()
    if (ciphertext) {
      const [pending] = yield* sql<{ total: number; caller: number }>`
        SELECT COUNT(*) AS total, COUNT(*) FILTER (WHERE credentialId = ${credentialId}) AS caller
        FROM deliveries WHERE async = 1 AND state IN ('queued', 'sending')`
      if (!pending || pending.total >= 1_000 || pending.caller >= 100) return yield* busy()
    }
    yield* sql`INSERT INTO deliveries ${sql.insert({
      id, lookup, digest, botId, credentialId, reserved, ciphertext, async: ciphertext ? 1 : 0,
      state: ciphertext ? "queued" : "sending", nextAt: due, deadline: due + hour, expiresAt: due + ttl,
    })}`
    return due
  }, sql.withTransaction, protect)

  const settleSync = Effect.fn("Delivery.settle")(function* (
    row: DeliveryId, outcome: Activity["outcome"], exit: Exit.Exit<Response, GatewayError>,
  ) {
    if (Exit.isFailure(exit)) {
      if (outcome === "denied") yield* sql`DELETE FROM deliveries WHERE id = ${row.id}`
      else yield* sql`UPDATE deliveries SET state = 'unknown', reserved = 0 WHERE id = ${row.id}`
      return
    }
    const response = exit.value
    const ciphertext = yield* encodeResult(vault, row, response)
    const state = outcome === "accepted" ? "delivered" : "rejected"
    const retry = yield* floodDelay(response, 1)
    const now = yield* Clock.currentTimeMillis
    const expiry = retry ? Math.min(ttl, retry * 1_000) : ttl
    yield* sql`UPDATE deliveries SET state = ${state}, status = ${response.status}, ciphertext = ${ciphertext},
      reserved = ${ciphertext.length}, expiresAt = ${now + expiry} WHERE id = ${row.id}`
  }, protect)

  const submit = Effect.fn("Delivery.submit")(function* <R>(
    input: Submission, send: Effect.Effect<Response, GatewayError, R>, recheck: Effect.Effect<unknown, GatewayError, R>,
  ) {
    const row = yield* prepare(vault, input)
    if (!row) return yield* send
    const { entry } = input
    return yield* Effect.uninterruptibleMask((restore) => Effect.gen(function* () {
      const prior = yield* reserve(row)
      if (typeof prior !== "number") {
        yield* restore(recheck)
        if (prior.async) {
          entry.outcome = "replayed"
          return receipt(prior)
        }
        if (!prior.ciphertext) return yield* conflict()
        const cached = yield* decodeResult(vault, prior, prior.ciphertext)
        entry.outcome = "replayed"
        return cached
      }
      if (row.ciphertext) {
        entry.outcome = "queued"
        return receipt({ id: row.id, state: "queued", attempts: 0, status: null, inactive: 0, nextAt: prior })
      }
      // An interrupted client may disconnect after the send but before the
      // response. The committed reservation fences it even if finalization fails.
      return yield* restore(send).pipe(Effect.onExit((exit) =>
        settleSync(row, entry.outcome, exit).pipe(
          Effect.catchCause(() => Effect.logError("Could not finalize idempotent response")),
        )))
    }))
  })

  const take = Effect.fn("Delivery.take")(function* () {
    const now = yield* Clock.currentTimeMillis
    // Poll the partial index read-only. An idle queue must not take a write lock.
    const [due] = yield* sql<{ id: string }>`SELECT id FROM deliveries
      WHERE state = 'queued' AND nextAt <= ${now} AND deadline > ${now} ORDER BY nextAt, rowid LIMIT 1`
    if (!due) return
    const [job] = yield* sql`UPDATE deliveries SET state = 'sending', attempts = attempts + 1
      WHERE id = ${due.id} AND state = 'queued' AND nextAt <= ${now} AND deadline > ${now}
      RETURNING *`.pipe(Effect.flatMap(rows))
    return job
  }, protect)

  const finish = Effect.fn("Delivery.finish")(function* (job: DeliveryRow, completion: Completion) {
    const { state, status, retrySeconds } = completion
    const nextAt = (yield* Clock.currentTimeMillis) + Math.max(1, retrySeconds ?? 1) * 1_000
    if (retrySeconds && status === 429 && job.attempts < 5 && nextAt < job.deadline) {
      // An emergency lockdown can race a confirmed 429. Keep the 403 marker
      // even if the owner lifted the lockdown before Telegram replied.
      yield* sql`UPDATE deliveries SET state = CASE WHEN status = 403 THEN 'failed' ELSE 'queued' END,
          ciphertext = CASE WHEN status = 403 THEN NULL ELSE ciphertext END,
          reserved = CASE WHEN status = 403 THEN 0 ELSE reserved END,
          status = CASE WHEN status = 403 THEN 403 ELSE 429 END, nextAt = ${nextAt}
        WHERE id = ${job.id} AND state = 'sending' AND attempts = ${job.attempts}`
    } else {
      yield* sql`UPDATE deliveries SET state = ${state}, status = ${status}, ciphertext = NULL, reserved = 0,
          inactive = ${completion.inactive ? 1 : 0}
        WHERE id = ${job.id} AND state = 'sending' AND attempts = ${job.attempts}`
    }
  }, protect)

  return Delivery.of({ submit, take, finish, prune })
}))
