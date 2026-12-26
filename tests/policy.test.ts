import { expect, test } from "bun:test"
import { Effect, Schema } from "effect"
import { SqlClient } from "effect/sql"
import { Policy, Registry, methods, type Method } from "../src/services/contracts.ts"
import { applyPolicy, intersectRules } from "../src/services/policy.ts"
import { preparePayload } from "../src/telegram/payload.ts"
import { actor, approve, issue, rejects, run, secret, target } from "./registry.fixture.ts"

const bot: Policy = { methods, destinations: "allowlist", chats: ["-52", "-53"], limit: 20 }
const grant: Policy = { methods, destinations: "inherit", chats: [], limit: 30 }
const fields = { chat_id: -52, text: "sample" }

function check(
  policy: Partial<Policy>, method: Method,
  input: Record<string, unknown>, additional: Partial<Policy> = {},
) {
  return preparePayload(method, input).pipe(
    Effect.flatMap((parsed) => applyPolicy({ ...bot, ...policy }, { ...grant, ...additional }, method, parsed)),
  )
}

test("bot and credential permissions intersect by chat and topic, including missing and conflicting topics", () =>
  Effect.runPromise(Effect.gen(function* () {
    const topics = ["-52:7", "-52:9", "-53:8"]
    const narrow = { topics: ["-52:9", "-53:7"], allowUrls: true, maxUploadBytes: 300, mediaTypes: ["audio", "photo"] } as const
    const effective = intersectRules({
      ...bot, topics, allowUrls: false, maxUploadBytes: 150, mediaTypes: ["photo", "document"],
    }, { ...grant, ...narrow })
    expect(effective).toEqual({ topics: ["-52:9"], mediaTypes: ["photo"], allowUrls: false, maxUploadBytes: 150 })
    const allowed = yield* check({ topics }, "sendMessage", { ...fields, message_thread_id: 9 }, narrow)
    expect(allowed.threadId).toBe(9)
    for (const probe of [
      fields, { ...fields, message_thread_id: 7 }, { ...fields, chat_id: -53, message_thread_id: 7 },
      { ...fields, message_thread_id: 9, reply_parameters: { message_id: 6 } },
    ]) yield* rejects(check({ topics }, "sendMessage", probe, narrow), "Forbidden")
    yield* rejects(check({ topics: [] }, "sendMessage", fields), "Forbidden")
    yield* check({ topics: [], templateNames: [] }, "getMe", {})
    const edit = yield* preparePayload("editMessageText", { ...fields, message_id: 12 })
    expect(edit.messageId).toBe(12)
    yield* rejects(applyPolicy({ ...bot, topics }, null, "editMessageText", edit), "Forbidden")
    yield* applyPolicy({ ...bot, topics }, null, "editMessageText", { ...edit, threadId: 7 })
  })))

test("URL restrictions include text, hidden entities, previews, quotes, remote media and nested album content", () =>
  Effect.runPromise(Effect.gen(function* () {
    for (const extra of [
      { text: "See preview.invalid/path" }, { text: "tg://user?id=1" }, { text: "https://127.0.0.1" },
      { text: "https://a" }, { text: "www．invalid．com" }, { parse_mode: "HTML", text: "example&#46;com" },
      { entities: [{ type: "text_link", offset: 0, length: 1, url: "tg://x" }] },
      { link_preview_options: { url: "https://preview.invalid" } },
      { reply_parameters: { message_id: 4, quote: "abc", quote_entities: [{ type: "url", offset: 0, length: 3 }] } },
    ]) yield* rejects(check({}, "sendMessage", { ...fields, ...extra }, { allowUrls: false }), "Forbidden")
    yield* rejects(check({ allowUrls: false }, "sendPhoto", { chat_id: -52, photo: "https://media.invalid/x" }), "Forbidden")
    const group = { chat_id: -52, media: [
      { type: "photo", media: "a" },
      { type: "video", media: "b", caption: "item", caption_entities: [
        { type: "text_link", offset: 0, length: 2, url: "https://example.invalid" },
      ] },
    ] }
    for (const restriction of [{ allowUrls: false }, { allowFormatting: false }, { mediaTypes: ["photo"] }] as const) {
      yield* rejects(check(restriction, "sendMediaGroup", group), "Forbidden")
    }
    yield* rejects(check({ allowFormatting: false }, "sendMessage", {
      ...fields, reply_parameters: { message_id: 4, quote_parse_mode: "Markdown" },
    }), "Forbidden")
    yield* check({ allowUrls: false }, "sendMessage", fields)
  })))

test("upload limits count all parts and reject unverifiable IDs and URLs", () =>
  Effect.runPromise(Effect.gen(function* () {
    for (const reference of ["opaque_file_id", "https://host.invalid/document"]) {
      yield* rejects(check({ maxUploadBytes: 8 }, "sendDocument", { chat_id: -52, document: reference }), "Forbidden")
    }
    const files = new Map([
      ["a", { blob: new Blob(["12345678"]), name: "example.txt" }],
      ["b", { blob: new Blob(["9"]), name: "preview.jpg" }],
    ])
    const input = yield* preparePayload("sendDocument", {
      chat_id: -52, document: "attach://a", thumbnail: "attach://b",
    }, files)
    yield* rejects(applyPolicy(bot, { ...grant, maxUploadBytes: 8 }, "sendDocument", input), "Forbidden")
    yield* rejects(applyPolicy({ ...bot, mediaTypes: ["document"] }, grant, "sendDocument", input), "Forbidden")
    yield* applyPolicy(bot, { ...grant, maxUploadBytes: 9 }, "sendDocument", input)
  })))

test("template-only grants allow exact variables and strip all gateway fields; rendering cannot bypass URL or length rules", () =>
  Effect.runPromise(Effect.gen(function* () {
    const definition = { templates: [
      { name: "build", text: "Job {{job}} ended on {{host}}. Result for {{job}}." },
      { name: "secret", text: "Another template" },
    ] }
    const credential = { templateNames: ["build"] }
    const variables = { job: "$1", host: "{{other}}" }
    const input = { chat_id: -52, template: "build", variables, disable_notification: true }
    const parsed = yield* preparePayload("sendMessage", input)
    expect(JSON.parse(String(parsed.body)).variables).toEqual(variables)
    const allowed = yield* check(definition, "sendMessage", input, credential)
    expect(JSON.parse(String(allowed.body))).toEqual({
      chat_id: "-52", text: "Job $1 ended on {{other}}. Result for $1.", disable_notification: true,
    })
    for (const extra of [
      { text: "another" }, { parse_mode: "HTML" }, { link_preview_options: { url: "https://x" } },
      { variables: { job: "", host: "", unknown: "y" } }, { variables: { job: "" } },
      { variables: { job: "x".repeat(257), host: "" } }, { variables: { ...variables, "$": "x" } },
    ]) yield* rejects(check(definition, "sendMessage", { ...input, ...extra }, credential), "BadRequest")
    const keyboard = { inline_keyboard: [[{ text: "free-form text", callback_data: "ack" }]] }
    const interactive = { ...input, reply_markup: keyboard }
    yield* rejects(check(definition, "sendMessage", interactive, credential), "Forbidden")
    const rendered = yield* check(definition, "sendMessage", interactive)
    expect(JSON.parse(String(rendered.body)).reply_markup).toEqual(keyboard)
    yield* rejects(check(definition, "sendMessage", fields, credential), "Forbidden")
    yield* rejects(check(definition, "sendMessage", { chat_id: -52, template: "secret" }, credential), "Forbidden")
    yield* rejects(check(definition, "sendMessage", { chat_id: -52, template: "missing" }), "Forbidden")
    yield* rejects(check(definition, "sendPhoto", { chat_id: -52, photo: "x" }, credential), "Forbidden")
    yield* rejects(check(definition, "editMessageText", { ...fields, message_id: 2 }, credential), "Forbidden")
    yield* rejects(check({ ...definition, allowUrls: false }, "sendMessage", {
      ...input, variables: { ...variables, host: "hidden.invalid" },
    }), "Forbidden")
    yield* rejects(check({ templates: [{ name: "long", text: "{{x}}".repeat(17) }] }, "sendMessage", {
      chat_id: -52, template: "long", variables: { x: "A".repeat(255) },
    }), "BadRequest")
  })))

test("rule schema rejects ambiguous definitions and policy audits exclude template content", () => run(Effect.gen(function* () {
  const definition = { name: "build", text: "Private template canary {{job}}" }
  const valid = Schema.is(Policy)
  for (const patch of [
    { topics: ["42:0"] }, { topics: ["-01:1"] }, { topics: ["-52:9", "-52:9"] }, { mediaTypes: ["any"] },
    { maxUploadBytes: 0 }, { maxUploadBytes: 64 * 1024 * 1024 + 1 },
    { templates: [definition, definition] }, { templates: [{ name: "bad", text: "{{missing" }] },
    { templates: [{ name: "pasted", text: "123:" + "x".repeat(35) }] },
    { templates: [{ name: "pasted", text: "rk_" + "x".repeat(43) }] },
  ]) expect(valid({ ...bot, ...patch })).toBe(false)
  const registry = yield* Registry
  const sql = yield* SqlClient.SqlClient
  const row = yield* approve("managed", secret("845:fixture"))
  const policy = { ...bot, templates: [definition], templateNames: ["build"], allowFormatting: false }
  yield* registry.admin(actor, { op: "botPolicy", target: target(row), policy })
  const configured = (yield* registry.snapshot()).bots[0]!
  expect(configured.policy).toEqual(policy)
  const change = { policy, bots: [target(configured)], expiresAt: null }
  yield* rejects(registry.admin(actor, {
    op: "issue", kind: "virtual", label: "Test", ...change,
  }), "BadRequest")
  const credential = yield* issue("virtual", [configured])
  yield* rejects(registry.admin(actor, {
    op: "credentialPolicy", target: target(credential.row), ...change,
  }), "BadRequest")
  const audit = JSON.stringify(yield* sql`SELECT changes FROM audit WHERE action = 'botPolicy'`)
  expect(audit.includes("configured")).toBe(true)
  expect(audit.includes("Private template canary")).toBe(false)
})))
