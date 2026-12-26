import { incident } from "../services/incidents.ts"
import { Clock, Context, Effect, Layer, Redacted, Schema } from "effect"
import { SqlClient } from "effect/sql"
import { Registry, Vault, type Access, type Auth, type Payload, type Result } from "../services/contracts.ts"
import { applyPolicy } from "../services/policy.ts"
import { invalid, protect, unauthorized } from "../services/registry/schema.ts"
import type { PollRequest } from "../telegram/schema.ts"
import { busy, conflict, forbidden, grants, permitted, type Grant } from "./access.ts"
import { answerPayload } from "./buttons.ts"
import { Endpoint, endpointContext } from "./channels.ts"
import { decodeUpdate, eventContext, eventRows, routing, type CallbackUpdate, type EventRow } from "./events.ts"
import type { PushCompletion, PushJob } from "./push.ts"

export class Inbox extends Context.Service<Inbox, ReturnType<typeof routing> & {
  poll: (auth: Auth, access: Access, request: PollRequest) => Result<readonly CallbackUpdate[]>
  claim: (auth: Auth, access: Access, payload: Payload) => Result<Payload>
  takePush: () => Result<PushJob | undefined>
  finishPush: (job: PushJob, result: PushCompletion) => Result<void>
  prune: Result<void>
}>()("gateway/Inbox") {}

export const InboxLive = Layer.effect(Inbox, Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  const vault = yield* Vault
  const registry = yield* Registry
  const grantFor = grants(sql, vault.controllerId)
  const polling = new Set<string>()

  const current = Effect.fnUntraced(function* (auth: Auth, access: Access, method: "getUpdates" | "answerCallbackQuery") {
    const next = yield* registry.authenticate(auth, method)
    if (next.botId !== access.botId || next.credentialId !== access.credentialId ||
      next.tokenRevision !== access.tokenRevision) return yield* unauthorized()
    const grant = yield* grantFor(next)
    if (!grant?.id) return yield* forbidden()
    return grant
  })

  const open = Effect.fnUntraced(function* (row: EventRow) {
    const body = yield* vault.decrypt(eventContext("event", row), row.ciphertext)
    return { body, update: yield* decodeUpdate(Redacted.value(body)) }
  })
  function visible(grant: Grant, row: EventRow, update: CallbackUpdate) {
    return row.channel === grant.id && update.update_id === row.sequence && update.callback_query.id === row.id &&
      permitted(grant, row.method, String(update.callback_query.message.chat.id), row.threadId)
  }

  const read = Effect.fnUntraced(function* (
    auth: Auth, access: Access, request: PollRequest, channel: string | null,
  ) {
    // Reauthenticate on wakeup so rotation and suspension cut off open polls.
    const grant = yield* current(auth, access, "getUpdates")
    if (!grant.id || grant.mode !== "poll" || (channel && grant.id !== channel)) return yield* conflict()
    const now = yield* Clock.currentTimeMillis
    if (channel === null && request.offset > 0) {
      yield* sql`UPDATE callback_events SET state = 'delivered' WHERE channel = ${grant.id}
        AND state = 'poll' AND sequence < ${request.offset}`
    }
    const rows = yield* sql`SELECT * FROM callback_events WHERE channel = ${grant.id}
      AND state = 'poll' AND sequence >= ${request.offset} AND expiresAt > ${now}
      ORDER BY sequence LIMIT ${request.limit}`.pipe(Effect.flatMap(eventRows))
    const updates: CallbackUpdate[] = []
    for (const row of rows) {
      const { update } = yield* open(row)
      if (visible(grant, row, update)) updates.push(update)
      else yield* sql`DELETE FROM callback_events WHERE id = ${row.id}`
    }
    return { updates, id: grant.id }
  }, sql.withTransaction, protect)

  const poll = Effect.fn("Inbox.poll")(function* (auth: Auth, access: Access, request: PollRequest) {
    const key = JSON.stringify([access.botId, access.credentialId])
    return yield* Effect.acquireUseRelease(
      Effect.gen(function* () {
        if (polling.has(key)) return yield* conflict()
        if (polling.size >= 128) return yield* busy()
        polling.add(key)
      }),
      () => Effect.gen(function* () {
        const deadline = (yield* Clock.currentTimeMillis) + request.timeout * 1000
        let channel: string | null = null
        while (true) {
          const batch: { updates: CallbackUpdate[]; id: string } = yield* read(auth, access, request, channel)
          channel = batch.id
          const remaining = deadline - (yield* Clock.currentTimeMillis)
          if (batch.updates.length || remaining <= 0) return batch.updates
          yield* Effect.sleep(Math.min(remaining, 250))
        }
      }),
      () => Effect.sync(() => { polling.delete(key) }),
    )
  })

  const claim = Effect.fn("Inbox.claim")(function* (auth: Auth, access: Access, payload: Payload) {
    if (!payload.answer) return yield* invalid()
    const grant = yield* current(auth, access, "answerCallbackQuery")
    const now = yield* Clock.currentTimeMillis
    // Roll back the claim on policy denial. The timer can still clear the spinner.
    const [row] = yield* sql`SELECT * FROM callback_events WHERE id = ${payload.answer.callback_query_id}
      AND channel = ${grant.id} AND query IS NOT NULL AND answerBy > ${now}`.pipe(Effect.flatMap(eventRows))
    if (!row?.query) return yield* forbidden()
    const { update } = yield* open(row)
    if (!visible(grant, row, update)) return yield* forbidden()
    yield* applyPolicy(grant.botPolicy, grant.credentialPolicy, "answerCallbackQuery", {
      ...payload, chatId: String(update.callback_query.message.chat.id),
      ...(row.threadId !== null && { threadId: row.threadId }),
    })
    const raw = yield* vault.decrypt(eventContext("query", row), row.query)
    yield* sql`UPDATE callback_events SET query = NULL WHERE id = ${row.id}`
    return answerPayload({ ...payload.answer, callback_query_id: Redacted.value(raw) })
  }, sql.withTransaction, protect)

  const authorizePush = Effect.fnUntraced(function* (row: EventRow, update: CallbackUpdate) {
    const now = yield* Clock.currentTimeMillis
    const [recipient] = yield* sql<{ botId: string; credentialId: string | null }>`SELECT d.botId,
      NULLIF(d.owner, '') AS credentialId FROM callback_channels d JOIN callback_events e ON d.id = e.channel
      WHERE e.id = ${row.id} AND e.state = 'sending' AND e.attempts = ${row.attempts}
        AND e.expiresAt > ${now} AND e.nextAt > ${now}`
    if (!recipient) return yield* forbidden()
    const grant = yield* grantFor(recipient)
    if (!grant?.endpoint || grant.mode !== "webhook" || !visible(grant, row, update)) return yield* forbidden()
    return grant.endpoint
  }, protect)

  const finishPush = Effect.fn("Inbox.finishPush")(function* (
    job: Pick<PushJob, "id" | "attempts">, result: PushCompletion,
  ) {
    const state = result.state === "retry" ? "ready" : result.state
    const [updated] = yield* sql<{ channel: string }>`UPDATE callback_events SET state = ${state}, status = ${result.status}, nextAt = ${result.nextAt ?? 0}
      WHERE id = ${job.id} AND attempts = ${job.attempts} AND state = 'sending' RETURNING channel`
    if (updated && state !== "delivered") {
      const [row] = yield* sql<{ botId: string; owner: string }>`SELECT botId,owner FROM callback_channels WHERE id = ${updated.channel}`
      if (row) yield* incident(sql, "webhook_failed", row.botId, row.owner || null)
    }
  }, protect)

  const takePush = Effect.fn("Inbox.takePush")(function* () {
    const now = yield* Clock.currentTimeMillis
    // An expired lease after a crash is retried with the original event ID.
    const [due] = yield* sql<{ id: string }>`SELECT id FROM callback_events
      WHERE state IN ('ready','sending') AND nextAt <= ${now} AND expiresAt > ${now} ORDER BY nextAt LIMIT 1`
    if (!due) return
    const [row] = yield* sql`UPDATE callback_events SET state = 'sending', attempts = attempts + 1, nextAt = ${now + 30_000}
      WHERE id = ${due.id} AND state IN ('ready','sending') AND nextAt <= ${now}
      RETURNING *`.pipe(Effect.flatMap(eventRows))
    if (!row) return
    return yield* Effect.gen(function* () {
      const { update, body } = yield* open(row)
      const ciphertext = yield* authorizePush(row, update)
      const secret = yield* vault.decrypt(endpointContext(row.channel), ciphertext)
      const endpoint = yield* Schema.decodeUnknownEffect(Endpoint)(Redacted.value(secret))
      return {
        id: row.id, url: Redacted.make(endpoint.url), key: Redacted.make(endpoint.key),
        body, attempts: row.attempts, expiresAt: row.expiresAt,
        reauthorize: () => authorizePush(row, update).pipe(Effect.asVoid),
      } satisfies PushJob
    }).pipe(Effect.catch(() => finishPush(row, { state: "dead", status: null, nextAt: null }).pipe(
      Effect.andThen(Effect.logWarning("Callback delivery withheld")), Effect.as(undefined),
    )))
  }, protect)

  const prune = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis
    yield* sql`DELETE FROM telegram_intake_codes WHERE expiresAt <= ${now}`
    yield* sql`DELETE FROM callback_codes WHERE expiresAt <= ${now}`
    yield* sql`DELETE FROM callback_buttons WHERE expiresAt <= ${now}`
    yield* sql`DELETE FROM callback_events WHERE expiresAt <= ${now} OR (state = 'delivered' AND answerBy <= ${now})`
    yield* sql`UPDATE callback_events SET query = NULL WHERE query IS NOT NULL AND answerBy <= ${now}`
    yield* sql`DELETE FROM callback_seen WHERE expiresAt <= ${now}`
  }).pipe(protect)

  return Inbox.of({ ...routing(sql, vault), poll, claim, takePush, finishPush, prune })
}))
