import { Clock, Effect } from "effect"
import { methods, Registry, type AdminCommand, type BotRecord, type CredentialKind, type Policy, type Target } from "../services/contracts.ts"
import {
  back, button, describe, effectivePolicy, pageSize, pagination, pickChat, prompt,
  target, timestamp, validChats, validDays, validNumber, validRate, type Button, type Render, type Step,
} from "./ui.ts"
import { restrictions } from "./restrictions.ts"

type Grant = Extract<AdminCommand, { op: "issue" | "credentialPolicy" }>
type Draft = Grant | Extract<AdminCommand, { op: "botPolicy" }>

interface Editor {
  name: string
  cancel: Step
  save: (command: Draft) => Step
  kind?: CredentialKind
}

const current = (bot: BotRecord, ref: Target) => bot.id === ref.id && bot.revision === ref.revision

function stale(editor: Editor): Step {
  return Effect.succeed({
    text: "The bot or its permissions changed. Reopen the editor to review the current policy.",
    rows: [[back(editor.cancel)]],
  })
}

function changeChats(editor: Editor, draft: Draft): Step {
  return prompt(
    "Send up to 100 numeric Telegram chat IDs, separated by spaces or commas. Send clear to block all sends.",
    edit(editor, draft),
    (text) => {
      const chats = text === "clear" ? [] : text.split(/[\s,]+/)
      if (!validChats(chats)) return changeChats(editor, draft)
      return edit(editor, { ...draft, policy: { ...draft.policy, destinations: "allowlist", chats } })
    },
  )
}

function changeLimit(editor: Editor, draft: Draft): Step {
  return prompt("Send the per-minute limit in units, from 1 to 100000. Each album item uses one unit.",
    edit(editor, draft),
    (value) => validNumber(value) && validRate(Number(value))
      ? edit(editor, { ...draft, policy: { ...draft.policy, limit: Number(value) } })
      : changeLimit(editor, draft))
}

function changeExpiry(editor: Editor, draft: Grant): Step {
  return prompt("Send the number of days until expiry (1 to 3650), or never to remove expiry.",
    edit(editor, draft),
    (value) => Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis
      if (value === "never") return yield* edit(editor, { ...draft, expiresAt: null })
      if (!validNumber(value) || !validDays(Number(value))) return yield* changeExpiry(editor, draft)
      return yield* edit(editor, { ...draft, expiresAt: now + Number(value) * 86_400_000 })
    }))
}

function methodPicker(editor: Editor, draft: Draft): Step {
  return Effect.sync(() => {
    const rows = methods.map((method) => {
      const enabled = draft.policy.methods.includes(method)
      const policy = {
        ...draft.policy,
        methods: enabled
          ? draft.policy.methods.filter((entry) => entry !== method)
          : [...draft.policy.methods, method],
      }
      return [button(`${enabled ? "✓ " : ""}${method}`, methodPicker(editor, { ...draft, policy }))]
    })
    rows.push([back(edit(editor, draft))])
    return {
      text: "Allowed methods\n\nClients may need getMe to start. Edits require ownership and a numeric chat ID. Enable callback delivery separately.",
      rows,
    }
  })
}

export const bindings = Effect.fn("controller.bindings")(function* (editor: Editor, draft: Grant, index = 0): Render {
  const { bots } = yield* Registry.use((registry) => registry.snapshot())
  const relay = editor.kind === "relay"
  const eligible = bots.filter((bot) => bot.status === "active" &&
    (relay ? bot.mode === "relay" && bot.relayAuth === "key_required" : bot.mode === "managed"))
  const start = index * pageSize
  const rows = eligible.slice(start, start + pageSize).map((bot) => {
    const selected = draft.bots.some((ref) => ref.id === bot.id)
    const refs = !relay ? [target(bot)] : selected
      ? draft.bots.filter((ref) => ref.id !== bot.id) : [...draft.bots, target(bot)]
    const next = { ...draft, bots: refs }
    return [button(`${selected ? "✓ " : ""}@${bot.username}`, relay ? bindings(editor, next, index) : edit(editor, next))]
  })
  rows.push(...pagination(index, start + pageSize < eligible.length, (n) => bindings(editor, draft, n)))
  if (relay && draft.bots.length > 0 && draft.bots.length <= 50) {
    rows.push([button("Continue", edit(editor, draft)), button("Clear selection", bindings(editor, { ...draft, bots: [] }))])
  } else if (relay && draft.bots.length > 50) {
    rows.push([button("Clear selection", bindings(editor, { ...draft, bots: [] }))])
  }
  rows.push([button("Cancel", editor.cancel)])
  return {
    text: eligible.length === 0 ? "No eligible bots. Activate a bot with the required authentication first."
      : relay ? `Select up to 50 active, keyed relay bots. Selected · ${draft.bots.length}`
      : "Choose one active managed bot for this virtual token.",
    rows,
  }
})

const review = Effect.fn("controller.review")(function* (editor: Editor, draft: Draft, index = 0): Render {
  const { bots } = yield* Registry.use((registry) => registry.snapshot())
  const refs = draft.op === "botPolicy" ? [draft.target] : draft.bots
  const ref = refs[index]
  const bot = ref && bots.find((entry) => current(entry, ref))
  if (!bot) return yield* stale(editor)
  const effective = draft.op === "botPolicy" ? draft.policy : effectivePolicy(bot, draft.policy)
  const summary = [
    `Review · ${editor.name}`,
    `Effective access for @${bot.username} (${index + 1} of ${refs.length})`,
    describe(effective),
    draft.op !== "botPolicy" && `Expires · ${timestamp(draft.expiresAt)}`,
    effective.methods.some((m) => m.startsWith("edit")) && "Edits require ownership from the last 30 days and numeric chat IDs.",
    effective.destinations === "any" && "This policy permits every destination the bot can reach.",
    "Confirming applies the draft to all selected bots. Existing access may expand.",
  ].filter(Boolean)
  return {
    text: summary.join("\n\n"),
    rows: [
      ...pagination(index, index + 1 < refs.length, (n) => review(editor, draft, n)),
      [button("Confirm", editor.save(draft))],
      [back(edit(editor, draft)), button("Cancel", editor.cancel)],
    ],
  }
})

export function edit(editor: Editor, draft: Draft): Step {
  return Effect.sync(() => {
    const change = (fields: Partial<Policy>) =>
      edit(editor, { ...draft, policy: { ...draft.policy, ...fields } })
    const lines = [`Draft · ${editor.name}`, describe(draft.policy)]
    const rows: Button[][] = [
      [button("Methods", methodPicker(editor, draft)), button("Chat IDs", changeChats(editor, draft))],
      [button("Any chat", change({ destinations: "any", chats: [] })), button("Rate limit", changeLimit(editor, draft))],
    ]
    if (draft.policy.chats.length < 100) {
      rows.push([button("Pick a chat", pickChat(edit(editor, draft), (id) => change({
        destinations: "allowlist", chats: [...new Set([...draft.policy.chats, id])],
      })))])
    }
    rows.push([button("Content rules", restrictions(draft.policy, draft.op === "botPolicy",
      (policy) => edit(editor, { ...draft, policy })))])
    if (draft.op !== "botPolicy") {
      lines.push(`Bindings · ${draft.bots.length}\nExpires · ${timestamp(draft.expiresAt)}`)
      lines.push("The bot policy caps every grant. Review the effective access before saving.")
      rows.push([
        button("Inherit chats", change({ destinations: "inherit", chats: [] })),
        button("Expiry", changeExpiry(editor, draft)),
      ])
      if (editor.kind === "relay" || draft.op === "issue") rows.push([button("Bindings", bindings(editor, draft))])
    }
    if (draft.op === "botPolicy" || draft.bots.length > 0) {
      rows.push([button("Review changes", review(editor, draft))])
    }
    rows.push([button("Cancel", editor.cancel)])
    return { text: lines.join("\n\n"), rows }
  })
}
