import { Effect, Layer, Schedule } from "effect"
import { controllerEntities } from "../controller/format.ts"
import { Settings, Telegram } from "./contracts.ts"
import { Reports } from "./reports.ts"

export const sendNotices = Effect.gen(function* () {
  const reports = yield* Reports
  const telegram = yield* Telegram
  const settings = yield* Settings
  const notices = yield* reports.due
  for (const { actor, kind, text } of notices) {
    const prefs = yield* reports.settings(actor).pipe(Effect.orElseSucceed(() => null))
    if (!prefs) continue
    if (!prefs[kind === "expiry" ? "alerts" : kind]) continue
    const body = JSON.stringify({
      chat_id: actor, text, entities: controllerEntities(text),
      disable_notification: kind === "daily" || kind === "weekly",
      link_preview_options: { is_disabled: true },
    })
    const sent = yield* telegram.send(settings.controllerToken, "sendMessage", {
      body, chatId: actor, units: 1,
    }).pipe(Effect.map((reply) => reply.telegramOk ?? reply.ok), Effect.orElseSucceed(() => false))
    if (!sent) yield* Effect.logWarning("Controller notice was not confirmed").pipe(Effect.annotateLogs({ kind }))
    if (notices.length > 1) yield* Effect.sleep("1 second")
  }
}).pipe(Effect.withSpan("controller.notices"))

export const NoticesLive = Layer.effectDiscard(sendNotices.pipe(
  Effect.catch(() => Effect.logError("Unable to prepare controller notices")),
  Effect.schedule(Schedule.spaced("1 minute")),
  Effect.forkScoped,
))
