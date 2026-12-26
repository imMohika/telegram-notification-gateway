import { Effect, Schema } from "effect"
import type { Policy } from "../services/contracts.ts"
import { describeRules } from "../services/policy.ts"
import { mediaTypes, Templates, TemplateNames, Topics, UploadBytes } from "../services/rules.ts"
import { back, button, prompt, validNumber, type Button, type Step } from "./ui.ts"

type Update = (policy: Policy) => Step
const validTopics = Schema.is(Topics)
const validTemplates = Schema.is(Templates)
const validNames = Schema.is(TemplateNames)
const validBytes = Schema.is(UploadBytes)
const split = (input: string) => input.split(/[\s,]+/)

function attachments(policy: Policy, done: Update): Step {
  return Effect.sync(() => {
    const selected = policy.mediaTypes ?? mediaTypes
    const rows = mediaTypes.map((kind) => {
      const enabled = selected.includes(kind)
      const next = enabled ? selected.filter((entry) => entry !== kind) : [...selected, kind]
      return [button((enabled ? "✓ " : "") + kind, attachments({ ...policy, mediaTypes: next }, done))]
    })
    const { mediaTypes: _, ...unrestricted } = policy
    rows.push([button("Clear attachment restrictions", done(unrestricted))], [back(done(policy))])
    const detail = "The gateway checks every album item. A thumbnail counts as a photo."
    return { text: "Allowed media types\n\n" + detail, rows, widget: { title: "Allowed media types", detail, rows } }
  })
}

function templates(policy: Policy, done: Update): Step {
  return Effect.sync(() => {
    const list = policy.templates ?? []
    const here = templates(policy, done)
    const rows = list.map(({ name, text }) => [
      button(name, Effect.succeed({
        text: "Template · " + name + "\n\n" + text,
        rows: [[button("Remove from draft", templates({
          ...policy, templates: list.filter((item) => item.name !== name),
        }, done)), back(here)]],
      })),
    ])
    rows.push([button("Add or replace", prompt(
      "Send the name, a space, then plain text. Wrap variables in double braces. Use up to 1024 characters and 16 distinct variables. Never include credentials.\n\nExample\nbackup Backup for {{host}} finished.",
      here, (input) => {
        const match = /^(\S+)\s+([\s\S]+)$/.exec(input)
        const definitions = match && [
          ...list.filter(({ name }) => name !== match[1]), { name: match[1], text: match[2] },
        ]
        return validTemplates(definitions)
          ? templates({ ...policy, templates: definitions }, done)
          : Effect.succeed({
            text: "Invalid template. Check the name, variables, text length and eight-template limit.",
            rows: [[back(here)]],
          })
      },
    ))])
    rows.push([back(done(policy))])
    return {
      text: "Bot templates · " + list.length + "/8\n\nChoose a name to inspect it. Reusing a name changes the text for every grant that uses it.",
      rows,
    }
  })
}

export function restrictions(policy: Policy, bot: boolean, finish: Update): Step {
  return Effect.sync(() => {
    const next: Update = (value) => restrictions(value, bot, finish)
    const here = next(policy)
    const change = (patch: Partial<Policy>) => next({ ...policy, ...patch })
    const reset = (key: "topics" | "maxUploadBytes" | "templateNames" | "allowFormatting") => {
      const updated = { ...policy }
      delete updated[key]
      return next(updated)
    }
    const invalid = Effect.succeed({ text: "Invalid value. The draft is unchanged.", rows: [[back(here)]] })
    const rows: Button[][] = [
      [button("Topics", prompt(
        "Send up to 16 chat:topic pairs separated by spaces, for example -100123:42. Send all to clear the topic restriction. This setting also blocks replies.",
        here, (value) => {
          if (value === "all") return reset("topics")
          const topics = split(value)
          return validTopics(topics) ? change({ topics }) : invalid
        },
      )), button("Attachments", attachments(policy, next))],
      [button("Upload limit", prompt(
        "Send a total byte limit from 1 to 67108864. This blocks remote media and Telegram file IDs. Send clear to remove this limit.",
        here, (value) => value === "clear" ? reset("maxUploadBytes")
          : validNumber(value) && validBytes(Number(value)) ? change({ maxUploadBytes: Number(value) }) : invalid,
      ))],
      bot ? [button(policy.allowFormatting === false ? "Permit formatting" : "Block formatting",
        change({ allowFormatting: policy.allowFormatting === false }))] : [
        button("Permit formatting", change({ allowFormatting: true })),
        button("Block formatting", change({ allowFormatting: false })),
      ],
      [button("Template access", prompt(
        "Send up to eight names separated by spaces. This blocks free text, edits and media. Send a single dash (-) to remove this restriction. The bot must define each template.",
        here, (input) => {
          if (input === "-") return reset("templateNames")
          const templateNames = split(input)
          return validNames(templateNames) ? change({ templateNames }) : invalid
        },
      ))],
    ]
    if (!bot) rows.push([button("Inherit formatting", reset("allowFormatting"))])
    const formatting = !bot && policy.allowFormatting === undefined ? "Formatting inherited"
      : policy.allowFormatting === false ? "Plain text only" : bot ? "Formatting allowed" : "Formatting allowed if the bot permits it"
    if (bot) rows.push([button("Define templates", templates(policy, next))])
    rows.push([back(finish(policy))])
    return {
      text: ["Content rules", ...(policy.allowFormatting === false ? [] : [formatting]),
        ...describeRules(policy), "These changes stay in the draft until you confirm the policy."].join("\n\n"),
      widget: {
        title: "Content rules · Draft",
        detail: [
          formatting,
          policy.maxUploadBytes && "Upload limit · " + policy.maxUploadBytes + " bytes",
        ].filter(Boolean).join("\n"),
        rows,
      },
      rows,
    }
  })
}
