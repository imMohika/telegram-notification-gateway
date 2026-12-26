import { Effect, Option } from "effect"
import { GatewayError, Settings, type BotRecord } from "../services/contracts.ts"
import { Diagnostics, type Inspection } from "../services/diagnostics.ts"
import { back, button, confirm, Operator, prompt, timestamp, validChats, type Button, type Render, type Step } from "./ui.ts"

const service = Effect.gen(function* () {
  const ops = yield* Effect.serviceOption(Diagnostics)
  if (Option.isNone(ops)) return yield* new GatewayError({ kind: "Unavailable" })
  return ops.value
})
const execute = Effect.fn("controller.check")(function* (intent: Inspection, cancel: Step): Render {
  const id = crypto.randomUUID()
  const result = yield* (yield* service).run(yield* Operator, intent, id)
  if (typeof result === "string") return { text: result, rows: [[back(cancel)]] }
  const action = intent.send ? "Send reviewed test" : "Check relay"
  return {
    code: result,
    miniApp: { text: action, url: (yield* Settings).publicOrigin + "/miniapp/diagnostics/" + id },
    text: [
      intent.send ? "One-time relay test delivery · 5 minutes" : "One-time relay check · 5 minutes",
      "Tap " + action + " to submit the approved token privately or use the CLI diagnostics exchange. Never paste the token here.",
      "Refresh to see the result. A used or expired code requires a new review.",
    ].join("\n\n"),
    rows: [[button("Refresh", cancel)]],
  }
})

export const diagnostics = Effect.fn("controller.diagnostics")(function* (
  bot: BotRecord, credentialId: string | null, cancel: Step, chatId: string | null = null,
): Render {
  const info = yield* (yield* service).inspect(yield* Operator, bot.id, credentialId, chatId)
  const self = diagnostics(bot, credentialId, cancel, chatId)
  const name = "@" + bot.username + " · " + info.label
  const choose = (): Step => prompt("Send a numeric destination ID allowed by this policy.", self,
    (id) => validChats([id]) ? diagnostics(bot, credentialId, cancel, id) : choose())
  const rows: Button[][] = info.locked ? [] : [
    [button("Check Telegram", execute(info.intent, self)), button("Choose destination", choose())],
  ]
  if (chatId && info.canSend) {
    const test = { ...info.intent, send: true }
    rows.push([button("Test delivery", confirm([
      "Send one real test notification?", name, "Destination · " + chatId,
      "This consumes quota and may notify the chat.",
      test.channel ? "Includes a test button. A click reaches the live " + info.mode + " consumer. Ask the consumer to acknowledge it."
        : "No callback delivery is configured. This sends text only.",
    ].join("\n\n"), execute(test, self), self))])
  }
  rows.push([button("Refresh", self), back(cancel)])
  return {
    text: [
      "Diagnostics · " + name,
      chatId ? "Destination · " + chatId : "Choose a destination to check posting rights.",
      "Last confirmed send · " + (info.last === null ? "None recorded" : timestamp(info.last)),
      "Failures or unknown outcomes in 24h · " + info.failed,
      info.reference && "Latest failure · " + info.reference,
      `Callbacks · ${info.mode} · ${info.pending} pending · ${info.dead} failed`,
      info.blocked,
      info.checkedAt !== null && "Previous check · " + timestamp(info.checkedAt),
      info.result ?? (!info.locked && "No recent check. Check Telegram to verify authentication and webhook state."),
    ].filter(Boolean).join("\n\n"),
    rows,
  }
})
