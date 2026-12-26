import { Effect, Option } from "effect"
import { GatewayError, Registry, Settings, type BotRecord } from "../services/contracts.ts"
import { Diagnostics, type Inspection } from "../services/diagnostics.ts"
import { back, button, confirm, effectivePolicy, pageSize, pagination, Operator, prompt, timestamp, validChats, type Button, type Render, type Step } from "./ui.ts"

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

// Re-read the binding before presenting a test. Diagnostics.run rechecks the
// reviewed revisions, callback channel, recipient and permission to send.
export const testDelivery = Effect.fn("controller.testDelivery")(function* (
  botId: string, appId: string | null, cancel: Step, index = 0, selected?: string,
): Render {
  const { bots, credentials } = yield* (yield* Registry).snapshot()
  const bot = bots.find((item) => item.id === botId)
  const app = credentials.find((item) => item.id === appId)
  if (!bot || (appId && !app?.botIds.includes(botId))) return yield* cancel
  const access = app ? effectivePolicy(bot, app.policy) : bot.policy
  const here = testDelivery(botId, appId, cancel, index)
  const name = "@" + bot.username + (app ? " · " + app.label : "")
  const inspect = (yield* service).inspect
  const actor = yield* Operator
  const info = yield* inspect(actor, botId, appId, null)
  const blocked = info.blocked || (!access.methods.includes("sendMessage") ? "Allow text messages in Permissions before testing."
    : access.destinations !== "any" && !access.chats.length ? "No shared recipients. Check the bot and app permissions." : null)
  if (blocked) return { text: name + "\n\n" + blocked, rows: [[back(cancel)]] }
  const id = selected ?? (access.chats.length === 1 ? access.chats[0] : undefined)
  if (id) {
    const checked = yield* inspect(actor, botId, appId, id)
    if (!checked.canSend) return { text: checked.blocked ?? "Cannot send here.", rows: [[back(cancel)]] }
    const test = { ...checked.intent, send: true }
    const result = bot.mode === "relay" ? diagnostics(bot, appId, cancel, id) : cancel
    return yield* confirm([
      "Send one real test notification?", name, "Recipient · " + id,
      "This consumes quota and may notify the chat.",
      test.channel && "The test button forwards clicks to the live " + checked.mode + " app.",
    ].filter(Boolean).join("\n\n"), execute(test, result), access.chats.length === 1 ? cancel : here)
  }
  if (access.destinations === "any") {
    return yield* prompt("Send the numeric ID of one person or chat to test.", cancel, (value) =>
      validChats([value]) ? testDelivery(botId, appId, cancel, 0, value) : here)
  }
  const start = index * pageSize
  return {
    text: "Choose one test recipient\n\n" + name + "\nYou’ll confirm before anything is sent.",
    rows: [
      ...access.chats.slice(start, start + pageSize).map((chat) => [button(chat, testDelivery(botId, appId, cancel, index, chat))]),
      ...pagination(index, start + pageSize < access.chats.length, (page) => testDelivery(botId, appId, cancel, page)),
      [back(cancel)],
    ],
  }
})
