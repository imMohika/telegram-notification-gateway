import { Clock, Effect } from "effect"
import {
  GatewayError, defaultMethods, Registry, Settings, type AdminCommand, type CredentialKind, type HistoryQuery, type Mode,
} from "../services/contracts.ts"
import { permits, roleFor } from "../services/roles.ts"
import { intakeMenu, deliveryMenu } from "./callbacks.ts"
import { bindings, edit } from "./editor.ts"
import { reports } from "./reports.ts"
import { simulateRelay, simulator } from "./simulator.ts"
import {
  back, button, confirm, createBot, describe, effectivePolicy, Operator, pageSize, pagination,
  prompt, status, target, timestamp, validLabel, type Button, type Render, type Step,
} from "./ui.ts"

const currentRole = Effect.gen(function* () {
  const role = roleFor(yield* Settings, yield* Operator)
  if (!role) return yield* new GatewayError({ kind: "Forbidden" })
  return role
})

export const home = Effect.fn("controller.home")(function* (): Render {
  const role = yield* currentRole
  const { bots, credentials, today, failed } = yield* Registry.use((registry) => registry.snapshot())
  const now = yield* Clock.currentTimeMillis
  const active = bots.filter((bot) => bot.status === "active").length
  const keys = credentials.filter((credential) => status(credential, now) === "active").length
  const pending = bots.filter((bot) => bot.status === "pending").length
  return {
    text: [
      `Notification gateway · Online\nYour role · ${role}`,
      `Active bots · ${active}\nActive credentials · ${keys}\nPending approvals · ${pending}`,
      `Sent today · ${today}\nFailures today · ${failed}\nDaily totals use UTC.`,
    ].join("\n\n"),
    rows: [
      [button("Managed bots", botList("managed")), button("Relay allowlist", botList("relay"))],
      [button("Credentials", credentialList()), button("Activity", activity())],
      [button("Audit history", audits()), button("Reports", reports(home()))],
      [button("Settings", settings())],
    ],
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
      "Administrator IDs and encryption keys live in the deployment configuration.",
    ].join("\n\n"),
    rows: [[back(home())]],
  }
})

const apply = Effect.fn("controller.admin")(function* (command: AdminCommand, next: Step): Render {
  yield* Effect.annotateCurrentSpan("action", command.op)
  const actor = yield* Operator
  if (!permits(yield* currentRole, command.op)) return yield* new GatewayError({ kind: "Forbidden" })
  const code = yield* Registry.use((registry) => registry.admin(actor, command))
  yield* Effect.logInfo("Controller action completed").pipe(Effect.annotateLogs({ action: command.op }))
  if (code === null) return yield* next
  const { publicOrigin } = yield* Settings
  const enrollment = command.op === "enroll"
  return {
    code,
    text: [
      enrollment ? "One-time enrollment code" : "One-time credential claim",
      `POST ${publicOrigin}/exchange/${enrollment ? "bots" : "credentials"}`,
      "Use the code as a bearer token within 5 minutes. Keep it private.",
      enrollment
        ? 'Send JSON {"token":"<bot token>"} over HTTPS. Return here to approve the verified bot. Never send the bot token in chat.'
        : "Send no body. The HTTPS response shows result.token once. Store it securely and never paste it in chat.",
      command.op === "rotate" && "The old credential stays valid until the claim is redeemed. Revoke it immediately if compromised.",
    ].filter(Boolean).join("\n\n"),
    rows: [[button(enrollment ? "Review registrations" : "View credentials", next)], [button("Home", home())]],
  }
})

const botList = Effect.fn("controller.botList")(function* (mode: Mode, index = 0): Render {
  const { bots } = yield* Registry.use((registry) => registry.snapshot())
  const list = bots.filter((bot) => bot.mode === mode && bot.status !== "retired")
    .sort((a, b) => Number(b.status === "pending") - Number(a.status === "pending"))
  const start = index * pageSize
  const rows = list.slice(start, start + pageSize).map((bot) => [
    button(`@${bot.username} · ${bot.status}`, botDetail(bot.id)),
  ])
  rows.push(...pagination(index, start + pageSize < list.length, (n) => botList(mode, n)))
  const owner = (yield* currentRole) === "owner"
  if (owner) {
    const actions = [button("Add bot", apply({ op: "enroll", mode }, botList(mode)))]
    if (mode === "managed") actions.push(button("Create with Telegram", createBot(botList(mode))))
    rows.push(actions)
  }
  rows.push([button("Refresh", botList(mode))])
  rows.push([back(home())])
  return {
    text: [
      `${mode === "managed" ? "Managed bots" : "Relay allowlist"} · ${list.length}`,
      mode === "managed" ? "Callers use virtual tokens. Real bot tokens stay encrypted."
        : "Only approved tokens can relay. New bots require a separate relay key.",
      owner ? "Open a pending submission to verify and approve it." : "An owner must approve pending submissions.",
    ].join("\n\n"),
    rows,
  }
})

const botDetail = Effect.fn("controller.botDetail")(function* (id: string): Render {
  const { bots, credentials } = yield* Registry.use((registry) => registry.snapshot())
  const bot = bots.find((entry) => entry.id === id)
  if (!bot || bot.status === "retired") return yield* home()
  const role = yield* currentRole
  const owner = role === "owner"
  const ref = target(bot)
  const title = `@${bot.username} · ${bot.mode}\nTelegram ID · ${bot.telegramId}`
  const list = botList(bot.mode)
  const self = botDetail(id)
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
      change("Approve", `Approve this exact submission?\n${details}`, { op: "approve", target: ref }, list),
      change("Deny", "Discard the submitted token?", { op: "deny", target: ref }, list),
    ])
  } else {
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
    rows.push([button(`Credentials · ${count}`, credentialList(id)), button("Activity", activity({ botId: id }))])
    if (owner) rows.push([
      button("Permissions", edit({ name: "@" + bot.username, cancel: self, save: (cmd) => apply(cmd, self) },
        { op: "botPolicy", target: ref, policy: bot.policy })),
      change("Replace token", "Request a replacement for this identity? A second approval is required after verification.",
        { op: "enroll", mode: bot.mode, replace: ref }, list),
    ])
    if (owner && bot.status === "active") rows.push([button("Callbacks", intakeMenu(bot, self))])
    const actions: Button[] = []
    if (bot.status === "active" && permits(role, "suspend")) {
      actions.push(change("Suspend", "Block sends for all callers?", { op: "suspend", target: ref }))
    } else if (owner && bot.status === "disabled") {
      actions.push(change("Reactivate", `Restore access under this policy?\n\n${describe(bot.policy)}`, { op: "activate", target: ref }))
    }
    if (owner) actions.push(change("Retire", "Retire this bot permanently and remove access? Disconnect callbacks first to remove the Telegram webhook.", { op: "retire", target: ref }, list))
    if (actions.length) rows.push(actions)
  }
  rows.push([back(list), button("Home", home())])
  return { text: lines.join("\n\n"), rows }
})

const credentialList = Effect.fn("controller.credentialList")(function* (botId?: string, index = 0): Render {
  const { credentials, bots } = yield* Registry.use((registry) => registry.snapshot())
  const now = yield* Clock.currentTimeMillis
  const list = botId ? credentials.filter((credential) => credential.botIds.includes(botId)) : credentials
  const start = index * pageSize
  const rows = list.slice(start, start + pageSize).map((credential) => [
    button(`${credential.label} · ${status(credential, now)}`, credentialDetail(credential.id)),
  ])
  rows.push(...pagination(index, start + pageSize < list.length, (n) => credentialList(botId, n)))
  if (!botId && (yield* currentRole) === "owner") rows.push([
    button("New virtual token", issue("virtual")), button("New relay key", issue("relay")),
  ])
  const bot = bots.find((entry) => entry.id === botId)
  rows.push([back(bot ? botDetail(bot.id) : home())])
  return { text: `Credentials · ${list.length}${bot ? " bound to @" + bot.username : ""}`, rows }
})

function issue(kind: CredentialKind): Step {
  const cancel = credentialList()
  return prompt("Send a new credential label of 1–48 letters, digits, spaces, dots, hyphens or underscores. Never send a token.",
    cancel, (label) => {
      if (!validLabel(label)) return issue(kind)
      return bindings({ name: label, kind, cancel, save: (cmd) => apply(cmd, cancel) }, {
        op: "issue", kind, label, bots: [], expiresAt: null,
        policy: {
          methods: defaultMethods,
          destinations: "inherit", chats: [], limit: 30,
        },
      })
    })
}

const credentialDetail = Effect.fn("controller.credentialDetail")(function* (id: string, index = 0): Render {
  const { credentials, bots } = yield* Registry.use((registry) => registry.snapshot())
  const now = yield* Clock.currentTimeMillis
  const item = credentials.find((entry) => entry.id === id)
  if (!item) return yield* credentialList()
  const refs = bots.filter((entry) => item.botIds.includes(entry.id))
  const bot = refs[index]
  const name = `${item.label} · ${item.kind === "relay" ? "Relay key" : "Virtual token"}`
  const enabled = status(item, now) === "active" && bot?.status === "active" &&
    (bot.mode === "managed" || bot.relayAuth === "key_required")
  const summary = [
    `${name}\nReference · ${item.id}\nStatus · ${status(item, now)}`,
    `Expires · ${timestamp(item.expiresAt)}\nLast used · ${timestamp(item.lastUsed)}`,
    bot ? `${enabled ? "Effective access" : "Inactive policy"} for @${bot.username} (${index + 1} of ${refs.length})\n${describe(effectivePolicy(bot, item.policy))}`
      : item.status === "revoked" ? "No bindings." : "No bindings. Rebind this credential to restore access.",
    bot && bot.status !== "active" && "Bot access is currently suspended.",
    bot?.mode === "relay" && bot.relayAuth === "token_only" && "This relay currently accepts bot tokens only.",
  ].filter(Boolean).join("\n\n")
  const self = credentialDetail(id)
  const change = (text: string, question: string, op: "disable" | "enable" | "rotate" | "revoke") =>
    button(text, confirm(`${summary}\n\n${question}`, apply({ op, target: target(item) }, self), self))
  const rows = pagination(index, index + 1 < refs.length, (n) => credentialDetail(id, n))
  const role = yield* currentRole
  if (role === "operator" && item.status === "active") rows.push([change("Disable", "Pause this credential?", "disable")])
  if (role === "owner" && item.status !== "revoked") {
    if (bot && enabled) rows.push([button("Callback delivery", deliveryMenu(bot, id, credentialDetail(id, index)))])
    rows.push([button("Permissions", edit({ name, kind: item.kind, cancel: self, save: (cmd) => apply(cmd, self) },
      { op: "credentialPolicy", target: target(item), policy: item.policy, bots: refs.map(target), expiresAt: item.expiresAt }))])
    rows.push([
      item.status === "active" ? change("Disable", "Pause this credential?", "disable")
        : change("Enable", "Re-enable this credential on all its bound bots?", "enable"),
      change("Revoke", "Revoke permanently? This cannot be undone.", "revoke"),
    ])
    if (status(item, now) === "active" && refs.length > 0) {
      rows.push([change("Rotate", "Replace the credential when the recipient claims its successor?", "rotate")])
    }
  }
  rows.push([button("Simulate", simulator(item.id, self)), button("Activity", activity({ credentialId: id }))])
  rows.push([back(credentialList())])
  return { text: summary, rows }
})

const activity = Effect.fn("controller.activity")(function* (filter: Omit<HistoryQuery, "limit" | "offset"> = {}, index = 0): Render {
  const registry = yield* Registry
  const history = yield* registry.history({ ...filter, offset: index * pageSize, limit: pageSize + 1 })
  const { bots, credentials } = yield* registry.snapshot()
  const rows = pagination(index, history.length > pageSize, (n) => activity(filter, n))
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
  rows.push([back(filter.botId ? botDetail(filter.botId)
    : filter.credentialId ? credentialDetail(filter.credentialId) : home())])
  return { text: ["Recent activity", ...(lines.length ? lines : ["No requests yet."])].join("\n\n"), rows }
})

const audits = Effect.fn("controller.audits")(function* (index = 0): Render {
  const entries = yield* Registry.use((registry) => registry.audits(index * pageSize, pageSize + 1))
  const lines = entries.slice(0, pageSize).map((entry) =>
    `${timestamp(entry.at)} · ${entry.action}\nAdministrator ${entry.actor} · ${entry.target}`)
  const rows = pagination(index, entries.length > pageSize, audits)
  rows.push([back(home())])
  return { text: ["Audit history", ...(lines.length ? lines : ["No actions yet."])].join("\n\n"), rows }
})
