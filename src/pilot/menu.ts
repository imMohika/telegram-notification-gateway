import { Console, Deferred, Effect, Redacted, Schema } from "effect"
import type { Bot } from "grammy"
import { grammySignal, makeController, pollController } from "../controller/index.ts"
import { fail, type PairedStart } from "./pairing.ts"

const keyboard = Schema.decodeUnknownOption(Schema.Struct({
  chat: Schema.Struct({ id: Schema.Int, type: Schema.Literal("private") }),
  reply_markup: Schema.Struct({ inline_keyboard: Schema.Array(Schema.Array(Schema.Struct({
    text: Schema.String, callback_data: Schema.NonEmptyString,
  }))) }),
}))

// Hand grammY the verified private update exactly once. The real controller
// middleware creates the session and owns every button for the rest of the run.
export const showHome = Effect.fn("pilot.controller.home")(function* (bot: Bot, owner: PairedStart) {
  const navigated = yield* Deferred.make<void>()
  let shown = false
  let openedSettings = false
  bot.api.config.use(async (prev, method, payload, signalAbort) => {
    const response = await prev(method, payload, signalAbort)
    if (response.ok && (method === "sendMessage" || method === "editMessageText")) {
      const message = keyboard(response.result)
      if (message._tag === "Some" && String(message.value.chat.id) === owner.userId) {
        const labels = message.value.reply_markup.inline_keyboard.flat().map((entry) => entry.text)
        const home = ["Managed bots", "Relay allowlist", "Credentials", "Settings"].every((s) => labels.includes(s))
        if (method === "sendMessage" && home) shown = true
        if (method === "editMessageText" && shown) {
          if (labels.length === 1 && labels[0]?.includes("Back") && "text" in payload &&
            typeof payload.text === "string" && payload.text.startsWith("Gateway settings")) openedSettings = true
          if (openedSettings && home) Deferred.doneUnsafe(navigated, Effect.void)
        }
      }
    }
    return response
  })
  const update = Redacted.value(owner.start)
  if (String(update.message.from.id) !== owner.userId || update.message.chat.id !== update.message.from.id) {
    return yield* fail("Menu")
  }
  yield* Effect.tryPromise({
    try: async (signal) => {
      await bot.init(grammySignal(signal))
      await bot.handleUpdate({ update_id: update.update_id, message: {
        ...update.message, entities: [...update.message.entities],
      } })
    },
    catch: () => fail("Menu"),
  }).pipe(Effect.timeoutOrElse({ duration: "45 seconds", orElse: () => Effect.fail(fail("Menu")) }))
  if (!shown) return yield* fail("Menu")
  return Deferred.await(navigated)
})

export const startController = Effect.fn("pilot.controller.start")(function* (owner: PairedStart) {
  const bot = yield* makeController
  const roundTrip = yield* showHome(bot, owner)
  yield* pollController(bot).pipe(Effect.forkScoped)
  yield* Console.log("Telegram confirmed the controller’s private management keyboard.")
  return roundTrip
})
