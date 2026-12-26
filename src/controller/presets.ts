import { Clock, Effect, Option, Schema } from "effect"
import { SqlClient } from "effect/sql"
import { CredentialLabel, defaultMethods, GatewayError, methods as allMethods, Policy, Registry } from "../services/contracts.ts"
import { describeRules, methodState } from "../services/policy.ts"
import { Actor, protect } from "../services/registry/schema.ts"
import { TemplateNames } from "../services/rules.ts"
import { back, button, confirm, Operator, pageSize, pagination, prompt, timestamp, validLabel, type Render, type Step } from "./ui.ts"

// A portable preset never includes destinations, bot template bodies or bindings.
const { methods, deniedMethods, limit, topics, mediaTypes, maxUploadBytes, allowFormatting, templateNames } = Policy.fields
const Portable = Schema.Struct({ methods, deniedMethods, limit, topics, mediaTypes, maxUploadBytes, allowFormatting, templateNames })
type Portable = typeof Portable.Type
const portable = Schema.decodeUnknownSync(Portable)
const Revisions = Schema.Array(Schema.Struct({
  name: CredentialLabel, revision: Schema.Int, actor: Actor, createdAt: Schema.Int,
  policy: Schema.fromJsonString(Portable),
}))
type Revision = typeof Revisions.Type[number]
type Update = (policy: Policy) => Step

const invalid = () => new GatewayError({ kind: "Conflict" })
const owner = Effect.gen(function* () {
  const actor = yield* Operator
  const member = yield* (yield* Registry).member(actor)
  if (member?.role !== "owner") return yield* new GatewayError({ kind: "Forbidden" })
  return actor
})
const database = Effect.gen(function* () {
  const service = yield* Effect.serviceOption(SqlClient.SqlClient)
  if (Option.isNone(service)) return yield* new GatewayError({ kind: "Unavailable" })
  return service.value
})

/** An omitted name selects the latest revision of each preset. */
const revisions = Effect.fn("controller.presetHistory")(function* (name: string | null, index: number) {
  yield* owner
  const sql = yield* database
  return yield* sql`SELECT * FROM permission_presets p
    WHERE ${name === null
      ? sql`p.revision = (SELECT max(revision) FROM permission_presets WHERE name = p.name)`
      : sql`p.name = ${name}`}
    ORDER BY name, revision DESC LIMIT ${pageSize + 1} OFFSET ${index * pageSize}`
    .pipe(Effect.flatMap(Schema.decodeUnknownEffect(Revisions)), protect)
})

const save = Effect.fn("controller.savePreset")(function* (
  name: string, previous: number, policy: Portable, cancel: Step,
): Render {
  const sql = yield* database
  const registry = yield* Registry
  const actor = yield* Operator
  const revision = previous + 1
  yield* sql.withTransaction(Effect.gen(function* () {
    if ((yield* registry.member(actor))?.role !== "owner") return yield* new GatewayError({ kind: "Forbidden" })
    const now = yield* Clock.currentTimeMillis
    const saved = yield* sql`INSERT INTO permission_presets (name, revision, actor, createdAt, policy)
      SELECT ${name}, ${revision}, ${actor}, ${now}, ${JSON.stringify(policy)}
      WHERE (SELECT coalesce(max(revision), 0) FROM permission_presets WHERE name = ${name}) = ${previous}
      RETURNING revision`
    if (!saved.length) return yield* invalid()
    yield* sql`INSERT INTO audit (at, actor, action, target, changes)
      VALUES (${now}, ${actor}, 'preset.save', ${name}, ${JSON.stringify({ revision })})`
  })).pipe(protect)
  return {
    text: `Saved ${name} · v${revision}. Existing grants are unchanged.`,
    rows: [[back(cancel)]],
  }
})

const names = (values: readonly string[]) => values.join(", ") || "None"
function summarize(policy: Portable) {
  return [
    (policy.deniedMethods ? "Explicit allows · " : "Methods · ") + names(policy.methods),
    ...(policy.deniedMethods ? ["Inherit unlisted methods", "Deny · " + names(policy.deniedMethods)] : []),
    policy.limit === "inherit" ? "Limit · Inherit" : "Limit · " + policy.limit + " units/min",
    ...describeRules({ ...policy, destinations: "inherit", chats: [] }),
  ]
}

export function compare(before: Portable, after: Portable) {
  const original = summarize(before).slice(1)
  const updated = summarize(after).slice(1)
  const changes = allMethods.filter((method) => methodState(before, method) !== methodState(after, method))
  const methodChanges = before.deniedMethods || after.deniedMethods
    ? changes.map((method) => method + " · " + methodState(before, method) + " → " + methodState(after, method))
    : [
      "Added methods · " + names(after.methods.filter((method) => !before.methods.includes(method))),
      "Removed methods · " + names(before.methods.filter((method) => !after.methods.includes(method))),
      "Unchanged methods · " + names(after.methods.filter((method) => before.methods.includes(method))),
    ]
  return [
    ...methodChanges,
    ...original.filter((line) => !updated.includes(line)).map((line) => "Removed · " + line),
    ...updated.map((line) => (original.includes(line) ? "Unchanged · " : "Added · ") + line),
  ].join("\n")
}

const prepareSave = Effect.fn("controller.reviewPreset")(function* (name: string, value: Portable, cancel: Step): Render {
  if (!validLabel(name)) return {
    text: "Invalid preset name. Choose a short label without secrets.",
    rows: [[back(cancel)]],
  }
  const [previous] = yield* revisions(name, 0)
  return yield* confirm([
    `Save ${name} · v${(previous?.revision ?? 0) + 1}?`,
    previous ? compare(previous.policy, value) : summarize(value).join("\n"),
    "This creates a reusable snapshot. Existing grants are unchanged. Destinations, expiry, template definitions and networks stay with the target.",
  ].join("\n\n"), save(name, previous?.revision ?? 0, value, cancel), cancel)
})

function preview(
  title: string, policy: Policy, next: Portable, update: Update, cancel: Step, history?: Step,
): Step {
  const { destinations, chats, templates } = policy
  const result = { ...next, destinations, chats, ...(templates && { templates }) }
  return Effect.succeed({
    text: [
      title, compare(portable(policy), next),
      "Destinations, bindings, expiry, template definitions and networks stay unchanged.",
      "Only the draft will change. Review the effective access before saving.",
    ].join("\n\n"),
    rows: [
      [button("Apply to draft", update(result))],
      ...(history ? [[button("History", history)]] : []),
      [back(cancel)],
    ],
  })
}

const saved = Effect.fn("controller.savedPresets")(function* (
  policy: Policy, update: Update, cancel: Step, name: string | null = null, index = 0,
): Render {
  const entries = yield* revisions(name, index)
  const here = saved(policy, update, cancel, name, index)
  const rows = entries.slice(0, pageSize).map((entry: Revision) => {
    const title = entry.name + " · v" + entry.revision
    const heading = title + "\nOwner " + entry.actor + " · " + timestamp(entry.createdAt)
    return [button(title, preview(heading, policy, entry.policy, update, here,
      name === null ? saved(policy, update, here, entry.name) : undefined))]
  })
  rows.push(...pagination(index, entries.length > pageSize, (n) => saved(policy, update, cancel, name, n)))
  rows.push([back(cancel)])
  return {
    text: entries.length ? (name === null ? "Saved presets" : "History · " + name) + "\n\nSelect a revision to compare it with your draft."
      : "No saved presets. Choose Save as preset in Presets to keep this draft’s rules.",
    rows,
  }
})

const validNames = Schema.is(TemplateNames)
const textMethods = ["getMe", "sendMessage"] as const
const builtins = [
  ["Text notifications", textMethods],
  ["Notifications + media", defaultMethods],
  ["Interactive messages", [...textMethods, "editMessageText", "editMessageReplyMarkup", "getUpdates", "answerCallbackQuery"]],
] as const

export const presets = Effect.fn("controller.presets")(function* (policy: Policy, update: Update): Render {
  yield* owner
  const cancel = update(policy)
  const here = presets(policy, update)
  const value = portable(policy)
  const { deniedMethods: _, ...fixed } = value
  const rows = builtins.map(([label, methods]) => [
    button(label, preview(label, policy, { ...fixed, methods }, update, here)),
  ])
  rows.push([button("Template-only messages", prompt(
    "Send up to eight approved template names, separated by spaces. Missing definitions block sending. Free text and custom buttons will be blocked.",
    here, (input) => {
      const templateNames = input.split(/[\s,]+/)
      return validNames(templateNames) ? preview("Template-only messages", policy,
        { ...fixed, methods: textMethods, templateNames }, update, here)
        : Effect.succeed({ text: "Invalid template names. Your draft is unchanged.", rows: [[back(here)]] })
    },
  ))])
  rows.push([button("Custom permissions", cancel)])
  if (Option.isSome(yield* Effect.serviceOption(SqlClient.SqlClient))) {
    rows.push([button("Saved presets", saved(policy, update, here)), button("Save as preset", prompt(
      "Send a preset name (1–48 characters). Reuse a name to compare and save a new revision. Never send secrets.",
      here, (name) => prepareSave(name, value, here),
    ))])
  }
  rows.push([back(cancel)])
  return {
    text: "Permission presets\n\nBuilt-ins replace the method list and keep content limits. Template-only also sets the allowed names. Interactive messages require separate callback setup.",
    rows,
  }
})
