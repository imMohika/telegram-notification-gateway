import { Clock, Effect, Redacted, Schema } from "effect"
import { validToken } from "../security/vault.ts"
import type { Auth, Secret } from "../services/contracts.ts"
import { inlineMarkup } from "../telegram/schema.ts"
import { PilotReceiver } from "./receiver.ts"
import {
  ScenarioClient, type ScenarioError, type ScenarioMethod, failure, validKey, validPort,
} from "./scenarios-client.ts"
import { mediaForm } from "./scenarios-media.ts"

export { ScenarioClient, ScenarioClientLive, ScenarioError } from "./scenarios-client.ts"

const labels = {
  credentials: "Verify the two managed credentials and the keyed relay.",
  relayDenied: "Reject relay access without its key.",
  restricted: "Reject an out-of-scope destination without sending a message.",
  polling: "Check both polling inboxes and reject polling on the webhook credential.",
  document: "Deliver a synthetic document through the managed bot.",
  photo: "Deliver a generated photo through the managed bot.",
  album: "Deliver a two-document album through the managed bot.",
  relay: "Deliver a quiet text notification through the keyed relay.",
  sendPolling: "Send the managed polling button.",
  foreignEdit: "Reject a keyboard edit from the other managed credential.",
  pollClick: "Tap “Check polling” once in the pilot group.",
  foreignAnswer: "Reject a callback answer from the other managed credential.",
  pollAnswer: "Show custom feedback and reject a second answer.",
  pollClear: "Confirm the polling offset and remove the managed button.",
  sendWebhook: "Send the webhook button and prepare the signed receiver.",
  webhookClick: "Tap “Check webhook” once in the pilot group.",
  webhookClear: "Check inbox isolation and remove the webhook button.",
  sendRetry: "Prepare a signed webhook retry after a deliberate HTTP 503.",
  retryClick: "Tap “Check retry” once in the pilot group. Wait for redelivery.",
  retryClear: "Check inbox isolation and remove the retry button.",
  sendRelay: "Send the keyed relay button.",
  relayClick: "Tap “Check relay” once in the pilot group.",
  relayAnswer: "Show custom relay feedback and reject a second answer.",
  relayClear: "Confirm relay isolation and offset, then remove the relay button.",
} as const

export type ScenarioStep = keyof typeof labels
export interface ScenarioEvent {
  readonly step: ScenarioStep
  readonly label: string
  readonly phase: "started" | "passed" | "failed"
  readonly elapsedMs?: number
}

export interface ScenarioInput {
  readonly port: number
  readonly chatId: string
  readonly userId: string
  readonly polling: Secret
  readonly webhook: Secret
  readonly relayToken: Secret
  readonly relayKey: Secret
  readonly progress: (event: ScenarioEvent) => Effect.Effect<void>
}

const positive = Schema.Int.check(Schema.isGreaterThan(0))
const numeric = Schema.String.check(Schema.makeFilter((id) => Number.isSafeInteger(Number(id))))
const validGroup = Schema.is(numeric.check(Schema.isPattern(/^-[1-9]\d*$/)))
const validUser = Schema.is(numeric.check(Schema.isPattern(/^[1-9]\d*$/)))
const success = Schema.is(Schema.Struct({ ok: Schema.Literal(true), result: Schema.Unknown }))
const denied = Schema.is(Schema.Struct({ ok: Schema.Literal(false), error_code: Schema.Int, description: Schema.String }))
const identity = Schema.is(Schema.Struct({ id: positive, is_bot: Schema.Literal(true) }))
const chat = Schema.Struct({ id: Schema.Int, type: Schema.Literals(["group", "supergroup"]) })
const message = Schema.is(Schema.Struct({
  chat, message_id: positive, reply_markup: Schema.optionalKey(inlineMarkup),
}))
const updates = Schema.is(Schema.Array(Schema.Struct({
  update_id: positive,
  callback_query: Schema.Struct({
    id: Schema.NonEmptyString, data: Schema.NonEmptyString,
    from: Schema.Struct({ id: positive, is_bot: Schema.Literal(false) }),
    message: Schema.Struct({ message_id: positive, date: Schema.Literal(0), chat }),
  }),
})))
const pollParams = (offset = 0, timeout = 0) => ({ offset, timeout, limit: 2, allowed_updates: ["callback_query"] })
const clearParams = (chatId: string, messageId: number) =>
  ({ chat_id: chatId, message_id: messageId, reply_markup: { inline_keyboard: [] } })
const botId = (auth: Auth) => Redacted.value(auth.token).split(":")[0]
const receiverFailure = () => failure("Receiver")
const clickDeadline = Effect.timeoutOrElse({
  duration: "2 minutes", orElse: () => Effect.fail(failure("Timeout")),
})
const invalidChat = "-9007199254740991"

function reporter(progress: ScenarioInput["progress"]) {
  return Effect.fnUntraced(function* <A>(step: ScenarioStep, work: Effect.Effect<A, ScenarioError>) {
    const label = labels[step]
    const start = yield* Clock.currentTimeMillis
    const finish = (phase: "passed" | "failed") => Clock.currentTimeMillis.pipe(
      Effect.flatMap((end) => progress({ step, label, phase, elapsedMs: Math.max(0, end - start) })),
    )
    yield* progress({ step, label, phase: "started" })
    return yield* work.pipe(Effect.tapError(() => finish("failed")), Effect.tap(() => finish("passed")))
  })
}

export const runScenarios = Effect.fn("Pilot.scenarios")(function* (
  input: ScenarioInput,
): Effect.fn.Return<void, ScenarioError, PilotReceiver | ScenarioClient> {
  const { chatId, userId, port } = input
  const client = yield* ScenarioClient
  const receiver = yield* PilotReceiver
  const run = reporter(input.progress)
  const a: Auth = { token: input.polling, key: null }
  const b: Auth = { token: input.webhook, key: null }
  const relay: Auth = { token: input.relayToken, key: input.relayKey }

  const call = Effect.fnUntraced(function* (
    auth: Auth, method: ScenarioMethod, body: Record<string, unknown> | FormData, expect?: 401 | 403 | 409,
  ) {
    const { status, body: result } = yield* client.post({ port, auth, method, body })
    if (expect !== undefined) {
      if (status === 200) return yield* failure("Isolation", status)
      if (status !== expect) return yield* failure("Rejected", status)
      if (!denied(result) || result.error_code !== status) return yield* failure("Response", status)
      return
    }
    if (status !== 200) return yield* failure("Rejected", status)
    if (!success(result)) return yield* failure("Response", status)
    return result.result
  })

  const empty = Effect.fnUntraced(function* (owner: Auth, offset = 0) {
    const result = yield* call(owner, "getUpdates", pollParams(offset))
    if (!updates(result)) return yield* failure("Response")
    if (result.length) return yield* failure("Isolation")
  })
  const here = (value: unknown) => message(value) && String(value.chat.id) === chatId ? value : undefined
  const pace = Effect.sleep(1100)
  const media = Effect.fnUntraced(function* (method: "sendDocument" | "sendPhoto" | "sendMediaGroup") {
    const result = yield* call(a, method, mediaForm(chatId, method))
    if (method === "sendMediaGroup") {
      if (!Array.isArray(result) || result.length !== 2) return yield* failure("Response")
      const left = here(result[0])
      const right = here(result[1])
      if (!left || !right || left.message_id === right.message_id) return yield* failure("Mismatch")
    } else if (!here(result)) return yield* failure("Mismatch")
    yield* pace
  })

  yield* run("credentials", Effect.gen(function* () {
    if (!validPort(port) || !validGroup(chatId) || chatId === invalidChat || !validUser(userId) ||
      ![a, b, relay].every(({ token }) => validToken(Redacted.value(token))) ||
      !validKey(Redacted.value(input.relayKey)) || botId(a) !== botId(b) || botId(relay) === botId(a) ||
      Redacted.value(a.token) === Redacted.value(b.token)) return yield* failure("InvalidInput")
    for (const owner of [a, b, relay]) {
      const result = yield* call(owner, "getMe", {})
      if (!identity(result) || String(result.id) !== botId(owner)) return yield* failure("Mismatch")
    }
  }))
  yield* run("relayDenied", call({ ...relay, key: null }, "getMe", {}, 401))
  // A never-owned edit, with an ID outside Telegram's chat range, cannot
  // deliver a notification to a third party even if the allowlist regresses.
  yield* run("restricted", call(a, "editMessageReplyMarkup", clearParams(invalidChat, 1), 403))
  yield* run("polling", Effect.gen(function* () {
    yield* empty(a)
    yield* empty(relay)
    yield* call(b, "getUpdates", pollParams(), 409)
  }))
  yield* run("document", media("sendDocument"))
  yield* run("photo", media("sendPhoto"))
  yield* run("album", media("sendMediaGroup"))
  yield* run("relay", Effect.gen(function* () {
    const result = yield* call(relay, "sendMessage", {
      chat_id: chatId, text: "Pilot notification from the keyed relay.", disable_notification: true,
    })
    if (!here(result)) return yield* failure("Mismatch")
    yield* pace
  }))

  const button = Effect.fnUntraced(function* (owner: Auth, text: string) {
    const action = "pilot_" + crypto.randomUUID()
    const sent = here(yield* call(owner, "sendMessage", {
      chat_id: chatId, text: "Pilot · " + text + ". Wait for the terminal prompt, then tap once.",
      disable_notification: true, reply_markup: { inline_keyboard: [[{ text, callback_data: action }]] },
    }))
    if (!sent || sent.reply_markup?.inline_keyboard[0]?.[0]?.callback_data !== action) {
      return yield* failure("Mismatch")
    }
    return { messageId: sent.message_id, action }
  })

  const clear = Effect.fnUntraced(function* (owner: Auth, messageId: number) {
    const result = here(yield* call(owner, "editMessageReplyMarkup", clearParams(chatId, messageId)))
    if (!result || result.message_id !== messageId || result.reply_markup?.inline_keyboard.length) {
      return yield* failure("Mismatch")
    }
  })

  const polling = Effect.fnUntraced(function* (managed: boolean) {
    const owner = managed ? a : relay
    const other = managed ? relay : a
    const { messageId, action } = yield* run(managed ? "sendPolling" : "sendRelay",
      button(owner, managed ? "Check polling" : "Check relay"))
    if (managed) yield* run("foreignEdit", call(b, "editMessageReplyMarkup", clearParams(chatId, messageId), 403))

    const update = yield* run(managed ? "pollClick" : "relayClick", Effect.gen(function* () {
      while (true) {
        const result = yield* call(owner, "getUpdates", pollParams(0, 15))
        if (!updates(result)) return yield* failure("Response")
        const first = result[0]
        if (!first) {
          yield* Effect.sleep(50)
          continue
        }
        const q = first.callback_query
        if (result.length !== 1 || q.data !== action || String(q.from.id) !== userId ||
          String(q.message.chat.id) !== chatId || q.message.message_id !== messageId) return yield* failure("Mismatch")
        return first
      }
    }).pipe(clickDeadline))

    const answer = { callback_query_id: update.callback_query.id, text: "Pilot click received.", show_alert: false }
    if (managed) yield* run("foreignAnswer", call(b, "answerCallbackQuery", answer, 403))
    yield* run(managed ? "pollAnswer" : "relayAnswer", Effect.gen(function* () {
      if ((yield* call(owner, "answerCallbackQuery", answer)) !== true) return yield* failure("Mismatch")
      yield* call(owner, "answerCallbackQuery", answer, 403)
    }))
    yield* run(managed ? "pollClear" : "relayClear", Effect.gen(function* () {
      yield* empty(owner, update.update_id + 1)
      yield* empty(owner)
      yield* empty(other)
      yield* clear(owner, messageId)
    }))
  })

  const webhook = Effect.fnUntraced(function* (failFirst: boolean) {
    const messageId = yield* run(failFirst ? "sendRetry" : "sendWebhook", Effect.gen(function* () {
      const expected = yield* button(b, failFirst ? "Check retry" : "Check webhook")
      yield* receiver.arm({ userId, chatId, ...expected, failFirst }).pipe(Effect.mapError(receiverFailure))
      return expected.messageId
    }))
    yield* run(failFirst ? "retryClick" : "webhookClick", Effect.gen(function* () {
      while (true) {
        const receipt = yield* receiver.received().pipe(Effect.mapError(receiverFailure))
        if (receipt) {
          if (receipt.retried !== failFirst) return yield* failure("Mismatch")
          return
        }
        yield* Effect.sleep(50)
      }
    }).pipe(clickDeadline))
    yield* run(failFirst ? "retryClear" : "webhookClear", Effect.gen(function* () {
      yield* empty(a)
      yield* empty(relay)
      yield* clear(b, messageId)
    }))
  })

  yield* polling(true)
  yield* pace
  yield* webhook(false)
  yield* pace
  yield* webhook(true)
  yield* pace
  yield* polling(false)
})
