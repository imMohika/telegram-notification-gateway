import { Clock, Effect, Option } from "effect"
import {
  GatewayError, Registry, Settings, type AdminCommand, type BotRecord, type CredentialKind, type HistoryQuery, type Mode,
} from "../services/contracts.ts"
import { permits } from "../services/roles.ts"
import { formattingRestriction, inheritedPolicy } from "../services/policy.ts"
import { callbackSummary, intakeMenu, deliveryMenu } from "./callbacks.ts"
import { Reports } from "../services/reports.ts"
import { diagnostics, testDelivery } from "./diagnostics.ts"
import { bindings, edit, sources } from "./editor.ts"
import { examples, requestExample } from "./examples.ts"
import { incidents } from "./incidents.ts"
import { members } from "./members.ts"
import { networks } from "./networks.ts"
import { credentialClaim, exchangeOpen, lockdown, rotateCredential } from "./reliability.ts"
import { notifications, reports, usage } from "./reports.ts"
import { simulateRelay, simulator } from "./simulator.ts"
import {
  back, button, confirm, createBot, describe, effectivePolicy, Operator, pageSize, pagination,
  prompt, status, target, timestamp, validLabel, type Button, type Render, type Step,
} from "./ui.ts"

const currentMember = Effect.gen(function* () {
  const member = yield* (yield* Registry).member(yield* Operator)
  if (!member) return yield* new GatewayError({ kind: "Forbidden" })
  return member
})
const currentRole = currentMember.pipe(Effect.map((member) => member.role))

const howItWorks = Effect.fn("controller.help")(function* (): Render {
  return {
    text: [
      "Your first notification",
      "1. Connect a bot in Telegram. Keep its token out of chat.",
      "2. Pick the people or chats that can receive messages.",
      "3. Choose what the bot can send.",
      "4. Give your app a private key, then send a test.",
      "You can leave after any saved step. Use /start to continue. Unsaved choices expire after five minutes.",
    ].join("\n\n"),
    rows: [[button("Connect a bot", setup(howItWorks()))], [button("Settings", settings()), back(home())]],
  }
})

export const home = Effect.fn("controller.home")(function* (): Render {
  const { role, botIds } = yield* currentMember
  const owner = role === "owner"
  const { bots, credentials, today, failed, failures, denied, unknown } = yield* Registry.use((registry) => registry.snapshot())
  const now = yield* Clock.currentTimeMillis
  const visible = bots.filter((bot) => bot.status !== "retired")
  const active = visible.filter((bot) => bot.status === "active")
  const keys = credentials.filter((item) => status(item, now) === "active").length
  const pending = visible.filter((bot) => bot.status === "pending")
  const fresh = owner && !visible.length && !credentials.length && !failed && !today
  if (fresh) return {
    text: "Send your first notification\n\nConnect a Telegram bot, choose who can receive messages and give your app access. You’ll review each change before it takes effect.",
    rows: [[button("Connect your first bot", setup())], [button("How it works", howItWorks())]],
    widget: {
      title: "Send your first notification", detail: "Connect a bot to get started.",
      rows: [[button("Connect your first bot", setup())], [button("How it works", howItWorks()), button("Settings", settings())]],
    },
  }
  const rows: Button[][] = []
  if (failed) rows.push([button(`Needs attention · ${failed}`, activity({ outcome: "attention" }))])
  if (owner) {
    const unfinished = active.find((bot) => bot.policy.destinations === "allowlist" && !bot.policy.chats.length)
    const unbound = active.find((bot) => (bot.mode === "managed" || bot.relayAuth === "key_required") &&
      !credentials.some((item) => item.botIds.includes(bot.id) && item.status !== "revoked"))
    if (pending.length) rows.push([button(`Review bots · ${pending.length}`, pending.length === 1 ? botDetail(pending[0]!.id) : botList())])
    else if (unfinished) rows.push([button("Choose recipients · @" + unfinished.username, setupPolicy(unfinished.id))])
    else if (unbound) rows.push([button("Connect app · @" + unbound.username, consumerAccess(unbound.id))])
  }
  rows.push([button("My bots", botList()), button("App access", credentialList())],
    [button("Activity", activity()), button("Settings", settings())])
  if (owner) rows.push([button("Add a bot", setup())])
  return {
    text: [
      "Notification gateway · Online",
      `Active bots · ${active.length}\nActive apps · ${keys}`,
      `Today · UTC\nSent today · ${today}`,
      failed && `Failures · ${failures}   Denied · ${denied}   Unknown · ${unknown}`,
      botIds !== null && "Only your assigned bots and their shared access are shown.",
      !owner && "Your role · " + role,
    ].filter(Boolean).join("\n\n"),
    rows,
    widget: {
      title: "Notification gateway",
      detail: `${active.length} active bots · ${keys} active apps\n${pending.length} pending approvals`,
      metrics: [["Sent today · UTC", today], ["Needs attention", failed]],
      rows: [
        ...(owner ? [[button("Add bot", setup())]] : []),
        [button("Managed bots", botList("managed")), button("Relay bots", botList("relay"))],
        [button("App access", credentialList()), button("Activity", activity())],
        ...(botIds === null ? [[button("Usage chart", usage(home())), button("Reports", reports(home()))]] : []),
        [button("Settings", settings()), button("Refresh", home())],
      ],
    },
  }
})

function setup(previous: Step = home()): Step {
  const here = Effect.suspend(() => setup(previous))
  const relay = Effect.suspend(() => Effect.succeed({
    text: "Relay an existing bot\n\nUse this when your app must keep its Telegram token. You’ll also get a separate key for each app. For most apps, choose Connect an existing bot instead.",
    rows: [[button("Register a relay bot", apply({ op: "enroll", mode: "relay" }, botList()))], [back(here)]],
  }))
  return Effect.succeed({
    text: "1 of 4 · Connect a bot\n\nCreate a bot in Telegram or use one you already own. Your app will get its own key. Never paste a bot token in chat.",
    rows: [
      [button("Create a new bot", createBot(here, botDetail))],
      [button("Connect an existing bot", apply({ op: "enroll", mode: "managed" }, botList()))],
      [button("Advanced connection", relay), back(previous)],
    ],
  })
}

const setupPolicy = Effect.fn("controller.setupPolicy")(function* (id: string): Render {
  const { bots } = yield* Registry.use((registry) => registry.snapshot())
  const bot = bots.find((item) => item.id === id && item.status === "active")
  if (!bot || (yield* currentRole) !== "owner") return yield* home()
  const policy = bot.revision !== 1 || bot.policy.chats.length || bot.policy.destinations === "any" ? bot.policy
    : { ...bot.policy, methods: ["getMe", "sendMessage"] as const }
  return yield* edit({
    name: "@" + bot.username, setup: "bot", panel: "recipients", cancel: botDetail(id),
    save: (command) => apply(command, consumerAccess(id)),
  }, { op: "botPolicy", target: target(bot), policy })
})

const consumerAccess = Effect.fn("controller.consumerAccess")(function* (id: string): Render {
  const { bots } = yield* Registry.use((registry) => registry.snapshot())
  const bot = bots.find((item) => item.id === id && item.status === "active")
  if (!bot || (yield* currentRole) !== "owner") return yield* home()
  if (bot.policy.destinations === "allowlist" && !bot.policy.chats.length) return yield* setupPolicy(id)
  const managed = bot.mode === "managed"
  const rows: Button[][] = []
  if (managed || bot.relayAuth === "key_required") {
    rows.push([button("Connect an app", issue(managed ? "virtual" : "relay", bot))])
  }
  if (!managed) rows.push([relayAuth(bot, consumerAccess(id))])
  rows.push([back(botDetail(id)), button("Home", home())])
  return {
    text: [
      `4 of 4 · Connect an app to @${bot.username}`,
      managed ? "Give each app its own key. You can remove one app later without changing the others."
        : bot.relayAuth === "key_required" ? "Your app needs its Telegram token and a relay key." : "Your app can use its Telegram token directly.",
      "Your recipient and permission choices are saved.",
    ].join("\n\n"),
    rows,
  }
})

function relayAuth(bot: BotRecord, cancel: Step) {
  const keyed = bot.relayAuth === "key_required"
  return button(keyed ? "Allow token only" : "Require a key", confirm([
    `Change access for @${bot.username}?`,
    keyed ? "Anyone with this bot token could relay without a key. You will lose per-app tracking and revocation."
      : "Apps without a connected key will lose access.",
    describe(bot.policy),
  ].join("\n\n"), apply({ op: "auth", target: target(bot), auth: keyed ? "token_only" : "key_required" }, botDetail(bot.id)), cancel))
}

const settings = Effect.fn("controller.settings")(function* (): Render {
  yield* Registry.use((registry) => registry.ready())
  const { publicOrigin } = yield* Settings
  const role = yield* currentRole
  const rows: Button[][] = []
  if (role === "owner") rows.push([button("Members", members(settings())), button("Notifications", notifications(settings()))])
  rows.push([button("Examples", Effect.succeed({
    text: examples, example: requestExample, rows: [[back(settings())]],
  })), { ...button("Dashboard", home()), openWidget: true }])
  if (role === "owner") rows.push([button("Activity", activity({}, 0, settings())), button("Emergency stop", lockdown("gateway", "", settings()))])
  rows.push([back(home())])
  return {
    text: [
      "Gateway settings",
      `Your role · ${role}\nAPI root · ${publicOrigin}\nStorage · Ready`,
      "Use /widget for the live dashboard. Use /start to return to the menu.",
    ].join("\n\n"),
    rows,
  }
})

const apply = Effect.fn("controller.admin")(function* (command: AdminCommand, next: Step): Render {
  yield* Effect.annotateCurrentSpan("action", command.op)
  const actor = yield* Operator
  if (!permits(yield* currentRole, command.op)) return yield* new GatewayError({ kind: "Forbidden" })
  const code = yield* Registry.use((registry) => registry.admin(actor, command))
  yield* Effect.logInfo("Controller action completed").pipe(Effect.annotateLogs({ action: command.op }))
  if (code === null) {
    const saved = yield* next
    const message: Partial<Record<AdminCommand["op"], string>> = {
      approve: "Registration approved.", deny: "Submission discarded.", retire: "Bot retired permanently.",
      suspend: "Bot suspended.", activate: "Bot reactivated.", botPolicy: "Bot permissions saved.",
      auth: command.op === "auth" && command.auth === "token_only" ? "Token-only relay enabled." : "Relay key required.",
      credentialPolicy: "Credential permissions saved.", disable: "Credential disabled.",
      enable: "Credential enabled.", revoke: "Credential revoked permanently.",
    }
    return { ...saved, text: [message[command.op], saved.text].filter(Boolean).join("\n\n") }
  }
  if (command.op !== "enroll") return yield* credentialClaim(code, next,
    "The app gets access when the key is claimed. Leaving this screen does not cancel the request.", home(),
    (id) => credentialDetail(id, 0, next))
  const { publicOrigin } = yield* Settings
  const id = yield* (yield* Registry).exchangeId(code)
  const expires = timestamp((yield* Clock.currentTimeMillis) + 300_000)
  const review: Step = Effect.gen(function* () {
    const { bots } = yield* Registry.use((registry) => registry.snapshot())
    const match = bots.find((item) => item.id === id && item.status === "pending")
    if (match) return yield* botDetail(match.id)
    if (!(yield* exchangeOpen(code))) return {
      text: "This link expired or was used. Check My bots for an existing submission before creating a new link.",
      rows: [[button("My bots", botList()), button("New link", apply(command, next))], [button("Home", home())]],
    }
    return {
      text: "No verified bot yet\n\nFinish verification in the secure form, then check again. If the code expired, check My bots before requesting another.",
      rows: [[button("Check again", Effect.suspend((): Step => review))], [back(form), button("My bots", botList())]],
    }
  })
  const cli: Step = Effect.gen(function* () {
    if (!(yield* exchangeOpen(code))) return yield* review
    return {
      code,
      text: [
        "One-time enrollment code",
        `POST ${publicOrigin}/exchange/bots`,
        `Use this bearer code before ${expires}. Share it only with the token holder.`,
        'Send JSON {"token":"<bot token>"} over HTTPS. Never paste the token in chat.',
      ].join("\n\n"),
      rows: [[button("Review bot", review)], [back(form)]],
    }
  })
  const form: Step = Effect.gen(function* () {
    if (!(yield* exchangeOpen(code))) return yield* review
    return {
      sensitive: true,
      miniApp: { text: "Connect securely", url: publicOrigin + "/miniapp/enroll/" + id },
      text: [
        command.replace ? "Replace a bot token" : "1 of 4 · Verify your bot",
        "Open the secure form and paste the token there. Return here and tap Review bot. Never send the token in chat.",
        `Link expires · ${expires}`,
      ].join("\n\n"),
      rows: [
        [button("Review bot", review)],
        [button("Use CLI or share code", cli)],
        [button("New link", confirm("An unused link stays valid until it expires. Create another link?",
          apply(command, next), Effect.suspend(() => form))), button("Home", home())],
      ],
    }
  })
  return yield* form
})

const botList = Effect.fn("controller.botList")(function* (mode?: Mode, index = 0): Render {
  const { bots } = yield* Registry.use((registry) => registry.snapshot())
  const list = bots.filter((bot) => (!mode || bot.mode === mode) && bot.status !== "retired")
    .sort((a, b) => Number(b.status === "pending") - Number(a.status === "pending"))
  const start = index * pageSize
  const self = botList(mode, index)
  const rows = list.slice(start, start + pageSize).map((bot) => [
    button(`@${bot.username} · ${bot.status}`, botDetail(bot.id, self)),
  ])
  rows.push(...pagination(index, start + pageSize < list.length, (n) => botList(mode, n)))
  const owner = (yield* currentRole) === "owner"
  if (owner) rows.push([button("Add a bot", setup(self))])
  rows.push([button("Refresh", self), back(home())])
  const title = mode === "managed" ? "Managed bots" : mode === "relay" ? "Relay bots" : "My bots"
  const detail = list.length ? `${list.length} connected or pending · Page ${index + 1}` : "No bots here yet."
  return {
    text: title + "\n\n" + detail + (owner && list.some((bot) => bot.status === "pending") ? "\nReview a pending bot before it can send." : ""),
    rows, widget: { title, detail, rows },
  }
})

const botDetail = Effect.fn("controller.botDetail")(function* (
  id: string, list: Step = botList(), panel: "overview" | "settings" | "access" = "overview",
): Render {
  const { bots, credentials } = yield* Registry.use((registry) => registry.snapshot())
  const bot = bots.find((entry) => entry.id === id)
  if (!bot || bot.status === "retired") return yield* list
  const { role, botIds } = yield* currentMember
  const owner = role === "owner"
  const ref = target(bot)
  const title = `@${bot.username} · ${bot.mode}\nTelegram ID · ${bot.telegramId}`
  const self = botDetail(id, list)
  const settings = botDetail(id, list, "settings")
  const access = botDetail(id, list, "access")
  const rows: Button[][] = []
  const change = (text: string, question: string, command: AdminCommand, next = self, cancel = self) =>
    button(text, confirm(`${title}\n\n${question}`, apply(command, next), cancel))
  if (bot.status === "pending") {
    const warning = bot.replaces === null
      ? "Approval connects this bot. It cannot send until you choose recipients."
      : bot.mode === "relay" ? "Replacing the token removes existing relay key bindings. Reconnect each app."
      : "Replacing the token preserves existing app keys."
    if (owner) {
      const approve = apply({ op: "approve", target: ref }, bot.replaces ? botDetail(bot.replaces) : setupPolicy(id))
      rows.push([button(bot.replaces ? "Review replacement" : "Approve @" + bot.username,
        bot.replaces ? confirm(title + "\n\n" + warning, approve, self) : approve)])
      rows.push([change("Deny", "Discard this submission?", { op: "deny", target: ref }, list)])
    }
    rows.push([back(list), button("Home", home())])
    return { text: [
      "Review verified bot", title, bot.mode === "managed" ? "The gateway stores the token encrypted." : "Your app keeps the Telegram token.",
      warning, "Submission · " + id,
    ].join("\n\n"), rows }
  }
  const enabled = bot.status === "active"
  const direct = bot.mode === "relay" && bot.relayAuth === "token_only"
  const apps = credentials.filter((entry) => entry.botIds.includes(id) && entry.status !== "revoked")
  const noChats = bot.policy.destinations === "allowlist" && !bot.policy.chats.length
  const permissions = (recipients: boolean) => edit({
    name: "@" + bot.username, cancel: self, save: (cmd) => apply(cmd, self),
    ...(recipients && { panel: "recipients" as const }),
  }, { op: "botPolicy", target: ref, policy: bot.policy })
  const pause = change("Suspend", "Block sends for all apps using this bot?", { op: "suspend", target: ref }, self, owner ? access : self)
  if (panel === "access" && owner) {
    if (bot.mode === "relay") rows.push([relayAuth(bot, access)])
    rows.push([change("Replace token", "Verify a replacement token? You will approve it separately.",
      { op: "enroll", mode: bot.mode, replace: ref }, list, access)])
    rows.push([enabled ? pause : change("Reactivate", "Restore access?\n\n" + describe(bot.policy),
      { op: "activate", target: ref }, self, access), button("Emergency stop", lockdown("bot", bot.id, access))])
    rows.push([change("Retire", "Permanently remove this bot and its access? Disconnect callbacks first.",
      { op: "retire", target: ref }, list, access)], [back(settings)])
    return { text: title + "\n\nAccess controls affect every app connected to this bot.", rows }
  }
  if (panel === "settings" && owner) {
    rows.push([button("Networks", networks("bot", ref, settings))])
    if (enabled) rows.push([button("Callbacks", intakeMenu(bot, settings)), button("Diagnostics", diagnostics(bot, null, settings))])
    rows.push([button("Access controls", access)], [back(self), button("Home", home())])
    return {
      text: [title, describe(bot.policy), enabled && (yield* callbackSummary(bot))].filter(Boolean).join("\n\n"), rows,
      tool: { purpose: "permissions", target: { kind: "bot", ...ref } },
    }
  }
  const appList = credentialList(id, 0, self)
  const now = yield* Clock.currentTimeMillis
  const usable = apps.filter((app) => status(app, now) === "active")
  const canTest = owner && enabled && !noChats && (direct || usable.length > 0)
  const connect = noChats ? setupPolicy(id) : consumerAccess(id)
  if (owner && enabled && (noChats || (!direct && !apps.length))) rows.push([button("Continue setup", connect)])
  if (owner) rows.push([button("Recipients", permissions(true)), button("Permissions", permissions(false))])
  rows.push([button(`Apps · ${apps.length}`, appList), button("Activity", activity({ botId: id }, 0, self))])
  if (canTest) rows.push([button("Send test", !direct && usable.length > 1 ? credentialList(id, 0, self, true)
    : testDelivery(id, direct ? null : usable[0]!.id, self))])
  if (direct) rows.push([button("Check permissions", simulateRelay(bot.id, self))])
  if (owner) rows.push([button("Bot settings", settings)])
  else if (role === "operator" && enabled) rows.push([pause])
  rows.push([back(list), button("Home", home())])
  const reports = yield* Effect.serviceOption(Reports)
  const stats = botIds === null && Option.isSome(reports) ? yield* reports.value.usage(yield* Operator, 1, { botId: id }) : null
  const restriction = formattingRestriction(bot.policy)
  const detail = [
    `Status · ${bot.status}\nRecipients · ${bot.policy.destinations === "any" ? "Any chat" : bot.policy.chats.length}\nApps · ${apps.length}`,
    bot.mode === "relay" && (direct ? "Token-only relay" : "Relay key required"),
    restriction,
    stats && `Sent today · ${stats.sent}` + (stats.lastSend === null ? " (UTC)" : "\nLast send · " + timestamp(stats.lastSend)),
    noChats && "No recipients yet. This bot cannot send.",
    !noChats && !apps.length && !direct && enabled && "Connect an app before sending.",
    !noChats && !!apps.length && !usable.length && !direct && enabled && "No active app. Open Apps to check expiry or enable access.",
  ].filter(Boolean).join("\n\n")
  return {
    text: title + "\n\n" + detail, rows,
    widget: {
      title: "@" + bot.username, detail,
      rows: [
        [button(`Credentials · ${apps.length}`, appList), button("Activity", activity({ botId: id }, 0, self))],
        ...(owner ? [[button("Permissions", permissions(false)), button("Recipients", permissions(true))]] : []),
        ...(botIds === null ? [[button("Usage chart", usage(self, { botId: id }, "@" + bot.username))]] : []),
        [back(list), button("Home", home())],
      ],
    },
  }
})

const credentialList = Effect.fn("controller.credentialList")(function* (botId?: string, index = 0, origin?: Step, testing = false): Render {
  const { credentials, bots } = yield* Registry.use((registry) => registry.snapshot())
  const now = yield* Clock.currentTimeMillis
  const list = botId ? credentials.filter((item) => item.botIds.includes(botId) && item.status !== "revoked" && (!testing || status(item, now) === "active")) : credentials
  const self = credentialList(botId, index, origin, testing)
  const start = index * pageSize
  const rows = list.slice(start, start + pageSize).map((credential) => {
    const siblings = list.filter((item) => item.label === credential.label)
    const bound = credential.botIds.length === 1 && bots.find((item) => item.id === credential.botIds[0])
    const distinct = bound && !siblings.some((item) => item.id !== credential.id && item.botIds.includes(bound.id))
    const suffix = siblings.length < 2 ? "" : " · " + (distinct ? "@" + bound.username : credential.id.slice(0, 6))
    const next = testing && botId ? testDelivery(botId, credential.id, self) : credentialDetail(credential.id, 0, self)
    return [button(credential.label + " · " + status(credential, now) + suffix, next)]
  })
  rows.push(...pagination(index, start + pageSize < list.length, (n) => credentialList(botId, n, origin, testing)))
  const owner = (yield* currentRole) === "owner"
  const eligible = bots.filter((item) => item.status === "active")
  if (!botId && owner) {
    const choices: Button[] = []
    if (eligible.some((item) => item.mode === "managed")) choices.push(button("Connect an app", issue("virtual")))
    if (eligible.some((item) => item.mode === "relay" && item.relayAuth === "key_required")) {
      choices.push(button("Connect relay app", issue("relay")))
    }
    rows.push(choices.length ? choices : [button("My bots", botList()), button("Add a bot", setup(self))])
  }
  const bot = bots.find((entry) => entry.id === botId)
  if (!testing && bot?.status === "active" && owner && (bot.mode === "managed" || bot.relayAuth !== "token_only")) {
    rows.push([button("Connect an app", issue(bot.mode === "managed" ? "virtual" : "relay", bot, self))])
  }
  rows.push([button("Refresh", self), back(origin ?? (bot ? botDetail(bot.id) : home()))])
  const heading = testing ? "Choose an app to test" : `App access · ${list.length}${bot ? " bound to @" + bot.username : ""}`
  const empty = testing ? "No active apps. Check access and expiry before testing."
    : bot?.mode === "relay" && bot.relayAuth === "token_only" ? "This relay uses the bot token directly."
    : "No apps here yet."
  return { text: list.length ? heading : heading + "\n\n" + empty, rows, widget: { title: heading, detail: list.length ? "Page " + (index + 1) : empty, rows } }
})

function issue(kind: CredentialKind, bot?: BotRecord, origin?: Step, invalid = false): Step {
  const cancel = origin ?? (bot ? consumerAccess(bot.id) : credentialList())
  const intro = invalid ? "Name this app\n\nThat name did not work. Try a short name like Build alerts." : "Name this app\n\nFor example, Build alerts."
  return prompt(intro + " Use 1–48 letters, digits, spaces, dots, hyphens or underscores. Never send a token.",
    cancel, (label) => {
      if (!validLabel(label)) return issue(kind, bot, origin, true)
      const draft: Extract<AdminCommand, { op: "issue" }> = {
        op: "issue", kind, label, bots: bot ? [target(bot)] : [], expiresAt: null,
        policy: inheritedPolicy,
      }
      if (bot) return edit({
        name: label, kind, cancel, ...(origin ? {} : { setup: "consumer" as const, panel: "app" as const }),
        save: (cmd) => apply(cmd, origin ?? credentialList(bot.id)),
      }, draft)
      return bindings({ name: label, kind, cancel, save: (cmd) => apply(cmd, cancel) }, draft)
    })
}

const credentialDetail = Effect.fn("controller.credentialDetail")(function* (id: string, index = 0, origin?: Step, advanced = false): Render {
  const { credentials, bots } = yield* Registry.use((registry) => registry.snapshot())
  const now = yield* Clock.currentTimeMillis
  const item = credentials.find((entry) => entry.id === id)
  if (!item) return yield* credentialList()
  const refs = bots.filter((entry) => item.botIds.includes(entry.id))
  const bot = refs[index]
  const name = `${item.label} · ${item.kind === "relay" ? "Relay key" : "Virtual token"}`
  const enabled = status(item, now) === "active" && bot?.status === "active" &&
    (bot.mode === "managed" || bot.relayAuth === "key_required")
  const role = yield* currentRole
  const effective = bot && effectivePolicy(bot, item.policy)
  const summary = [
    `${name}\nReference · ${item.id}\nStatus · ${status(item, now)}`,
    `Expires · ${timestamp(item.expiresAt)}\nLast used · ${timestamp(item.lastUsed)}`,
    item.previousUntil && item.previousUntil > now &&
      `Overlap ends · ${timestamp(item.previousUntil)}\nPrevious version used · ${timestamp(item.previousUsed ?? null)}\nCurrent version used · ${timestamp(item.currentUsed ?? null)}`,
    bot && effective ? `${enabled ? "Effective access" : "Inactive policy"} for @${bot.username} (${index + 1} of ${refs.length})\n${describe(effective)}`
      : item.status === "revoked" ? "No bindings." : "No bindings. Rebind this credential to restore access.",
    bot && bot.status !== "active" && "Bot access is currently suspended.",
    bot?.mode === "relay" && bot.relayAuth === "token_only" && "This relay currently accepts bot tokens only.",
    role === "owner" && bot && enabled && (yield* callbackSummary(bot, id)),
  ].filter(Boolean).join("\n\n")
  const self = credentialDetail(id, index, origin)
  const settings = credentialDetail(id, index, origin, true)
  const change = (text: string, question: string, op: "disable" | "enable" | "revoke") =>
    button(text, confirm(`${summary}\n\n${question}\nAffected bots · ${refs.map((ref) => "@" + ref.username).join(", ") || "None"}`,
      apply({ op, target: target(item) }, self), role === "owner" ? settings : self))
  const rows = pagination(index, index + 1 < refs.length, (n) => credentialDetail(id, n, origin))
  const writable = role === "owner" && item.status !== "revoked"
  if (advanced && writable) {
    const controls: Button[][] = []
    if (bot && enabled) controls.push([
      button("Callback delivery", deliveryMenu(bot, id, settings)), button("Diagnostics", diagnostics(bot, id, settings)),
    ])
    controls.push([button("Networks", networks("credential", target(item), settings)), button("Emergency stop", lockdown("credential", item.id, settings))])
    if (enabled) controls.push([button("Replace access key", rotateCredential(item, settings))])
    controls.push([
      item.status === "active" ? change("Disable", "Pause access for this app?", "disable")
        : change("Enable", "Restore access on all connected bots?", "enable"),
      change("Remove access", "Permanently remove access for this app? This cannot be undone.", "revoke"),
    ], [back(self), button("Home", home())])
    return {
      text: summary, rows: controls,
      tool: { purpose: "permissions", target: { kind: "credential", ...target(item) } },
    }
  }
  if (writable && bot && enabled) rows.push([button("Send test", testDelivery(bot.id, id, self))])
  if (writable) rows.push([button("Permissions", edit({ name, kind: item.kind, cancel: self, save: (cmd) => apply(cmd, self) },
    { op: "credentialPolicy", target: target(item), policy: item.policy, bots: refs.map(target), expiresAt: item.expiresAt })),
    button("App settings", settings)])
  if (bot) rows.push([button("Why these permissions?", sources(bot, item.policy, self))])
  if (role === "operator" && item.status === "active") rows.push([change("Disable", "Pause this app?", "disable")])
  rows.push([button("Check permissions", simulator(item.id, self)), button("Activity", activity({ credentialId: id }, 0, self))])
  rows.push([back(origin ?? credentialList()), button("Home", home())])
  const widgetRows = [
    ...(writable && bot && enabled ? [[button("Callback delivery", deliveryMenu(bot, id, self))]] : []),
    ...((yield* currentMember).botIds === null ? [[button("Usage chart", usage(self, { credentialId: id }, item.label))]] : []),
    ...rows,
  ]
  return {
    text: [
      `${item.label} · ${status(item, now)}`,
      credentials.some((entry) => entry.id !== item.id && entry.label === item.label) && "Reference · " + item.id.slice(0, 6),
      bot ? `@${bot.username} · ${index + 1} of ${refs.length} bots` : "No connected bots.",
      effective && describe(effective),
      bot && !enabled && "Sending is unavailable for this app and bot. Check permissions or review the bot’s status.",
      `Last used · ${timestamp(item.lastUsed)}\nExpires · ${timestamp(item.expiresAt)}`,
    ].filter(Boolean).join("\n\n"), rows,
    widget: {
      title: item.label,
      detail: [
        `${item.kind === "virtual" ? "Virtual token" : "Relay key"} · ${status(item, now)}`,
        "Expires · " + timestamp(item.expiresAt),
        bot ? `@${bot.username} · ${enabled ? "Active" : "Inactive"} · ${index + 1}/${refs.length}` : "No bindings",
        effective && "Method grants · " + (effective.methods.join(", ") || "None"),
        effective && formattingRestriction(effective),
      ].filter(Boolean).join("\n"),
      rows: widgetRows,
    },
  }
})

const activity = Effect.fn("controller.activity")(function* (
  filter: Omit<HistoryQuery, "limit" | "offset"> = {}, index = 0, origin?: Step,
): Render {
  const registry = yield* Registry
  const history = yield* registry.history({ ...filter, offset: index * pageSize, limit: pageSize + 1 })
  const { bots, credentials } = yield* registry.snapshot()
  const rows = pagination(index, history.length > pageSize, (n) => activity(filter, n, origin))
  const { outcome, ...scope } = filter
  const here = activity(filter, index, origin)
  rows.push([
    button("Failures", activity({ ...scope, outcome: "failures" }, 0, origin)),
    button("Denied", activity({ ...scope, outcome: "denied" }, 0, origin)),
    button("Unknown", activity({ ...scope, outcome: "unknown" }, 0, origin)),
  ])
  const more = ([["accepted", "queued", "replayed"], ["failed", "rejected"]] as const).map((group) =>
    group.map((choice) => button(choice[0]!.toUpperCase() + choice.slice(1), activity({ ...scope, outcome: choice }, 0, origin))))
  rows.push([button("More filters", Effect.succeed({ text: "Filter today’s activity · UTC", rows: [...more, [back(here)]] }))])
  if (outcome) rows.push([button("All activity", activity(scope, 0, origin))])
  const member = yield* currentMember
  if (member.role === "owner") {
    rows.push([button("Incidents", incidents(scope, here, (filter, origin) => activity(filter, 0, origin)))])
  }
  if (member.botIds === null) {
    rows.push([button("Reports", reports(here)), button("Audit history", audits(0, here))])
    if (scope.botId || scope.credentialId) rows.push([button("Usage chart", usage(here, scope, "Selected activity"))])
  }
  const lines = history.slice(0, pageSize).map((item) => {
    const bot = bots.find((entry) => entry.id === item.botId)
    const key = credentials.find((entry) => entry.id === item.credentialId)
    return [
      `${timestamp(item.at)} · ${item.method ?? "Invalid method"}`,
      `${bot ? "@" + bot.username : "Unknown bot"} · ${key?.label ?? "No credential"}`,
      `${item.outcome === "unknown" ? "Delivery unknown" : item.outcome} · HTTP ${item.status} · ${item.durationMs} ms`,
      item.requestId,
    ].join("\n")
  })
  const title = outcome ? "Today · UTC · " + outcome : "Recent activity"
  const brief = history.slice(0, pageSize).map((item) =>
    `${timestamp(item.at).slice(11, 16)}  ${item.method ?? "Invalid"} · ${item.status} ${item.outcome}\n${item.requestId}`)
  rows.push([button("Refresh", here), back(origin ?? home())])
  return { text: [
    outcome ? `Today · UTC · ${outcome === "attention" ? "Needs attention" : outcome}` : "Recent activity",
    ...lines,
    !lines.length && (outcome ? "No matching requests today. Choose All activity to see the rest." : "No requests yet. Send a test from an active app to check delivery."),
    outcome === "denied" && !!lines.length && "Open the app and choose Check permissions to find the rule that blocked a request.",
    history.slice(0, pageSize).some((item) => item.outcome === "unknown") &&
      "Telegram did not confirm delivery. Check the destination before sending again.",
  ].filter(Boolean).join("\n\n"), rows, widget: { title, detail: brief.join("\n") || "No matching requests.", rows }, tool: { purpose: "activity", scope: filter } }
})

const audits = Effect.fn("controller.audits")(function* (index = 0, origin?: Step): Render {
  const entries = yield* Registry.use((registry) => registry.audits(index * pageSize, pageSize + 1))
  const lines = entries.slice(0, pageSize).map((entry) =>
    `${timestamp(entry.at)} · ${entry.action}\nAdministrator ${entry.actor} · ${entry.target}`)
  const rows = pagination(index, entries.length > pageSize, (n) => audits(n, origin))
  rows.push([back(origin ?? home())])
  return { text: ["Audit history", ...(lines.length ? lines : ["No actions yet."])].join("\n\n"), rows }
})
