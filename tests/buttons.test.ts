import { expect, test } from "bun:test"
import { BunFileSystem } from "@effect/platform-bun"
import { Effect, FileSystem, Layer, Redacted, type Scope } from "effect"
import { FetchHttpClient } from "effect/http"
import { answerPayload, prepareButtons, restoreButtons } from "../src/inbound/buttons.ts"
import { Telegram, type Method } from "../src/services/contracts.ts"
import { applyPolicy } from "../src/services/policy.ts"
import { parsePayload, readMethod, TelegramLive, UploadDirectory } from "../src/telegram/index.ts"
import { preparePayload } from "../src/telegram/payload.ts"

const origin = "https://gateway.invalid"
const json = (value: unknown, query = "") => new Request(origin + query, {
  method: "POST", headers: { "content-type": "application/json" },
  body: typeof value === "string" ? value : JSON.stringify(value),
})
const button = { text: "Acknowledge", callback_data: "alert:78:ack" }
const keyboard = { inline_keyboard: [[button]] }
const target = { chat_id: 91, message_id: 77 }

function run<A, E>(effect: Effect.Effect<A, E, FileSystem.FileSystem | Scope.Scope>) {
  return Effect.runPromise(Effect.gen(function* () {
    const directory = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped()
    return yield* effect.pipe(Effect.provideService(UploadDirectory, directory))
  }).pipe(Effect.scoped, Effect.provide(BunFileSystem.layer)))
}

const invalid = (request: Request, method: Method) => parsePayload(request, method).pipe(
  Effect.flip, Effect.map((error) => expect(error.kind).toBe("BadRequest")),
)

test("inline keyboards decode across the supported request encodings and message types", () => run(Effect.gen(function* () {
  const fields = { chat_id: "91", text: "Alarm", reply_markup: JSON.stringify(keyboard) }
  const form = new FormData()
  for (const [name, value] of Object.entries(fields)) form.append(name, value)
  for (const request of [
    new Request(origin + "?" + new URLSearchParams(fields)),
    new Request(origin, { method: "POST", body: new URLSearchParams(fields) }),
    new Request(origin, { method: "POST", body: form }),
    json({ ...fields, reply_markup: keyboard }),
  ]) {
    const payload = yield* parsePayload(request, "sendMessage")
    expect(payload.markup).toEqual(keyboard)
    expect(JSON.parse(String(payload.body)).reply_markup).toEqual(keyboard)
  }
  for (const [method, input] of [
    ["sendRichMessage", { chat_id: 91, rich_message: { html: "<b>Backup</b>" } }],
    ["sendPhoto", { chat_id: 91, photo: "stored" }],
    ["sendDocument", { chat_id: 91, document: "stored" }],
    ["editMessageText", { ...target, text: "Done" }],
    ["editMessageReplyMarkup", target],
  ] as const) {
    const payload = yield* parsePayload(json({ ...input, reply_markup: keyboard }), method)
    expect(payload.markup).toEqual(keyboard)
    expect(payload.chatId).toBe("91")
  }
  for (const change of [{}, { reply_markup: { inline_keyboard: [] } }]) {
    const edit = yield* preparePayload("editMessageReplyMarkup", { ...target, ...change })
    expect(edit.messageId).toBe(77)
    expect((yield* prepareButtons(edit)).buttons).toEqual([])
  }
  const template = yield* preparePayload("sendMessage", { chat_id: 91, template: "alert", reply_markup: keyboard })
  const rendered = yield* applyPolicy({
    methods: ["sendMessage"], destinations: "any", chats: [], limit: 5, templates: [{ name: "alert", text: "Alarm" }],
  }, null, "sendMessage", template)
  expect(JSON.parse(String(rendered.body))).toEqual({ chat_id: "91", text: "Alarm", reply_markup: keyboard })
  const link = { inline_keyboard: [[{ ...button, text: "visit https://example.invalid" }]] }
  const inspected = yield* preparePayload("sendMessage", { chat_id: 91, text: "Alarm", reply_markup: link })
  expect(inspected.markup?.inline_keyboard.length).toBe(1)
})))

test("button validation counts UTF-8 bytes and rejects other actions, excess keys and ambiguous data", () =>
  run(Effect.gen(function* () {
    const send = { chat_id: 91, text: "Alarm" }
    const markup = <A>(button: A) => ({ inline_keyboard: [[button]] })
    const longest = { ...button, callback_data: "🛎".repeat(16) }
    const valid = yield* preparePayload("sendMessage", { ...send, reply_markup: markup(longest) })
    expect(valid.markup).toEqual(markup(longest))
    const tooMany = Array(13).fill(Array(8).fill(button))
    for (const reply_markup of [
      { inline_keyboard: [] }, { inline_keyboard: [[]] }, { inline_keyboard: [Array(9).fill(button)] },
      { inline_keyboard: tooMany }, { keyboard: [[{ text: "test" }]] }, { ...keyboard, selective: true },
      markup({ ...longest, callback_data: longest.callback_data + "a" }), markup({ ...button, callback_data: "" }),
      markup({ ...button, callback_data: "\ud800" }), markup({ ...button, text: "  " }),
      markup({ ...button, text: "x".repeat(65) }), markup({ ...button, url: "https://example.invalid" }),
      markup({ text: "Login", login_url: {} }), markup({ ...button, web_app: {} }),
      markup({ ...button, pay: true }), markup({ ...button, switch_inline_query: "" }),
      markup({ ...button, callback_game: {} }), markup({ text: "missing" }), JSON.stringify(keyboard), null,
    ]) yield* invalid(json({ ...send, reply_markup }), "sendMessage")
    yield* invalid(json({ chat_id: 91, media: Array(2).fill({ type: "photo", media: "f" }), reply_markup: keyboard }), "sendMediaGroup")
    yield* invalid(json({ inline_message_id: "x", reply_markup: keyboard }), "editMessageReplyMarkup")
    yield* invalid(json({ ...target, text: "unexpected" }), "editMessageReplyMarkup")
    const duplicate = '{"inline_keyboard":[[{"text":"A","callback_data":"x","callback\\u005fdata":"y"}]]}'
    yield* invalid(json('{"chat_id":91,"text":"Alarm","reply_markup":' + duplicate + "}"), "sendMessage")
    yield* invalid(json({ ...send, reply_markup: keyboard }, "?reply_markup=" + encodeURIComponent(JSON.stringify(keyboard))), "sendMessage")
    for (const value of [duplicate, "{oops"]) {
      const fields = { chat_id: "91", text: "Alarm", reply_markup: value }
      yield* invalid(new Request(origin + "?" + new URLSearchParams(fields)), "sendMessage")
      const parts = new FormData()
      for (const [key, part] of Object.entries(fields)) parts.append(key, part)
      yield* invalid(new Request(origin, { method: "POST", body: parts }), "sendMessage")
    }
  })))

test("poll and answer inputs are bounded, inspected and kept out of the upstream request body", () =>
  run(Effect.gen(function* () {
    expect(yield* readMethod("gEtUpDaTeS")).toBe("getUpdates")
    expect(yield* readMethod("answerCallbackQuery")).toBe("answerCallbackQuery")
    const empty = yield* parsePayload(new Request(origin), "getUpdates")
    expect(empty.poll).toEqual({ offset: 0, limit: 100, timeout: 0 })
    expect(empty.body).toBeNull()
    const params = new URLSearchParams({ allowed_updates: '["callback_query"]', offset: "11", timeout: "50", limit: "1" })
    const poll = yield* parsePayload(new Request(origin + "?" + params), "getUpdates")
    expect(poll.poll).toEqual({ offset: 11, limit: 1, timeout: 50 })
    expect((yield* parsePayload(json({ allowed_updates: [] }), "getUpdates")).poll).toEqual(empty.poll)
    for (const query of [
      { limit: 0 }, { limit: 101 }, { offset: -1 }, { offset: 9_007_199_254_740_992 }, { timeout: -1 }, { timeout: 51 },
      { allowed_updates: ["message"] }, { allowed_updates: ["callback_query", "callback_query"] }, { chat_id: 91 },
    ]) yield* invalid(json(query), "getUpdates")
    yield* invalid(json({ offset: 8 }, "?offset=9"), "getUpdates")
    yield* invalid(new Request(origin + "?allowed_updates=oops"), "getUpdates")
    const answer = { callback_query_id: "gateway-query", text: "https://example.invalid" }
    const form = new URLSearchParams({ ...answer, show_alert: "1" })
    const parsed = yield* parsePayload(new Request(origin, { method: "POST", body: form }), "answerCallbackQuery")
    expect(parsed.answer).toEqual({ ...answer, show_alert: true })
    expect(parsed.body).toBeNull()
    for (const fields of [
      { callback_query_id: "" }, { callback_query_id: " " }, { callback_query_id: 7 }, { text: "A".repeat(201) },
      { show_alert: 1 }, { url: "https://example.invalid" }, { cache_time: 10 }, { chat_id: 91 },
    ]) yield* invalid(json({ ...answer, ...fields }), "answerCallbackQuery")
    yield* invalid(json(answer, "?callback_query_id=duplicate"), "answerCallbackQuery")
  })))

test("dispatch assigns a distinct handle per button and preserves the original payload, files and response metadata", () =>
  run(Effect.gen(function* () {
    const repeated = { inline_keyboard: [[button, button]] }
    const form = new FormData()
    form.set("document", new File(["offline attachment"], "note.txt", { type: "text/plain" }))
    form.set("chat_id", "91")
    form.set("reply_markup", JSON.stringify(repeated))
    const upload = yield* parsePayload(new Request(origin, { method: "POST", body: form }), "sendDocument")
    const text = yield* preparePayload("sendMessage", { chat_id: 91, text: "Alarm", reply_markup: repeated })
    for (const original of [text, upload]) {
      const { payload, buttons } = yield* prepareButtons(original)
      expect(original.markup).toEqual(repeated)
      expect(buttons.map(({ data }) => data)).toEqual([button.callback_data, button.callback_data])
      const ids = buttons.map(({ id }) => id)
      expect(new Set(ids).size).toBe(2)
      expect(ids.every((id) => /^cb_[a-zA-Z0-9_-]{24}$/.test(id))).toBe(true)
      expect((yield* prepareButtons(original)).buttons.every(({ id }) => !ids.includes(id))).toBe(true)
      const expected = { inline_keyboard: [ids.map((callback_data) => ({ text: button.text, callback_data }))] }
      if (payload.body instanceof FormData && original.body instanceof FormData) {
        expect(JSON.parse(String(original.body.get("reply_markup")))).toEqual(repeated)
        expect(JSON.parse(String(payload.body.get("reply_markup")))).toEqual(expected)
        const received = yield* Effect.promise(() => new Response(payload.body).formData())
        const file = received.get("document")
        if (!(file instanceof File)) return yield* Effect.die("Missing document")
        expect(file.name).toBe("note.txt")
        expect(yield* Effect.promise(() => file.text())).toBe("offline attachment")
      } else {
        expect(JSON.parse(String(original.body)).reply_markup).toEqual(repeated)
        expect(JSON.parse(String(payload.body)).reply_markup).toEqual(expected)
      }
      const sentMessage = { chat: { id: 91 }, message_id: 77 }
      const reply = { message_id: 9, reply_markup: { inline_keyboard: [[{ ...button, callback_data: "other" }]] } }
      const response = Object.assign(Response.json({
        ok: true, result: { ...sentMessage, reply_markup: expected, reply_to_message: reply },
      }, { headers: { "cache-control": "no-store" } }), { telegramOk: true, sentMessage })
      const restored = yield* restoreButtons(response, buttons)
      expect(restored.telegramOk).toBeTrue()
      expect(restored.headers.get("cache-control")).toBe("no-store")
      expect(restored.sentMessage).toEqual(sentMessage)
      expect(yield* Effect.promise(() => restored.json())).toEqual({
        ok: true, result: { ...sentMessage, reply_markup: repeated, reply_to_message: { message_id: 9 } },
      })
      const unknown = yield* restoreButtons(Response.json({ ok: true, result: [{ reply_to_message: reply }] }), [])
      expect(yield* Effect.promise(() => unknown.json())).toEqual({
        ok: true, result: [{ reply_to_message: { message_id: 9 } }],
      })
    }
  })))

test("only trusted answers and prepared keyboards reach Telegram, and send and edit results retain their IDs", async () => {
  const calls: string[] = []
  const message = { chat: { id: 91 }, message_id: 77, message_thread_id: 3 }
  const answer = { callback_query_id: "resolved", text: "Done", show_alert: true }
  const mock = Object.assign(async (input: unknown, init?: RequestInit) => {
    const method = new URL(String(input)).pathname.split("/").at(-1)!
    calls.push(method)
    const body = await new Response(init?.body).json()
    if (method === "answerCallbackQuery") {
      expect(body).toEqual(answer)
      return Response.json({ ok: true, result: calls.length === 1 ? true : message })
    }
    expect(JSON.stringify(body).includes(button.callback_data)).toBe(false)
    return Response.json({ ok: true, result: { ...message, text: "private" } })
  }, { preconnect: fetch.preconnect })
  const layer = TelegramLive.pipe(
    Layer.provide(FetchHttpClient.layer),
    Layer.provide(Layer.succeed(FetchHttpClient.Fetch, mock)),
  )
  await Effect.runPromise(Effect.gen(function* () {
    const telegram = yield* Telegram
    const token = Redacted.make("91:offline")
    const input = yield* preparePayload("sendMessage", { chat_id: 91, text: "Alarm", reply_markup: keyboard })
    const poll = yield* preparePayload("getUpdates", {})
    const consumer = yield* preparePayload("answerCallbackQuery", { callback_query_id: "visible" })
    for (const [method, request] of [
      ["getUpdates", poll], ["answerCallbackQuery", consumer], ["answerCallbackQuery", { ...consumer, body: "{}" }],
      ["sendMessage", input],
    ] as const) expect((yield* Effect.flip(telegram.send(token, method, request))).kind).toBe("BadRequest")
    expect(calls).toEqual([])
    const replied = yield* telegram.send(token, "answerCallbackQuery", answerPayload(answer))
    expect(replied.sentMessage).toBeUndefined()
    for (const method of ["sendMessage", "sendPhoto", "sendDocument", "editMessageText", "editMessageReplyMarkup"] as const) {
      const send = yield* telegram.send(token, method, (yield* prepareButtons(input)).payload)
      expect(send.sentMessage).toEqual(message)
    }
    expect((yield* Effect.flip(telegram.send(token, "answerCallbackQuery", answerPayload(answer)))).kind).toBe("Upstream")
    expect(calls).toHaveLength(7)
  }).pipe(Effect.provide(layer)))
})
