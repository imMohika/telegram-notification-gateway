import { Effect } from "effect"
import { Inbox } from "../inbound/inbox.ts"
import { prepareButtons, restoreButtons } from "../inbound/buttons.ts"
import { GatewayError, Registry, Telegram, type Access, type Activity, type Method, type Payload, type QueuedIdentity } from "../services/contracts.ts"
import { Limits } from "../services/limits.ts"
import { MessageOwnership } from "../services/ownership.ts"
import { applyPolicy } from "../services/policy.ts"

// Synchronous and queued sends cross the same dispatch boundary. An uncertain
// transport outcome is terminal. Losing the edit record must not repeat a send.
export const sendAuthorized = Effect.fn("gateway.send")(function* (
  access: Access, method: Method, payload: Payload, entry: Activity, channel: string | null,
) {
  const telegram = yield* Telegram
  const owners = yield* MessageOwnership
  const inbox = yield* Inbox
  const prepared = yield* prepareButtons(payload)
  const edit = method === "editMessageText" || method === "editMessageReplyMarkup"
  const clear = edit && payload.messageId && payload.chatId
    ? inbox.clear(access, payload.chatId, payload.messageId) : Effect.void
  if (channel) yield* inbox.admit(channel, prepared.buttons.length)
  const limits = yield* Limits
  // Once Telegram accepts, finish recording ownership and retiring old buttons
  // even if the original caller disconnects during the local write.
  const send = Effect.uninterruptibleMask((restore) => Effect.gen(function* () {
    yield* limits.reserve(access, payload)
    entry.outcome = "unknown"
    const response = yield* restore(telegram.send(access.token, method, prepared.payload))
    entry.outcome = (response.telegramOk ?? response.ok) ? "accepted" : "rejected"
    if (entry.outcome === "accepted") {
      if (response.sentMessage && !edit) {
        yield* owners.record(access, response.sentMessage, method).pipe(
          Effect.catch(() => Effect.logError("Unable to persist message ownership")),
        )
      }
      const bind = channel && response.sentMessage
        ? inbox.bind(access, method, payload, response.sentMessage, channel, prepared.buttons)
        : channel ? Effect.fail(new GatewayError({ kind: "Upstream" })) : clear
      // The notification was already accepted. Never invite a duplicate send
      // on a local write failure. Retire prior buttons even on a failed edit bind.
      yield* bind.pipe(Effect.catch(() => Effect.gen(function* () {
        yield* clear.pipe(Effect.ignore)
        yield* Effect.logError("Unable to bind notification buttons")
        response.headers.set("X-Gateway-Callbacks", "inactive")
      })))
    }
    return response
  }))
  const response = yield* edit ? inbox.withEdit(access, payload, entry, send) : send
  return yield* restoreButtons(response, prepared.buttons)
})

export const dispatchQueued = Effect.fn("gateway.dispatchQueued")(function* (
  job: QueuedIdentity & { payload: Payload; entry: Activity; channel: string | null },
) {
  const access = yield* (yield* Registry).authorizeQueued(job, job.payload.chatId)
  const payload = yield* applyPolicy(access.botPolicy, access.credentialPolicy, "sendMessage", job.payload)
  const channel = yield* (yield* Inbox).prepare(access, "sendMessage", payload)
  if (channel !== job.channel) return yield* new GatewayError({ kind: "Forbidden" })
  return yield* sendAuthorized(access, "sendMessage", payload, job.entry, channel)
})
