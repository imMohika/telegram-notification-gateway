import { Clock, Effect } from "effect"
import { defaultMethods, methods, Registry, type AdminCommand, type BotRecord, type CredentialKind, type Policy, type Target } from "../services/contracts.ts"
import {
  back, button, describe, effectivePolicy, pageSize, pagination, pickChat, prompt,
  target, timestamp, validChats, validDays, validNumber, validRate, type Button, type Render, type Step,
} from "./ui.ts"
import { restrictions } from "./restrictions.ts"
import { compare, presets } from "./presets.ts"
import { callbackSummary } from "./callbacks.ts"

type Grant = Extract<AdminCommand, { op: "issue" | "credentialPolicy" }>
type Draft = Grant | Extract<AdminCommand, { op: "botPolicy" }>

interface Editor {
  name: string
  cancel: Step
  save: (command: Draft) => Step
  kind?: CredentialKind
  setup?: "bot" | "consumer"
}

const current = (bot: BotRecord, ref: Target) => bot.id === ref.id && bot.revision === ref.revision

function stale(editor: Editor): Step {
  return Effect.succeed({
    text: "The bot or its permissions changed. Reopen the editor to review the current policy.",
    rows: [[back(editor.cancel)]],
  })
}

function setChats(editor: Editor, draft: Draft, chats: readonly string[]): Step {
  return edit(editor, { ...draft, policy: { ...draft.policy, destinations: "allowlist", chats } })
}

const addChats = Effect.fn("controller.addChats")(function* (
  editor: Editor, draft: Draft, additions: readonly string[],
): Render {
  const ids = new Set(draft.policy.chats)
  let unrestricted = draft.policy.destinations === "any"
  if (draft.op !== "botPolicy" && draft.policy.destinations === "inherit") {
    const { bots } = yield* Registry.use((registry) => registry.snapshot())
    for (const ref of draft.bots) {
      const bot = bots.find((item) => current(item, ref))
      if (!bot) return yield* stale(editor)
      if (bot.policy.destinations === "any") unrestricted = true
      else for (const id of bot.policy.chats) ids.add(id)
    }
  }
  for (const id of additions) ids.add(id)
  const chats = [...ids]
  const cancel = edit(editor, draft)
  if (!validChats(chats)) return {
    text: "The draft is unchanged. A list can hold up to 100 unique numeric IDs. Remove a destination or use Chat IDs to replace the list.",
    rows: [[back(cancel)]],
  }
  const next = setChats(editor, draft, chats)
  if (unrestricted) return {
    text: "This draft currently allows any chat on at least one bot. Restrict it to these IDs?\n\n" + chats.join(", "),
    rows: [[button("Use selected IDs", next)], [back(cancel)]],
  }
  return yield* next
})

function changeChats(editor: Editor, draft: Draft, replace = false, invalid = false): Step {
  const cancel = edit(editor, draft)
  const text = [
    invalid && "Check the IDs. The draft is unchanged.",
    replace ? "Replace all destinations in this draft." : "Add destinations to this draft.",
    "Send up to 100 unique numeric user or chat IDs separated by spaces or commas.",
    !replace && "For a private @username, use Pick users. Telegram supplies the numeric ID.",
    draft.policy.chats.length && "Current IDs · " + draft.policy.chats.join(", "),
    "Send clear to block all destinations in this draft.",
  ].filter(Boolean).join("\n\n")
  return Effect.succeed({
    text,
    rows: [
      ...(replace ? [] : [[button("Pick users", pickUsers(editor, draft)), button("Replace list", changeChats(editor, draft, true))]]),
      [button("Cancel", cancel)],
    ],
    input: (value: string) => {
      if (value === "clear") return setChats(editor, draft, [])
      const chats = value.split(/[\s,]+/)
      if (!validChats(chats)) return changeChats(editor, draft, replace, true)
      return replace ? setChats(editor, draft, chats) : addChats(editor, draft, chats)
    },
  })
}

function pickUsers(editor: Editor, draft: Draft): Step {
  return Effect.succeed({
    text: "Choose up to 10 people in Telegram. Their numeric IDs will be added to the draft. Each person must start the sending bot before it can message them.",
    rows: [],
    picker: { kind: "users", cancel: edit(editor, draft), add: (ids: string[]) => addChats(editor, draft, ids) },
  })
}

function removeChat(editor: Editor, draft: Draft, index = 0): Step {
  return Effect.sync(() => {
    const ids = draft.policy.chats
    const start = index * pageSize
    return {
      text: "Remove one destination from the draft. Removing the last one blocks all sends.",
      rows: [
        ...ids.slice(start, start + pageSize).map((id) =>
          [button("Remove " + id, setChats(editor, draft, ids.filter((entry) => entry !== id)))]),
        ...pagination(index, start + pageSize < ids.length, (page) => removeChat(editor, draft, page)),
        [back(edit(editor, draft))],
      ],
    }
  })
}

function choices(title: string, text: string, cancel: Step, options: [string, string][], input: (value: string) => Step): Step {
  const rows = [
    options.map(([label, value]) => button(label, input(value))),
    [button("Custom", prompt(text, cancel, input)), back(cancel)],
  ]
  return Effect.succeed({ text: title + "\n\n" + text, input, rows, widget: { title, detail: text, rows } })
}

function changeLimit(editor: Editor, draft: Draft): Step {
  return choices("Rate limit · " + draft.policy.limit + " units/min",
    "Choose a limit or enter 1–100000 units per minute. Each album item uses one unit.",
    edit(editor, draft),
    [["10", "10"], ["30", "30"], ["60", "60"], ["120", "120"]],
    (value) => validNumber(value) && validRate(Number(value))
      ? edit(editor, { ...draft, policy: { ...draft.policy, limit: Number(value) } })
      : changeLimit(editor, draft))
}

function changeExpiry(editor: Editor, draft: Grant): Step {
  return choices("Expiry · " + timestamp(draft.expiresAt),
    "Choose a duration or enter 1–3650 days. Choose Never to remove the expiry date.",
    edit(editor, draft),
    [["7 days", "7"], ["30 days", "30"], ["90 days", "90"], ["Never", "never"]],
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
      widget: { title: "Allowed methods", detail: "Draft · Tap to toggle", rows },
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
    widget: {
      title: relay ? "Select relay bots" : "Select a managed bot",
      detail: eligible.length ? "Selected · " + draft.bots.length : "No eligible bots.",
      rows,
    },
    text: eligible.length === 0 ? "No eligible bots. Activate a bot with the required authentication first."
      : relay ? `Select up to 50 active, keyed relay bots. Selected · ${draft.bots.length}`
      : "Choose one active managed bot for this virtual token.",
    rows,
  }
})

const review = Effect.fn("controller.review")(function* (editor: Editor, draft: Draft, index = 0): Render {
  const { bots, credentials } = yield* Registry.use((registry) => registry.snapshot())
  const refs = draft.op === "botPolicy" ? [draft.target] : draft.bots
  const ref = refs[index]
  const bot = ref && bots.find((entry) => current(entry, ref))
  if (!bot || refs.some((ref) => !bots.some((entry) => current(entry, ref)))) return yield* stale(editor)
  const previous = draft.op === "credentialPolicy"
    ? credentials.find((item) => item.id === draft.target.id && item.revision === draft.target.revision)
    : undefined
  if (draft.op === "credentialPolicy" && !previous) return yield* stale(editor)
  const effective = draft.op === "botPolicy" ? draft.policy : effectivePolicy(bot, draft.policy)
  const original = draft.op === "botPolicy" ? bot.policy : previous?.policy
  const removed = previous?.botIds.filter((id) => !refs.some((ref) => ref.id === id)) ?? []
  const rows = pagination(index, index + 1 < refs.length, (n) => review(editor, draft, n))
  const here = review(editor, draft, index)
  if (draft.op !== "botPolicy") rows.push([button("Why these permissions?", sources(bot, draft.policy, here))])
  if (draft.op !== "botPolicy" && draft.policy.destinations === "allowlist") {
    rows.push([button("Draft destinations", Effect.succeed({
      text: "Selected IDs across all bindings\n\n" + (draft.policy.chats.join(", ") || "No destinations"),
      rows: [[back(here)]],
    }))])
  }
  if (original) {
    rows.push([button("Compare changes", Effect.succeed({
      text: [
        compare(original, draft.policy),
        original.destinations !== draft.policy.destinations || original.chats.join() !== draft.policy.chats.join()
          ? "Destination access changes. Check the original and proposed policies." : "Destinations unchanged.",
        JSON.stringify(original.templates) !== JSON.stringify(draft.policy.templates) &&
          "Template definitions change for all consumers using them.",
        previous && draft.op === "credentialPolicy" &&
          `Expiry · ${timestamp(previous.expiresAt)} → ${timestamp(draft.expiresAt)}`,
      ].filter(Boolean).join("\n\n"),
      rows: [[button("Original policy", Effect.succeed({ text: describe(original), rows: [[back(here)]] }))], [back(here)]],
    }))])
  }
  const summary = [
    editor.setup === "consumer" && "Step 5 of 5 · Review and finish",
    `Review · ${editor.name}`,
    `Effective access for @${bot.username} (${index + 1} of ${refs.length})`,
    describe(effective),
    draft.op !== "botPolicy" && draft.policy.destinations === "allowlist" &&
      draft.policy.chats.some((id) => !effective.chats.includes(id)) &&
      "This bot blocks some selected destinations. Check the draft list before confirming.",
    draft.op !== "botPolicy" && `Expires · ${timestamp(draft.expiresAt)}`,
    draft.op !== "botPolicy" && `Limits · bot ${bot.policy.limit}, credential ${draft.policy.limit} units/min. Each album item costs one unit.`,
    draft.op === "botPolicy" && `Affected credentials · ${credentials.filter((credential) => credential.botIds.includes(bot.id)).length}`,
    removed.length && `Removing ${removed.length} bot binding(s) discards their callback destinations and pending events.`,
    effective.destinations === "allowlist" && !effective.chats.length && "No sends are possible without a destination.",
    effective.templateNames?.length === 0 && "No usable templates. This policy blocks every send.",
    effective.methods.some((m) => m === "getUpdates" || m === "answerCallbackQuery" || m === "editMessageReplyMarkup") &&
      (draft.op === "issue" ? "After redemption, configure callback intake, delivery and allowed clickers."
        : yield* callbackSummary(bot, previous?.id)),
    effective.methods.some((m) => m.startsWith("edit")) && "Edits require ownership from the last 30 days and numeric chat IDs.",
    effective.destinations === "any" && "This policy permits every destination the bot can reach.",
    "Confirming applies the draft to all selected bots. Existing access may expand.",
  ].filter(Boolean)
  return {
    text: summary.join("\n\n"),
    rows: [
      ...rows,
      ...(index === refs.length - 1 ? [[button("Confirm", editor.save(draft))]] : []),
      [back(edit(editor, draft)), button("Cancel", editor.cancel)],
    ],
  }
})

export function sources(bot: BotRecord, policy: Policy, cancel: Step): Step {
  const details = (label: string, rules: Policy) => Effect.succeed({
    text: label + "\n\n" + describe(rules),
    rows: [[back(cancel)]],
  })
  return Effect.succeed({
    text: [
      `Permission sources · @${bot.username}`,
      ...methods.map((method) => method + " · " + (!bot.policy.methods.includes(method)
        ? "Blocked by bot" : !policy.methods.includes(method) ? "Blocked by credential" : "Granted by both")),
      `Bot · ${bot.policy.limit} units/min. Credential · ${policy.limit} units/min. Each chat also has a 20-unit send limit.`,
      "Both policies must allow the destination and content. Inherited destinations follow the bot. Owners can change each restriction in its Permissions menu.",
      "Callbacks need intake, delivery and authorized clickers. Check Callback delivery for this binding.",
    ].join("\n"),
    rows: [
      [button("Bot policy", details("Bot policy", bot.policy)), button("Credential policy", details("Credential policy", policy))],
      [back(cancel)],
    ],
  })
}

export function edit(editor: Editor, draft: Draft): Step {
  return Effect.sync(() => {
    const change = (fields: Partial<Policy>) =>
      edit(editor, { ...draft, policy: { ...draft.policy, ...fields } })
    const lines = [
      ...(editor.setup === "bot" ? ["Steps 2–3 of 5 · Destinations and permissions\nPosting rights are unverified. Pick a chat or enter numeric IDs, then choose a preset."] : []),
      ...(editor.setup === "consumer" ? ["Step 4 of 5 · Consumer access\nCheck the label, expiry and limits for this application."] : []),
      `Draft · ${editor.name}`, describe(draft.policy),
      draft.policy.destinations === "inherit" && "Adding destinations copies the current bot lists. Future additions won’t be inherited.",
      "Cancel discards this draft. Saved steps stay in effect.",
    ]
    const rows: Button[][] = [
      [button("Text only", change({ methods: ["getMe", "sendMessage"] })), button("Text + media", change({ methods: defaultMethods })),
        button("Interactive", change({ methods }))],
      [button("Presets", presets(draft.policy, (policy) => edit(editor, { ...draft, policy })))],
      [button("Methods", methodPicker(editor, draft)), button("Chat IDs", changeChats(editor, draft))],
      [button("Any chat", change({ destinations: "any", chats: [] })), button("Rate limit", changeLimit(editor, draft))],
    ]
    if (draft.policy.chats.length < 100) {
      rows.unshift([
        button("Pick a chat", pickChat(edit(editor, draft), (id) => addChats(editor, draft, [id]))),
        button("Pick users", pickUsers(editor, draft)),
      ])
    }
    if (draft.policy.chats.length) rows.splice(1, 0, [button("Remove destination", removeChat(editor, draft))])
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
    const { policy } = draft
    return {
      text: lines.join("\n\n"), rows,
      widget: {
        title: editor.name + " · Draft",
        detail: [
          "Review changes before saving.",
          draft.op !== "botPolicy" && "Expires · " + timestamp(draft.expiresAt),
        ].filter(Boolean).join("\n"),
        metrics: [
          ["Methods", policy.methods.length],
          ["Chats", policy.destinations === "allowlist" ? policy.chats.length : policy.destinations],
          ["Units/min", policy.limit],
        ],
        rows,
      },
    }
  })
}
