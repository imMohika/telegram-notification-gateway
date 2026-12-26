import { expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Effect } from "effect"
import { SqlClient } from "effect/sql"
import { presets } from "../src/controller/presets.ts"
import { Operator, type Page, type Step } from "../src/controller/ui.ts"
import { Registry, Settings, type Policy } from "../src/services/contracts.ts"
import { evaluatePolicy } from "../src/services/policy.ts"
import { preparePayload } from "../src/telegram/payload.ts"
import { actor, approve, issue, rejects, run, secret, syntheticSettings, target } from "./registry.fixture.ts"

const base: Policy = {
  methods: ["getMe"], destinations: "allowlist", chats: ["-10042"], limit: 25,
  allowFormatting: false, templates: [{ name: "build", text: "PRIVATE_TEMPLATE" }],
}
const choose = (page: Page, label: string) => {
  const button = page.rows.flat().find((button) => button.text === label)
  if (!button) throw new Error("Missing controller action " + label)
  return button.next
}
const execute = (step: Step, user = actor) => step.pipe(
  Effect.provideService(Operator, user),
  Effect.provideService(Settings, syntheticSettings(":memory:")),
)
const draft = (policy: Policy): Step => Effect.succeed({ text: JSON.stringify(policy), rows: [] })
const apply = Effect.fnUntraced(function* (step: Step) {
  const preview = yield* execute(step)
  expect(preview.text).toContain("Added methods")
  expect(preview.text).toContain("Unchanged")
  expect(preview.text.includes("PRIVATE_TEMPLATE")).toBe(false)
  const result = yield* execute(choose(preview, "Apply to draft"))
  return JSON.parse(result.text) as Policy
})

test("built-in presets retain destinations and restrictions, and template access is enforced by the evaluator", () =>
  run(Effect.gen(function* () {
    const menu = yield* execute(presets(base, draft))
    const text = yield* apply(choose(menu, "Text notifications"))
    expect(text.methods).toEqual(["getMe", "sendMessage"])
    const media = yield* apply(choose(menu, "Notifications + media"))
    expect(media.methods).toEqual(["getMe", "sendMessage", "sendPhoto", "sendDocument", "sendMediaGroup", "sendRichMessage"])
    const interactive = yield* apply(choose(menu, "Interactive messages"))
    expect(interactive.methods).toEqual([
      "getMe", "sendMessage", "editMessageText", "editMessageReplyMarkup", "getUpdates", "answerCallbackQuery",
    ])
    const enter = yield* execute(choose(menu, "Template-only messages"))
    const template = yield* apply(enter.input!("build"))
    expect(template.templateNames).toEqual(["build"])
    for (const policy of [text, media, interactive, template]) {
      expect(policy.allowFormatting).toBe(false)
      expect(policy.limit).toBe(25)
      expect(policy.chats).toEqual(base.chats)
      expect(policy.templates?.length).toBe(1)
    }
    const payload = yield* preparePayload("sendMessage", { chat_id: -10042, text: "synthetic" })
    yield* evaluatePolicy(text, null, "sendMessage", payload)
    expect((yield* Effect.flip(evaluatePolicy(template, null, "sendMessage", payload))).kind).toBe("Forbidden")
    expect((yield* Effect.flip(evaluatePolicy(base, interactive, "sendMessage", payload))).reason).toContain("bot")
    const registry = yield* Registry
    expect((yield* registry.audits(0, 10)).length).toBe(0)
    expect((yield* Effect.flip(execute(presets(base, draft), "999"))).kind).toBe("Forbidden")
  })))

test("named presets snapshot portable rules, reject stale writes and expose immutable version comparisons", () =>
  run(Effect.gen(function* () {
    const save = Effect.fnUntraced(function* (policy: Policy) {
      const menu = yield* execute(presets(policy, draft))
      const enter = yield* execute(choose(menu, "Save as preset"))
      return yield* execute(enter.input!("Build"))
    })
    const first = yield* save(base)
    const stale = yield* save({ ...base, limit: 100 })
    const confirm = choose(first, "Confirm")
    expect((yield* Effect.flip(execute(confirm, "999"))).kind).toBe("Forbidden")
    yield* execute(confirm)
    expect((yield* Effect.flip(execute(choose(stale, "Confirm")))).kind).toBe("Conflict")
    const revised = yield* save({ ...base, limit: 100, methods: ["getMe", "sendMessage"] })
    expect(revised.text).toContain("Removed · Limit · 25")
    yield* execute(choose(revised, "Confirm"))
    const original: Policy = { methods: [], limit: 10, destinations: "inherit", chats: [] }
    const menu = yield* execute(presets(original, draft))
    const list = yield* execute(choose(menu, "Saved presets"))
    const v2 = yield* execute(choose(list, "Build · v2"))
    const history = yield* execute(choose(v2, "History"))
    const older = yield* apply(choose(history, "Build · v1"))
    const newer = yield* apply(choose(history, "Build · v2"))
    expect(older.limit).toBe(25)
    expect(newer.limit).toBe(100)
    expect(older.destinations).toBe("inherit")
    expect(older.chats).toEqual([])
    expect(older.templates).toBeUndefined()
    const sql = yield* SqlClient.SqlClient
    const saved = yield* sql`SELECT policy FROM permission_presets UNION ALL SELECT changes FROM audit`
    for (const value of ["PRIVATE_TEMPLATE", "-10042"]) expect(JSON.stringify(saved).includes(value)).toBe(false)
    expect((yield* (yield* Registry).audits(0, 10)).map((row) => row.action)).toEqual(["preset.save", "preset.save"])
  })))

test("restarting preserves named revisions without expanding active grants", async () => {
  const directory = await mkdtemp(join(tmpdir(), "gateway-presets-"))
  const file = join(directory, "state.sqlite")
  const save = Effect.fnUntraced(function* (policy: Policy) {
    const menu = yield* execute(presets(policy, draft))
    const enter = yield* execute(choose(menu, "Save as preset"))
    const review = yield* execute(enter.input!("Release policy"))
    return yield* execute(choose(review, "Confirm"))
  })
  try {
    const auth = await run(Effect.gen(function* () {
      const registry = yield* Registry
      const approved = yield* approve("managed", secret("2015:synthetic"))
      yield* registry.admin(actor, {
        op: "botPolicy", target: target(approved),
        policy: { ...approved.policy, chats: ["-10042"] },
      })
      const bot = (yield* registry.snapshot()).bots[0]!
      const grant = yield* issue("virtual", [bot])
      yield* save(base)
      const menu = yield* execute(presets(grant.row.policy, draft))
      const list = yield* execute(choose(menu, "Saved presets"))
      const policy = yield* apply(choose(list, "Release policy · v1"))
      yield* registry.admin(actor, {
        op: "credentialPolicy", target: target(grant.row), bots: [target(bot)], expiresAt: null, policy,
      })
      return { token: grant.value, key: null }
    }), file)
    await run(Effect.gen(function* () {
      const registry = yield* Registry
      yield* registry.authenticate(auth, "getMe")
      yield* rejects(registry.authorize(auth, "sendMessage", "-10042"), "Forbidden")
      yield* save({ ...base, methods: ["getMe", "sendMessage"] })
    }), file)
    await run(Effect.gen(function* () {
      const registry = yield* Registry
      const menu = yield* execute(presets(base, draft))
      const list = yield* execute(choose(menu, "Saved presets"))
      const newest = yield* execute(choose(list, "Release policy · v2"))
      const history = yield* execute(choose(newest, "History"))
      const v1 = yield* apply(choose(history, "Release policy · v1"))
      expect(v1.methods).toEqual(["getMe"])
      yield* rejects(registry.authorize(auth, "sendMessage", "-10042"), "Forbidden")
    }), file)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})
