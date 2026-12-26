import { Clock, Effect } from "effect"
import {
  GatewayError, defaultMethods, Registry, Settings, type AdminCommand, type BotRecord, type CredentialKind, type HistoryQuery, type Mode,
} from "../services/contracts.ts"
import { permits } from "../services/roles.ts"
import { callbackSummary, intakeMenu, deliveryMenu } from "./callbacks.ts"
import { diagnostics } from "./diagnostics.ts"
import { bindings, edit, sources } from "./editor.ts"
import { examples, requestExample } from "./examples.ts"
import { incidents } from "./incidents.ts"
import { members } from "./members.ts"
import { networks } from "./networks.ts"
import { credentialClaim, lockdown, rotateCredential } from "./reliability.ts"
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

export const home = Effect.fn("controller.home")(function* (): Render {
  const { role, botIds } = yield* currentMember
  const limited = botIds !== null
  const { bots, credentials, today, failed, failures, denied, unknown } = yield* Registry.use((registry) => registry.snapshot())
  const now = yield* Clock.currentTimeMillis
  const active = bots.filter((bot) => bot.status === "active").length
  const keys = credentials.filter((credential) => status(credential, now) === "active").length
  const pending = bots.filter((bot) => bot.status === "pending").length
  const rows = [
    ...(role === "owner" ? [[button("Add bot", setup())]] : []),
    [button("Managed bots", botList("managed")), button("Relay allowlist", botList("relay"))],
    [button("Credentials", credentialList()), button("Activity", activity())],
    ...(!limited ? [[button("Usage chart", usage(home())), button("Reports", reports(home()))], [button("Audit history", audits())]] : []),
    [button("Settings", settings())],
    [button("Refresh", home())],
  ]
  return {
    widget: {
      title: "Notification gateway",
      detail: `Online · ${role}\n${active} active bots · ${keys} active credentials\n${pending} pending approvals`,
      metrics: [["Sent today · UTC", today], ["Unsuccessful", failed]],
      rows,
    },
    text: [
      `Notification gateway · Online\nYour role · ${role}`,
      `Active bots · ${active}\nActive credentials · ${keys}\nPending approvals · ${pending}`,
      `Sent today · ${today}\nFailures · ${failures}   Denied · ${denied}   Unknown · ${unknown}\nSince 00:00 UTC. Albums count as one send.`,
      limited && "Showing only your assigned bots and fully covered credentials.",
      !active && !pending && !bots.some((bot) => bot.status === "disabled") &&
        (role === "owner" ? "You haven’t connected a bot yet. Choose how the gateway should send notifications." : "No bots in view."),
    ].filter(Boolean).join("\n\n"),
    rows: [
      ...(failed ? [[button(`Needs attention · ${failed}`, activity({ outcome: "attention" }))]] : []),
      ...(role === "owner" ? [[button("Add a bot", setup()), button("Permissions", permissions())]] : []),
      [button("Managed bots", botList("managed")), button("Relay allowlist", botList("relay"))],
      [button("Credentials", credentialList()), button("Activity", activity())],
      ...(!limited ? [[button("Audit history", audits()), button("Reports", reports(home())), button("Usage chart", usage(home()))]] : []),
      ...(role === "owner" ? [[button("Members", members(home())), button("Notifications", notifications(home()))]] : []),
      [button("Refresh", home()), button("Settings", settings())],
    ],
  }
})

function permissions(): Step {
  return Effect.succeed({
    text: [
      "Permissions",
      "Choose the bot for shared limits or the credential for one application. Both must allow a request.",
      "Open Permissions → Presets to review a starting point. Use Simulate on a credential or token-only relay to check current access.",
    ].join("\n\n"),
    rows: [
      [button("Managed bots", botList("managed")), button("Relay allowlist", botList("relay"))],
      [button("Credentials", credentialList())],
      [back(home())],
    ],
  })
}

function setup(): Step {
  return Effect.succeed({
    text: [
      "Add a bot · Step 1 of 5\nHow will this bot be used?",
      "Managed · The gateway holds the Telegram token. Applications receive virtual credentials.",
      "Relay · Applications keep the approved Telegram token. A separate relay key is required by default.",
      "Never paste a token in chat. Cancelling leaves any Telegram bot or saved registration in place.",
    ].join("\n\n"),
    rows: [
      [button("Create a new Telegram bot", createBot(botList("managed"), botDetail))],
      [button("Connect an existing bot", apply({ op: "enroll", mode: "managed" }, botList("managed")))],
      [button("Register a relay bot", apply({ op: "enroll", mode: "relay" }, botList("relay")))],
      [button("Cancel", home())],
    ],
  })
}

const setupPolicy = Effect.fn("controller.setupPolicy")(function* (id: string): Render {
  const { bots } = yield* Registry.use((registry) => registry.snapshot())
  const bot = bots.find((item) => item.id === id && item.status === "active")
  if (!bot || (yield* currentRole) !== "owner") return yield* home()
  return yield* edit({
    name: "@" + bot.username, setup: "bot", cancel: botDetail(id),
    save: (command) => apply(command, consumerAccess(id)),
  }, { op: "botPolicy", target: target(bot), policy: bot.policy })
})

const consumerAccess = Effect.fn("controller.consumerAccess")(function* (id: string): Render {
  const { bots } = yield* Registry.use((registry) => registry.snapshot())
  const bot = bots.find((item) => item.id === id && item.status === "active")
  if (!bot || (yield* currentRole) !== "owner") return yield* home()
  const managed = bot.mode === "managed"
  const keyed = bot.relayAuth === "key_required"
  const rows: Button[][] = []
  if (managed || keyed) rows.push([button(managed ? "New virtual token" : "New relay key", issue(managed ? "virtual" : "relay", bot))])
  if (!managed) rows.push([button(keyed ? "Allow token only" : "Require a key", confirm([
    `Step 5 of 5 · Review @${bot.username}`, describe(bot.policy),
    keyed ? "Anyone with this approved Telegram token can relay without a key. This removes per-application quotas, attribution and revocation."
      : "This blocks applications using only the Telegram token. Issue a relay key for each application.",
  ].join("\n\n"), apply({ op: "auth", target: target(bot), auth: keyed ? "token_only" : "key_required" },
    keyed ? botDetail(id) : consumerAccess(id)), consumerAccess(id)))])
  rows.push([back(setupPolicy(id)), button("View bot", botDetail(id))], [button("Home", home())])
  return {
    text: [
      `Step 4 of 5 · Consumer access\nWho will use @${bot.username}?`,
      "Saved bot policy\n" + describe(bot.policy),
      bot.policy.destinations === "allowlist" && !bot.policy.chats.length && "No sends are possible. Go back to choose destinations.",
      managed ? "Give the application a virtual token. The Telegram token stays private."
        : keyed ? "The application needs the approved Telegram token and a relay key." : "Token-only relay is active. All callers share one identity.",
      "Cancellation keeps the saved bot and its policy.",
    ].filter(Boolean).join("\n\n"),
    rows,
  }
})

const settings = Effect.fn("controller.settings")(function* (): Render {
  yield* Registry.use((registry) => registry.ready())
  const { publicOrigin } = yield* Settings
  return {
    text: [
      "Gateway settings",
      `API root · ${publicOrigin}\nStorage · Ready\nController · Private long polling`,
      "Default units per minute\n120 per bot\n30 per credential\n20 per chat",
      "Each item in an album uses one send unit. Owners can change limits under Permissions.",
      "Operators can suspend bots or disable credentials. Viewers have read-only access.",
      "Deployment roles are fixed. Owners can manage other administrators under Members.",
    ].join("\n\n"),
    rows: [
      [button("Examples", Effect.succeed({
        text: examples, example: requestExample, rows: [[back(settings())]],
      }))],
      ...((yield* currentRole) === "owner" ? [[button("Lockdown", lockdown("gateway", "", settings()))]] : []),
      [back(home())],
    ],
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
    "The credential appears in the list after redemption. Copy the code before leaving this screen. Leaving does not cancel it.", home())
  const { publicOrigin } = yield* Settings
  const id = yield* (yield* Registry).exchangeId(code)
  return {
    code,
    miniApp: { text: "Connect bot", url: publicOrigin + "/miniapp/enroll/" + id },
    text: [
      "One-time enrollment code",
      "Tap Connect bot to submit the token privately, then review the registration here. Or use HTTPS with the code below.",
      `POST ${publicOrigin}/exchange/bots`,
      `Use the code as a bearer token within 5 minutes. Expires by ${timestamp((yield* Clock.currentTimeMillis) + 300_000)}. Keep it private.`,
      'Send JSON {"token":"<bot token>"} over HTTPS. Return here to approve the verified bot. Never send the bot token in chat.',
      "A used or expired code cannot be recovered. Check saved records before requesting a new code. Leaving this screen does not cancel the code.",
    ].filter(Boolean).join("\n\n"),
    rows: [
      [button("Review registrations", next)],
      [button("Create new code", confirm(
        "Check registrations first. An unused code remains valid until its own deadline. Request another enrollment code?",
        apply(command, next), next,
      ))],
      [button("Home", home())],
    ],
  }
})

const botList = Effect.fn("controller.botList")(function* (mode: Mode, index = 0, approved?: string): Render {
  const { bots } = yield* Registry.use((registry) => registry.snapshot())
  const list = bots.filter((bot) => bot.mode === mode && bot.status !== "retired")
    .sort((a, b) => Number(b.status === "pending") - Number(a.status === "pending"))
  const start = index * pageSize
  const rows = list.slice(start, start + pageSize).map((bot) => [
    button(`@${bot.username} · ${bot.status}`, botDetail(bot.id, index)),
  ])
  rows.push(...pagination(index, start + pageSize < list.length, (n) => botList(mode, n)))
  const owner = (yield* currentRole) === "owner"
  const widgetRows = [...rows]
  const saved = approved && list.find((bot) => bot.id === approved && bot.status === "active")
  if (owner) {
    if (saved) rows.unshift([button("Choose destinations", setupPolicy(saved.id))])
    const actions = [button("Add bot", apply({ op: "enroll", mode }, botList(mode)))]
    if (mode === "managed") actions.push(button("Create with Telegram", createBot(botList(mode), botDetail)))
    rows.push(actions)
  }
  rows.push([button("Refresh", botList(mode, index))])
  rows.push([back(home())])
  return {
    widget: {
      title: mode === "managed" ? "Managed bots" : "Relay allowlist",
      detail: list.length ? `${list.length} bots · Page ${index + 1}` : "No bots connected yet.",
      rows: [...widgetRows, [button("Refresh", botList(mode, index)), back(home())]],
    },
    text: [
      `${mode === "managed" ? "Managed bots" : "Relay allowlist"} · ${list.length}`,
      mode === "managed" ? "Callers use virtual tokens. Real bot tokens stay encrypted."
        : "Only approved tokens can relay. New bots require a separate relay key.",
      !list.length && (owner ? "No bots here yet. Choose Add bot to start." : "No visible bots."),
      saved && saved.policy.destinations === "allowlist" && !saved.policy.chats.length &&
        `@${saved.username} cannot send until you choose a destination.`,
      list.some((bot) => bot.status === "pending") && (owner ? "Open a pending submission to verify and approve it." : "An owner must approve pending submissions."),
    ].filter(Boolean).join("\n\n"),
    rows,
  }
})

const botDetail = Effect.fn("controller.botDetail")(function* (id: string, page = 0): Render {
  const { bots, credentials } = yield* Registry.use((registry) => registry.snapshot())
  const bot = bots.find((entry) => entry.id === id)
  if (!bot || bot.status === "retired") return yield* home()
  const role = yield* currentRole
  const owner = role === "owner"
  const ref = target(bot)
  const title = `@${bot.username} · ${bot.mode}\nTelegram ID · ${bot.telegramId}`
  const list = botList(bot.mode, page)
  const self = botDetail(id, page)
  const lines = [title, `Status · ${bot.status}`]
  const rows: Button[][] = []
  const change = (text: string, question: string, command: AdminCommand, next = self) =>
    button(text, confirm(`${title}\n\n${question}`, apply(command, next), self))
  if (bot.status === "pending") {
    const previous = bots.find((entry) => entry.id === bot.replaces)
    const warning = bot.replaces === null
      ? "The bot starts with an empty destination allowlist."
      : bot.mode === "relay" ? "Replacing the token removes existing relay key bindings. Rebind them explicitly."
      : "Replacing the token preserves existing virtual credentials."
    const details = `Submission · ${bot.id}\n${warning}\n\n${describe(previous?.policy ?? bot.policy)}`
    lines.push(details)
    if (owner) rows.push([
      change("Approve", `Approve this exact submission?\n${details}`, { op: "approve", target: ref },
        bot.replaces ? list : botList(bot.mode, page, bot.id)),
      change("Deny", "Discard the submitted token?", { op: "deny", target: ref }, list),
    ])
  } else {
    const permissions = edit({ name: "@" + bot.username, cancel: self, save: (cmd) => apply(cmd, self) },
      { op: "botPolicy", target: ref, policy: bot.policy })
    const count = credentials.filter((entry) => entry.botIds.includes(id)).length
    lines.push(describe(bot.policy))
    if (bot.mode === "relay") {
      const keyed = bot.relayAuth === "key_required"
      lines.push(keyed ? "Relay key required" : "Token-only relay")
      if (!keyed) rows.push([button("Simulate", simulateRelay(bot.id, self))])
      if (owner) rows.push([change(
        keyed ? "Allow token only" : "Require a key",
        keyed ? "Anyone with this bot token could relay without a key. Per-caller attribution and revocation will be lost."
          : "Callers without a bound key will lose access.",
        { op: "auth", target: ref, auth: keyed ? "token_only" : "key_required" },
      )])
    }
    if (owner && bot.status === "active") {
      const noChats = bot.policy.destinations === "allowlist" && !bot.policy.chats.length
      if (noChats) lines.push("No destinations. Choose a destination before sending.")
      lines.push(yield* callbackSummary(bot))
      rows.push([button("Continue setup", noChats ? setupPolicy(id) : consumerAccess(id))])
    }
    if ((yield* currentMember).botIds === null) rows.push([button("Usage chart", usage(self, { botId: id }, "@" + bot.username))])
    rows.push([button(`Credentials · ${count}`, credentialList(id, 0, self)), button("Activity", activity({ botId: id }, 0, self))])
    if (owner) rows.push([
      button("Permissions", permissions),
      change("Replace token", "Request a replacement for this identity? A second approval is required after verification.",
        { op: "enroll", mode: bot.mode, replace: ref }, list),
    ])
    if (owner && bot.status === "active") rows.push([
      button("Callbacks", intakeMenu(bot, self)), button("Diagnostics", diagnostics(bot, null, self)),
    ])
    if (owner) rows.push([button("Networks", networks("bot", ref, self)), button("Lockdown", lockdown("bot", bot.id, self))])
    const actions: Button[] = []
    if (bot.status === "active" && permits(role, "suspend")) {
      actions.push(change("Suspend", "Block sends for all callers of this bot?", { op: "suspend", target: ref }))
    } else if (owner && bot.status === "disabled") {
      actions.push(change("Reactivate", `Restore access under this policy?\n\n${describe(bot.policy)}`, { op: "activate", target: ref }))
    }
    if (owner) actions.push(change("Retire", "Retire this bot permanently and remove access? Disconnect callbacks first to remove the Telegram webhook.", { op: "retire", target: ref }, list))
    if (actions.length) rows.push(actions)
  }
  rows.push([back(list), button("Refresh", self), button("Home", home())])
  return {
    text: lines.join("\n\n"), rows,
    ...(owner && bot.status !== "pending" && {
      tool: { purpose: "permissions" as const, target: { kind: "bot" as const, ...ref } },
    }),
    ...(bot.status !== "pending" && { widget: {
      title: "@" + bot.username,
      detail: `${bot.mode} · ${bot.status}` + (bot.mode === "relay" ?
        (bot.relayAuth === "key_required" ? " · Key required" : " · Token only") : ""),
      metrics: [
        ["Methods", bot.policy.methods.length],
        ["Chats", bot.policy.destinations === "any" ? "Any" : bot.policy.chats.length],
        ["Units/min", bot.policy.limit],
      ],
      rows,
    } }),
  }
})

const credentialList = Effect.fn("controller.credentialList")(function* (botId?: string, index = 0, origin?: Step): Render {
  const { credentials, bots } = yield* Registry.use((registry) => registry.snapshot())
  const now = yield* Clock.currentTimeMillis
  const list = botId ? credentials.filter((credential) => credential.botIds.includes(botId)) : credentials
  const start = index * pageSize
  const rows = list.slice(start, start + pageSize).map((credential) => [
    button(`${credential.label} · ${status(credential, now)}`, credentialDetail(credential.id, 0, credentialList(botId, index, origin))),
  ])
  rows.push(...pagination(index, start + pageSize < list.length, (n) => credentialList(botId, n, origin)))
  if (!botId && (yield* currentRole) === "owner") rows.push([
    button("New virtual token", issue("virtual")), button("New relay key", issue("relay")),
  ])
  const bot = bots.find((entry) => entry.id === botId)
  if (bot?.status === "active" && (yield* currentRole) === "owner") {
    rows.push([button("Consumer access", consumerAccess(bot.id))])
  }
  rows.push([button("Refresh", credentialList(botId, index, origin)), back(origin ?? (bot ? botDetail(bot.id) : home()))])
  const heading = `Credentials · ${list.length}${bot ? " bound to @" + bot.username : ""}`
  return { text: list.length ? heading : heading + "\n\nNo credentials here. A consumer is an application using the gateway.", rows, widget: { title: heading, detail: "Page " + (index + 1), rows } }
})

function issue(kind: CredentialKind, bot?: BotRecord): Step {
  const cancel = bot ? consumerAccess(bot.id) : credentialList()
  return prompt("Send a new credential label of 1–48 letters, digits, spaces, dots, hyphens or underscores. Never send a token.",
    cancel, (label) => {
      if (!validLabel(label)) return issue(kind, bot)
      const draft: Extract<AdminCommand, { op: "issue" }> = {
        op: "issue", kind, label, bots: bot ? [target(bot)] : [], expiresAt: null,
        policy: {
          methods: bot ? bot.policy.methods : defaultMethods,
          destinations: "inherit", chats: [], limit: 30,
        },
      }
      if (bot) return edit({
        name: label, kind, cancel, setup: "consumer", save: (cmd) => apply(cmd, credentialList(bot.id)),
      }, draft)
      return bindings({ name: label, kind, cancel, save: (cmd) => apply(cmd, cancel) }, draft)
    })
}

const credentialDetail = Effect.fn("controller.credentialDetail")(function* (id: string, index = 0, origin?: Step): Render {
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
  const summary = [
    `${name}\nReference · ${item.id}\nStatus · ${status(item, now)}`,
    `Expires · ${timestamp(item.expiresAt)}\nLast used · ${timestamp(item.lastUsed)}`,
    item.previousUntil && item.previousUntil > now &&
      `Overlap ends · ${timestamp(item.previousUntil)}\nPrevious version used · ${timestamp(item.previousUsed ?? null)}\nCurrent version used · ${timestamp(item.currentUsed ?? null)}`,
    bot ? `${enabled ? "Effective access" : "Inactive policy"} for @${bot.username} (${index + 1} of ${refs.length})\n${describe(effectivePolicy(bot, item.policy))}`
      : item.status === "revoked" ? "No bindings." : "No bindings. Rebind this credential to restore access.",
    bot && bot.status !== "active" && "Bot access is currently suspended.",
    bot?.mode === "relay" && bot.relayAuth === "token_only" && "This relay currently accepts bot tokens only.",
    role === "owner" && bot && enabled && (yield* callbackSummary(bot, id)),
  ].filter(Boolean).join("\n\n")
  const self = credentialDetail(id, index, origin)
  const change = (text: string, question: string, op: "disable" | "enable" | "revoke") =>
    button(text, confirm(`${summary}\n\n${question}\nAffected bots · ${refs.map((ref) => "@" + ref.username).join(", ") || "None"}`,
      apply({ op, target: target(item) }, self), self))
  const rows = pagination(index, index + 1 < refs.length, (n) => credentialDetail(id, n, origin))
  if (bot) rows.push([button("Why these permissions?", sources(bot, item.policy, self))])
  if (role === "operator" && item.status === "active") rows.push([change("Disable", "Pause this credential?", "disable")])
  if (role === "owner" && item.status !== "revoked") {
    if (bot && enabled) rows.push([
      button("Callback delivery", deliveryMenu(bot, id, self)), button("Diagnostics", diagnostics(bot, id, self)),
    ])
    rows.push([button("Networks", networks("credential", target(item), self)), button("Lockdown", lockdown("credential", item.id, self))])
    rows.push([button("Permissions", edit({ name, kind: item.kind, cancel: self, save: (cmd) => apply(cmd, self) },
      { op: "credentialPolicy", target: target(item), policy: item.policy, bots: refs.map(target), expiresAt: item.expiresAt }))])
    rows.push([
      item.status === "active" ? change("Disable", "Pause this credential?", "disable")
        : change("Enable", "Re-enable this credential on all its bound bots?", "enable"),
      change("Revoke", "Revoke permanently? This cannot be undone.", "revoke"),
    ])
    if (status(item, now) === "active" && refs.length > 0) {
      rows.push([button("Rotate", rotateCredential(item, self))])
    }
  }
  rows.push([button("Simulate", simulator(item.id, self)), button("Activity", activity({ credentialId: id }, 0, self))])
  if ((yield* currentMember).botIds === null) rows.push([button("Usage chart", usage(self, { credentialId: id }, item.label))])
  rows.push([back(origin ?? credentialList()), button("Refresh", self), button("Home", home())])
  return {
    text: summary, rows,
    ...(role === "owner" && item.status !== "revoked" && {
      tool: { purpose: "permissions" as const, target: { kind: "credential" as const, ...target(item) } },
    }),
    widget: {
      title: item.label,
      detail: [
        `${item.kind === "virtual" ? "Virtual token" : "Relay key"} · ${status(item, now)}`,
        "Expires · " + timestamp(item.expiresAt),
        bot ? `@${bot.username} · ${enabled ? "Active" : "Inactive"} · ${index + 1}/${refs.length}` : "No bindings",
        bot && "Effective methods · " + (effectivePolicy(bot, item.policy).methods.join(", ") || "None"),
      ].filter(Boolean).join("\n"),
      rows,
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
  rows.push(...([["accepted", "queued", "replayed"], ["failed", "rejected"]] as const).map((group) =>
    group.map((choice) => button(choice[0]!.toUpperCase() + choice.slice(1), activity({ ...scope, outcome: choice }, 0, origin)))))
  if (outcome) rows.push([button("All activity", activity(scope, 0, origin))])
  const member = yield* currentMember
  if (member.role === "owner") {
    rows.push([button("Incidents", incidents(scope, here, (filter, origin) => activity(filter, 0, origin)))])
  }
  if (member.botIds === null) {
    rows.push([button("Reports", reports(here)), button("Audit history", audits(0, here))])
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
    `${timestamp(item.at).slice(11, 16)}  ${item.method ?? "Invalid"} · ${item.status} ${item.outcome}`)
  rows.push([button("Refresh", here), back(origin ?? home())])
  return { text: [
    outcome ? `Today · UTC · ${outcome === "attention" ? "Needs attention" : outcome}` : "Recent activity",
    ...lines,
    !lines.length && "No requests yet.",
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
