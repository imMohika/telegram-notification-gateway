import { Effect } from "effect"
import { Registry, Telegram, type Access, type Activity, type Method, type Payload, type QueuedIdentity } from "../services/contracts.ts"
import { Limits } from "../services/limits.ts"
import { MessageOwnership } from "../services/ownership.ts"
import { applyPolicy } from "../services/policy.ts"

// Synchronous and queued sends cross the same dispatch boundary. An uncertain
// transport outcome is terminal. Losing the edit record must not repeat a send.
export const sendAuthorized = Effect.fn("gateway.send")(function* (
  access: Access, method: Method, payload: Payload, entry: Activity,
) {
  const telegram = yield* Telegram
  const owners = yield* MessageOwnership
  yield* (yield* Limits).reserve(access, payload)
  entry.outcome = "unknown"
  const response = yield* telegram.send(access.token, method, payload)
  entry.outcome = (response.telegramOk ?? response.ok) ? "accepted" : "rejected"
  if (response.sentMessage && entry.outcome === "accepted") {
    yield* owners.record(access, response.sentMessage).pipe(
      Effect.catch(() => Effect.logError("Unable to persist message ownership")),
    )
  }
  return response
})

export const dispatchQueued = Effect.fn("gateway.dispatchQueued")(function* (
  job: QueuedIdentity & { payload: Payload; entry: Activity },
) {
  const access = yield* (yield* Registry).authorizeQueued(job, job.payload.chatId)
  const payload = yield* applyPolicy(access.botPolicy, access.credentialPolicy, "sendMessage", job.payload)
  return yield* sendAuthorized(access, "sendMessage", payload, job.entry)
})
