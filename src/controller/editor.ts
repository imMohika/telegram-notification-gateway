import { Clock, Effect } from "effect"
import { defaultMethods, methods, Registry, type AdminCommand, type BotRecord, type CredentialKind, type Policy, type Target } from "../services/contracts.ts"
import {
  back, button, describe, effectivePolicy, pageSize, pagination, pickChat, prompt,
  target, timestamp, validChats, validDays, validNumber, validRate, type Button, type Render, type Step,
} from "./ui.ts"
import { inheritedPolicy, methodState, setMethod } from "../services/policy.ts"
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
  panel?: "app" | "recipients" | "capabilities" | "custom" | "overview"
  names?: ReadonlyMap<string, string>
}

const followsBot = (policy: Policy) =>
  policy.limit === "inherit" && policy.destinations === "inherit" && policy.deniedMethods?.length === 0 &&
  !policy.methods.length && policy.allowFormatting === undefined && !policy.topics && !policy.mediaTypes &&
  !policy.maxUploadBytes && !policy.templateNames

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
  editor: Editor, draft: Draft, additions: readonly string[], names?: ReadonlyMap<string, string>,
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
  const next = setChats(names ? { ...editor, names: new Map([...(editor.names ?? []), ...names]) } : editor, draft, chats)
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
    picker: { kind: "users", cancel: edit(editor, draft), add: (ids: string[], names: ReadonlyMap<string, string>) => addChats(editor, draft, ids, names) },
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
  const options: [string, string][] = [["10", "10"], ["30", "30"], ["60", "60"], ["120", "120"]]
  if (draft.op !== "botPolicy") options.push(["Inherit", "inherit"])
  return choices("Rate limit · " + (draft.policy.limit === "inherit" ? "Inherit" : draft.policy.limit + " units/min"),
    "Choose a limit or enter 1–100000 units per minute. Each album item uses one unit.",
    edit(editor, draft),
    options,
    (value) => value === "inherit" && draft.op !== "botPolicy"
      ? edit(editor, { ...draft, policy: { ...draft.policy, limit: "inherit" } })
      : validNumber(value) && validRate(Number(value))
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
      if (draft.op !== "botPolicy") {
        const state = methodState(draft.policy, method)
        const choose = (value: typeof state) =>
          methodPicker(editor, { ...draft, policy: setMethod(draft.policy, method, value) })
        return [button(method + " · " + state, Effect.succeed({
          text: method + "\n\nInherit follows each bot. Allow still requires bot approval. Deny always blocks the method.",
          rows: [[button("Inherit", choose("inherit")), button("Allow", choose("allow")), button("Deny", choose("deny"))],
            [back(methodPicker(editor, draft))]],
        }))]
      }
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
      widget: { title: "Allowed methods", detail: "Draft · Select a method", rows },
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
  const linked = editor.setup === "consumer" && followsBot(draft.policy)
  const summary = [
    editor.setup === "consumer" && "4 of 4 · Review app access",
    `Review · ${editor.name}`,
    editor.setup === "bot" && "3 of 4 · Save bot permissions",
    `Effective access for @${bot.username} (${index + 1} of ${refs.length})`,
    describe(effective),
    editor.names?.size && effective.chats.length && "Selected recipients\n" + recipients(editor, effective),
    linked && "This app follows the bot’s current and future permissions and shares its rate limit.",
    !linked && draft.op !== "botPolicy" && "App policy\n" + describe(draft.policy) +
      (draft.policy.allowFormatting === undefined ? "\nFormatting inherited" :
        draft.policy.allowFormatting ? "\nFormatting allowed within bot policy" : ""),
    !linked && draft.policy.destinations === "inherit" && "Recipient changes on the bot will also apply to this app.",
    draft.op !== "botPolicy" && draft.policy.destinations === "allowlist" &&
      draft.policy.chats.some((id) => !effective.chats.includes(id)) &&
      "This bot blocks some selected destinations. Check the draft list before confirming.",
    draft.op !== "botPolicy" && `Expires · ${timestamp(draft.expiresAt)}`,
    !linked && draft.op !== "botPolicy" && draft.policy.deniedMethods !== undefined &&
      "Unlisted methods follow each bot, including future changes. Explicit allows still require bot approval.",
    !linked && draft.op !== "botPolicy" && draft.policy.limit === "inherit" && "The bot’s shared rate limit applies without an extra credential cap.",
    draft.op !== "botPolicy" && draft.policy.limit !== "inherit" && `Limits · bot ${bot.policy.limit}, credential ${draft.policy.limit} units/min. Each album item costs one unit.`,
    draft.op === "botPolicy" && !editor.setup && `Affected credentials · ${credentials.filter((credential) => credential.botIds.includes(bot.id)).length}`,
    removed.length && `Removing ${removed.length} bot binding(s) discards their callback destinations and pending events.`,
    effective.destinations === "allowlist" && !effective.chats.length && "No sends are possible without a destination.",
    effective.templateNames?.length === 0 && "No usable templates. This policy blocks every send.",
    effective.methods.some((m) => m === "getUpdates" || m === "answerCallbackQuery" || m === "editMessageReplyMarkup") &&
      (draft.op === "issue" ? "After redemption, configure callback intake, delivery and allowed clickers."
        : yield* callbackSummary(bot, previous?.id)),
    effective.methods.some((m) => m.startsWith("edit")) && "Edits require ownership from the last 30 days and numeric chat IDs.",
    effective.destinations === "any" && "This policy permits every destination the bot can reach.",
    draft.op === "issue" ? "Confirm to create a one-time link. Access starts when the key is claimed."
      : "Confirm to save these changes. Existing access may expand.",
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
        ? "Blocked by bot" : methodState(policy, method) === "deny" ? "Blocked by credential"
        : method === "sendRichMessage" && bot.policy.allowFormatting === false ? "Formatting blocked by bot"
        : method === "sendRichMessage" && policy.allowFormatting === false ? "Formatting blocked by credential"
        : methodState(policy, method) === "inherit" ? "Inherited from bot" : "Granted by both")),
      `Bot · ${bot.policy.limit} units/min. Credential · ${policy.limit === "inherit" ? "inherited" : policy.limit + " units/min"}. Each chat also has a 20-unit send limit.`,
      "Both policies must allow the destination and content. Inherited destinations follow the bot. Owners can change each restriction in its Permissions menu.",
      "Callbacks need intake, delivery and authorized clickers. Check Callback delivery for this binding.",
    ].join("\n"),
    rows: [
      [button("Bot policy", details("Bot policy", bot.policy)), button("Credential policy", details("Credential policy", policy))],
      [back(cancel)],
    ],
  })
}

const textOnly = ["getMe", "sendMessage"] as const
const sameMethods = (policy: Policy, list: Policy["methods"]) =>
  list.length === policy.methods.length && list.every((method) => policy.methods.includes(method))

function recipients(editor: Editor, policy: Policy) {
  if (policy.destinations === "inherit") return "Inherit bot destinations"
  if (policy.destinations === "any") return "Any chat"
  if (!policy.chats.length) return "No destinations"
  const labels = policy.chats.map((id) => {
    // Shared names are display hints for this draft. IDs remain authoritative.
    const name = editor.names?.get(id)?.replace(/[\p{Cc}\p{Cf}]/gu, " ").trim()
    return name ? Array.from(name).slice(0, 40).join("") + " · " + id : id
  })
  return labels.join(editor.names?.size ? "\n" : ", ")
}

export function edit(editor: Editor, draft: Draft): Step {
  return Effect.sync(() => {
    const { policy } = draft
    const panel = editor.panel ?? "overview"
    const setup = editor.setup === "bot"
    const go = (panel: NonNullable<Editor["panel"]>) => edit({ ...editor, panel }, draft)
    const change = (fields: Partial<Policy>) =>
      edit(editor, { ...draft, policy: { ...policy, ...fields } })
    const { deniedMethods, ...fixed } = policy
    const fixedMethods = (methods: Policy["methods"]) => edit(editor, { ...draft, policy: { ...fixed, methods } })
    const presetsRow = [
      button("Text only", fixedMethods(textOnly)),
      button("Text + media", fixedMethods(defaultMethods)),
      button("Interactive", fixedMethods(methods)),
    ]
    const capabilities = deniedMethods ? (deniedMethods.length || policy.methods.length ? "Method exceptions" : "Inherit methods")
      : sameMethods(policy, textOnly) ? "Text only" : sameMethods(policy, defaultMethods)
      ? "Text + media" : sameMethods(policy, methods) ? "Interactive" : "Custom"
    const rules = button("Content rules", restrictions(policy, draft.op === "botPolicy",
      (policy) => edit(editor, { ...draft, policy })))
    const rate = button("Rate limit", changeLimit(editor, draft))
    const actions = button("Methods", methodPicker(editor, draft))
    const canReview = draft.op === "botPolicy" || draft.bots.length > 0
    const reviewButton = button("Review changes", review(editor, draft))
    const rows: Button[][] = []
    const lines: string[] = []
    const exit = button("Cancel", editor.cancel)
    const list = policy.destinations === "allowlist"
    const count = list ? policy.chats.length : policy.destinations
    if (panel === "app" && draft.op === "issue") {
      lines.push("4 of 4 · Connect " + editor.name,
        followsBot(policy)
          ? "This app will follow the bot’s permissions, including future changes. You can narrow access before you connect it."
          : "Review what this app can send and who can receive it. The bot’s restrictions always apply.",
        "Expires · " + timestamp(draft.expiresAt))
      rows.push([reviewButton], [button("Expiry", changeExpiry(editor, draft)), button("Edit access", go("overview"))], [exit])
    } else if (panel === "recipients") {
      lines.push((setup ? "2 of 4 · Choose recipients" : "Recipients") + " · " + editor.name,
        "Destinations · " + recipients(editor, policy))
      if (policy.destinations === "inherit") lines.push("Adding a recipient copies the current bot lists. Future additions won’t be inherited.")
      else if (list && !count) lines.push("Add a person, group or channel. Each person must start the bot. Groups and channels must allow it to post.")
      else if (list) lines.push(`${count} of 100 selected. Picking another keeps the others.`)
      if (policy.chats.length < 100) rows.push([
        button("Pick users", pickUsers(editor, draft)),
        button("Pick a chat", pickChat(edit(editor, draft), (id, name) =>
          addChats(editor, draft, [id], name ? new Map([[id, name]]) : undefined))),
      ])
      rows.push([button("Chat IDs", changeChats(editor, draft)),
        ...(policy.chats.length ? [button("Remove destination", removeChat(editor, draft))] : [])])
      const modes = [button("Any chat", change({ destinations: "any", chats: [] }))]
      if (draft.op !== "botPolicy") modes.push(button("Inherit chats", change({ destinations: "inherit", chats: [] })))
      rows.push([button("Other options", Effect.succeed({
        text: "Any chat allows every recipient the bot can reach. An app still follows its bot’s restrictions.",
        rows: [modes, [back(edit(editor, draft))]],
      }))])
      if (setup) {
        if (!list || count) rows.push([button("Continue", go("capabilities"))])
      } else {
        rows.push([button("More permissions", go("overview")), ...(canReview ? [reviewButton] : [])])
      }
      rows.push([exit])
    } else if (panel === "capabilities") {
      lines.push((setup ? "3 of 4 · Choose what to send" : "What can this app send?") + "\n" + editor.name,
        "Text only · Messages and connection checks\nText + media · Also photos, documents, albums and rich messages\nInteractive · Also edits and button responses",
        "Selected · " + capabilities)
      if (capabilities === "Interactive") lines.push("Set up button delivery separately under Callbacks.")
      if (draft.op !== "botPolicy") {
        lines.push("Choose Methods for individual exceptions. A preset blocks unlisted methods.")
        rows.push([button("Inherit methods", change({ methods: [], deniedMethods: [] })), actions])
      }
      for (const option of presetsRow) rows.push([{ ...option, text: (option.text === capabilities ? "✓ " : "") + option.text }])
      rows.push([button("Customize", go("custom")), ...(canReview ? [reviewButton] : [])],
        [back(go(setup ? "recipients" : "overview")), exit])
    } else if (panel === "custom") {
      lines.push("Advanced permissions · " + editor.name, describe(policy))
      rows.push([actions, rate], [button("Presets", presets(policy, (next) =>
        draft.op === "botPolicy" && (next.limit === "inherit" || next.deniedMethods !== undefined)
          ? Effect.succeed({ text: "This preset inherits bot permissions. Apply it to an app.", rows: [[back(edit(editor, draft))]] })
          : edit(editor, { ...draft, policy: next }))), rules])
      if (draft.op !== "botPolicy" && (editor.kind === "relay" || draft.op === "issue")) {
        rows.push([button("Connected bots", bindings(editor, draft))])
      }
      rows.push([back(go(setup ? "capabilities" : "overview")), ...(canReview ? [reviewButton] : [])])
    } else {
      lines.push(editor.setup === "consumer" ? "4 of 4 · App access" : "Permissions", editor.name,
        "Recipients · " + recipients(editor, policy), `Access · ${capabilities}\nLimit · ${policy.limit === "inherit" ? "Inherit" : policy.limit + " units/min"}`)
      if (draft.op !== "botPolicy") {
        lines.push("Each bot sets the maximum access. Inherited permissions follow future bot changes.", "Expires · " + timestamp(draft.expiresAt))
        if (!followsBot(policy)) {
          lines.push("Choose Inherit bot permissions to clear method, recipient, content and rate exceptions. Expiry and networks stay unchanged.")
          rows.push([button("Inherit bot permissions", edit(editor, { ...draft, policy: inheritedPolicy }))])
        }
      }
      rows.push([button("Recipients", go("recipients")), button("What to send", go("capabilities"))],
        [rules, button("Customize", go("custom"))])
      if (draft.op !== "botPolicy") rows.push([button("Expiry", changeExpiry(editor, draft))])
      rows.push([...(canReview ? [reviewButton] : []), editor.setup === "consumer" ? back(go("app")) : exit])
    }
    const widgetRows = panel === "overview" ? [presetsRow, [actions, rate], ...rows] : rows
    return {
      text: [...lines, "Draft only. Cancel discards unsaved changes."].join("\n\n"),
      rows,
      ...(panel === "overview" && { widgetButton: "Widget view" }),
      widget: {
        title: editor.name + " · Draft",
        detail: capabilities + " · Review before saving.",
        metrics: [["Methods", deniedMethods ? capabilities : policy.methods.length], ["Recipients", count], ["Units/min", policy.limit]],
        rows: widgetRows,
      },
    }
  })
}
