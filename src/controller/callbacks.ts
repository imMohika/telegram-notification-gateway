import { Effect, Option, Schema } from "effect"
import { UserIds, forbidden, type Recipient, type Rules } from "../inbound/access.ts"
import { Channels } from "../inbound/channels.ts"
import { Intake } from "../inbound/intake.ts"
import { Registry, Settings, type BotRecord, type Secret } from "../services/contracts.ts"
import { back, button, confirm, Operator, prompt, target, type Button, type Page, type Render, type Step } from "./ui.ts"

const owner = Effect.gen(function* () {
  const actor = yield* Operator
  const settings = yield* Settings
  if ((yield* (yield* Registry).member(actor))?.role !== "owner") return yield* forbidden()
  const intake = yield* Effect.serviceOption(Intake)
  const channels = yield* Effect.serviceOption(Channels)
  if (Option.isNone(intake) || Option.isNone(channels)) return yield* forbidden()
  return { actor, intake: intake.value, channels: channels.value, origin: settings.publicOrigin }
})

function exchange(code: Secret, origin: string, kind: "intake" | "webhook", next: Step, id: string, action: string) {
  const guide = kind === "intake"
    ? 'Send JSON {"token":"<approved bot token>"}. The gateway uses the token once. Never paste it here.'
    : 'Send JSON {"url":"https://your.example/events"}. Store result.signing_key immediately. The key appears once. Keep the URL and key out of chat.'
  return {
    miniApp: { text: action, url: origin + "/miniapp/" + kind + "/" + id },
    text: [
      "One-time setup code · expires in 5 minutes",
      "Tap " + action + " to complete the reviewed change privately in Telegram. Or use the HTTPS exchange below.",
      "POST " + origin + "/exchange/" + (kind === "intake" ? "intake" : "webhooks"),
      "Use the code as a bearer token over HTTPS. " + guide,
    ].join("\n\n"),
    rows: [[button("Refresh status", next)]],
    code,
  }
}

export const intakeMenu = Effect.fn("controller.intake")(function* (bot: BotRecord, cancel: Step): Render {
  const { actor, intake, origin } = yield* owner
  const state = yield* intake.status(bot.id)
  const self = intakeMenu(bot, cancel)
  const change = (enable: boolean): Step => Effect.gen(function* () {
    const id = crypto.randomUUID()
    const code = yield* intake.configure(actor, target(bot), enable, state.revision, id)
    if (code) return exchange(code, origin, "intake", self, id, enable ? "Connect callbacks" : "Disconnect callbacks")
    return yield* self
  }).pipe(Effect.catchIf((error) => error.kind === "Forbidden", () => Effect.succeed({
    text: "Setup refused. Check for an existing Telegram webhook. The gateway leaves unrelated webhooks in place.",
    rows: [[back(self)]],
  })))
  const rows: Button[][] = []
  if (!state.enabled) rows.push([button(state.pending ? "Retry setup" : "Enable callbacks", confirm(
    "Confirm that you stopped all other pollers for @" + bot.username +
    ". Telegram will send only button clicks to this gateway. Existing consumers of other update types will lose access. " +
    "The gateway refuses to replace an unrelated webhook. Telegram cannot prove click origin to your backend.",
    change(true), self,
  ))])
  if (state.enabled || state.pending) rows.push([button("Disconnect", confirm(
    "Disconnect callbacks for @" + bot.username + "? This removes all callback destinations, outstanding buttons and pending events.",
    change(false), self,
  ))])
  const direct = bot.mode === "relay" && bot.relayAuth === "token_only"
  if (state.enabled && direct) rows.push([button("Delivery", deliveryMenu(bot, null, self))])
  rows.push([button("Refresh", self), back(cancel)])
  return {
    widget: {
      title: "Callbacks · @" + bot.username,
      detail: state.enabled ? "Connected" : state.pending ? "Setup incomplete" : "Disconnected",
      rows,
    },
    text: [
      "Callbacks · @" + bot.username,
      state.enabled ? "Connected" : state.pending ? "Setup incomplete. Retry or disconnect." : "Disconnected",
      direct ? "All callers with this bot token share one destination."
        : "Choose a destination for each credential under Credentials → Callback delivery.",
      "Grant getUpdates for polling. Grant answerCallbackQuery for custom answers. Grant editMessageReplyMarkup for button edits.",
    ].join("\n\n"),
    rows,
  }
})

type Mode = "poll" | "webhook"
type Save = (rules: Rules) => Step
const validUsers = Schema.is(UserIds)
const describe = (rules: Rules) => [
  rules.users ? "Telegram users · " + rules.users.join(", ") : "Any Telegram user",
  rules.singleUse ? "One click per button" : "Repeat clicks allowed",
  "Button lifetime · " + rules.ttl / 60 + " min",
].join("\n")

function draft(mode: Mode, rules: Rules, save: Save, cancel: Step): Step {
  return Effect.sync(() => {
    const again = (changes: Partial<Rules>) => draft(mode, { ...rules, ...changes }, save, cancel)
    const title = mode === "poll" ? "Long polling" : "Signed HTTPS webhook"
    const rows = [
      [button(rules.singleUse ? "Allow repeat clicks" : "Make single-use", again({ singleUse: !rules.singleUse }))],
      [button("15 min", again({ ttl: 900 })), button("1 hour", again({ ttl: 3600 })),
        button("1 day", again({ ttl: 86400 })), button("7 days", again({ ttl: 604800 }))],
      [button("Continue", confirm([
        title, describe(rules), "This replaces the current destination and discards its buttons and backlog.",
        mode === "webhook" ? "The change takes effect when you redeem the setup code. The new signing key replaces any old key." :
          "Only this caller can read its inbox.",
      ].join("\n\n"), save(rules), again({})))],
      [back(cancel)],
    ]
    return {
      text: title + "\n\n" + describe(rules) + "\n\nYour backend must authorize each action and reject duplicate events.",
      widgetButton: "Widget view",
      widget: {
        title, detail: (rules.users ? rules.users.length + " selected users" : "Any Telegram user") +
          " · " + (rules.singleUse ? "Single use" : "Repeat clicks") + "\nExpires in " + rules.ttl / 60 + " min",
        rows,
      },
      rows,
    }
  })
}

function chooseUsers(mode: Mode, previous: Rules, save: Save, cancel: Step): Step {
  const enter = (): Step => prompt("Send 1–100 unique numeric Telegram user IDs separated by commas. Never send credentials.",
    cancel, (input) => {
      const ids = input.split(",").map((id) => id.trim())
      return validUsers(ids) ? draft(mode, { ...previous, users: ids }, save, cancel) : enter()
    })
  const select = Effect.suspend(() => Effect.succeed<Page>({
    text: "Select up to 10 people. Review their Telegram IDs before saving. Use Specific user IDs for longer lists.",
    rows: [],
    picker: {
      kind: "users", cancel: chooseUsers(mode, previous, save, cancel),
      add: (users) => draft(mode, { ...previous, users }, save, cancel),
    },
  }))
  const rows = [
    [button("Pick people", select)],
    [button("Specific user IDs", enter())],
    ...(previous.users ? [[button("Keep current user IDs", draft(mode, previous, save, cancel))]] : []),
    [button("Any Telegram user", draft(mode, { ...previous, users: null }, save, cancel))],
    [back(cancel)],
  ]
  return Effect.succeed({
    text: "Who may press these buttons? Your backend still decides what each click may do.",
    widget: { title: "Who can click?", rows },
    rows,
  })
}

export const deliveryMenu = Effect.fn("controller.callbackDelivery")(function* (
  bot: BotRecord, credentialId: Recipient["credentialId"], cancel: Step,
): Render {
  const { channels, actor, origin, intake } = yield* owner
  if (!(yield* intake.status(bot.id)).enabled) return {
    text: "First enable callbacks for @" + bot.username + " in the bot’s Callbacks menu.",
    rows: [[back(cancel)]],
  }
  const state = yield* channels.status({ botId: bot.id, credentialId })
  const self = deliveryMenu(bot, credentialId, cancel)
  const rules = state.rules ?? { users: null, singleUse: true, ttl: 3600 }
  const save = (mode: Mode | "off"): Save => (value) => Effect.gen(function* () {
    const id = crypto.randomUUID()
    const code = yield* channels.configure(actor, state.target, mode, value, id)
    return code ? exchange(code, origin, "webhook", self, id, "Set up webhook") : yield* self
  })
  const rows: Button[][] = []
  if (state.pollingAllowed) rows.push([button("Long polling", chooseUsers("poll", rules, save("poll"), self))])
  rows.push([button("Signed webhook", chooseUsers("webhook", rules, save("webhook"), self))])
  if (state.dead) rows.push([button("Retry failed events", confirm(
    "Retry all unexpired failed deliveries with their original event IDs? Your backend must handle duplicates.",
    channels.redrive(actor, state.target).pipe(Effect.andThen(self)), self,
  ))])
  rows.push([button("Turn off", confirm(
    "Cancel pending setup codes and discard this destination, its buttons and its backlog?", save("off")(rules), self,
  ))])
  rows.push([button("Refresh", self), back(cancel)])
  return {
    widget: {
      title: "Delivery · @" + bot.username,
      detail: [
        state.mode === "webhook" ? "Signed webhook" : state.mode === "poll" ? "Long polling" : "Off",
        state.rules && (state.rules.singleUse ? "Single use" : "Repeat clicks"),
        state.rules && state.rules.ttl / 60 + " min",
        state.lastStatus !== null && "HTTP " + state.lastStatus,
      ].filter(Boolean).join(" · "),
      metrics: [["Pending", state.pending], ["Failed", state.dead]],
      rows,
    },
    text: [
      "Callback delivery · @" + bot.username,
      state.mode === "webhook" ? "Signed HTTPS webhook" : state.mode === "poll" ? "Long polling" : "Off",
      state.rules && describe(state.rules),
      "Pending · " + state.pending + "   Failed · " + state.dead +
        (state.lastStatus !== null ? "   Last HTTP · " + state.lastStatus : ""),
      state.templatesOnly && "Template-only grants block custom buttons and answers.",
      !state.pollingAllowed && "Polling requires getUpdates on the bot and any bound credential.",
      state.answersAllowed && !state.templatesOnly ? "Custom answers have 2.5 seconds." : "The gateway answers clicks automatically.",
      "The gateway signs webhook deliveries. It can change or fabricate clicks. Telegram provides no independent proof.",
    ].filter(Boolean).join("\n\n"),
    rows,
  }
})

// Show the saved routing separately from a draft's proposed methods. No
// outbound calls or callback configuration changes occur during a review.
export const callbackSummary = Effect.fn("controller.callbackSummary")(function* (
  bot: BotRecord, credentialId?: string,
) {
  const { intake, channels } = yield* owner
  const state = yield* intake.status(bot.id)
  if (!state.enabled) return state.pending ? "Callback intake · Setup incomplete" : "Callback intake · Off"
  if (!credentialId && (bot.mode !== "relay" || bot.relayAuth !== "token_only")) {
    return "Callback intake · On. Review delivery and permitted clickers on each credential."
  }
  const destination = yield* channels.status({ botId: bot.id, credentialId: credentialId ?? null })
  if (!destination.mode || !destination.rules) return "Callback intake · On. Delivery · Off"
  return [
    "Callback intake · On. Delivery · " + (destination.mode === "poll" ? "Long polling" : "Signed webhook"),
    "Allowed clickers · " + (destination.rules.users?.join(", ") ?? "Any Telegram user"),
    "Polling needs getUpdates. Custom answers need answerCallbackQuery. Editing buttons needs editMessageReplyMarkup.",
  ].join("\n")
}, Effect.orElseSucceed(() => "Callback status unavailable. Check callback setup separately."))
