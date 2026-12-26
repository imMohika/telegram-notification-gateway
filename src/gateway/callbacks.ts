import { Effect } from "effect"
import { Inbox } from "../inbound/inbox.ts"
import { acknowledgementDelay } from "../inbound/events.ts"
import { Intake } from "../inbound/intake.ts"
import { Telegram, type Access, type Activity, type Auth, type Payload } from "../services/contracts.ts"
import { Limits } from "../services/limits.ts"
import { invalid } from "../services/registry/schema.ts"

export const receive = Effect.fn("gateway.callback")(function* (request: Request) {
  const click = yield* (yield* Intake).receive(request)
  if (!click) return new Response(null)
  const inbox = yield* Inbox
  const event = yield* inbox.accept(click)
  yield* Effect.annotateCurrentSpan({ botId: click.botId, outcome: event ? "accepted" : "ignored" })
  if (event === undefined) return new Response(null)
  if (event?.wait) {
    yield* Effect.sleep(acknowledgementDelay)
    if (!(yield* inbox.fallback(event.id))) return new Response(null)
  }
  // Telegram can execute a Bot API method inside the webhook response. This
  // works for token-only relays without storing any reversible bot token.
  return Response.json({ method: "answerCallbackQuery", callback_query_id: click.queryId })
})

export const consume = Effect.fn("gateway.consume")(function* (
  request: Request, auth: Auth, access: Access, payload: Payload, entry: Activity,
) {
  if (request.headers.has("idempotency-key") || request.headers.has("prefer") ||
    request.headers.has("x-deliver-at")) return yield* invalid()
  yield* (yield* Limits).reserve(access, payload)
  const inbox = yield* Inbox
  if (payload.poll) {
    const updates = yield* inbox.poll(auth, access, payload.poll)
    entry.outcome = "accepted"
    return Response.json({ ok: true, result: updates })
  }
  const answer = yield* inbox.claim(auth, access, payload)
  entry.outcome = "unknown"
  const response = yield* (yield* Telegram).send(access.token, "answerCallbackQuery", answer)
  entry.outcome = (response.telegramOk ?? response.ok) ? "accepted" : "rejected"
  return response
})
