import { expect, test } from "bun:test"
import { Effect } from "effect"
import { preparePayload } from "../src/telegram/payload.ts"
import { fixture, provision } from "./http.fixture.ts"
import { actor, target } from "./registry.fixture.ts"

const chat_id = "-10012345"
const paragraph = { type: "paragraph", text: ["Build ", { type: "bold", text: "completed" }] }
const details = (block: object) => ({ blocks: [{ type: "details", summary: "Report", blocks: [block] }] })
const photo = (media: string) => ({ type: "photo", photo: { type: "photo", media } })
const json = (fields: object) => ({
  method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ chat_id, ...fields }),
})

test("rich messages preserve nested blocks, formatting and normalized form options", () =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const fx = yield* fixture
    const { virtual } = yield* provision(fx)
    const path = "/bot" + virtual + "/sENDrICHmessage"
    const rich_message = { ...details(paragraph), is_rtl: true, skip_entity_detection: true }
    const payload = yield* preparePayload("sendRichMessage", { chat_id: Number(chat_id), rich_message })
    expect(payload.units).toBe(1)
    expect(Bun.deepEquals(JSON.parse(String(payload.body)), { chat_id, rich_message })).toBeTrue()
    const form = new URLSearchParams({ chat_id, rich_message: JSON.stringify(rich_message), disable_notification: "1" })
    const before = fx.upstream.calls
    for (const response of [
      yield* fx.call(path, json({ rich_message: { html: '<img src="https://example.invalid/a.jpg"/>' } })),
      yield* fx.call(path, json({ rich_message: { markdown: '![](https://example.invalid/image "Caption")' } })),
      yield* fx.call(path, json({ rich_message: { markdown: '[Report](http://example.invalid)' } })),
      yield* fx.call(path, json({ rich_message: details({ ...paragraph, text: ["example.", "invalid"] }) })),
      yield* fx.call(path + "?" + form),
      yield* fx.call(path, { method: "POST", body: form }),
      yield* fx.call(path, json({ rich_message: { html: "<h1>Report</h1>" }, protect_content: true })),
    ]) expect(response.status).toBe(200)
    expect(fx.upstream.calls).toBe(before + 7)
    expect(fx.upstream.lastMethod).toBe("sendRichMessage")
  }))))

test("ambiguous, malformed, oversized and unauthorized rich messages never reach Telegram", () =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const fx = yield* fixture
    const { virtual } = yield* provision(fx)
    const path = "/bot" + virtual + "/sendRichMessage"
    const before = fx.upstream.calls
    const rich_message = { markdown: "Report" }
    let nested: unknown = "deep"
    for (let i = 0; i < 16; i++) nested = { type: "italic", text: nested }
    for (const value of [
      { html: '<tg-button type="callback_data" data="x">Click</tg-button>' },
      { html: '<img src="http://example.invalid/a.jpg">' },
      { html: '<video src="https://example.invalid/a" src="http://example.invalid/b">' },
      { markdown: "![](http://example.invalid/a.jpg)" }, { markdown: "![image][ref]" },
      { markdown: '<audio src="ftp://example.invalid/audio">' },
      { html: "<tg-document src='//example.invalid/doc'>" }, details(photo("http://example.invalid/a.jpg")),
      {}, "text", { html: "" }, { markdown: "x".repeat(32769) }, { blocks: [] },
      { ...rich_message, html: "x" }, { ...rich_message, blocks: [paragraph] },
      { blocks: [paragraph], media: [] }, details({ ...paragraph, chat_id: 7 }),
      details({ ...paragraph, text: { type: "bold", text: "x", extra: true } }),
      { blocks: [{ ...paragraph, text: nested }] }, { blocks: Array(501).fill(paragraph) },
      { blocks: [{ ...paragraph, text: ["x".repeat(32768), "y"] }] },
      details(photo("attach://absent")), details({ type: "photo", photo: { type: "video", media: "a" } }),
      { ...rich_message, media: Array(2).fill({ id: "image", media: photo("a").photo }) },
    ]) expect((yield* fx.call(path, json({ rich_message: value }))).status).toBe(400)
    for (const options of [
      { allow_paid_broadcast: true }, { business_connection_id: "bot" }, { text: "extra" },
      { reply_parameters: { message_id: 1, chat_id: 7 } }, { ephemeral_message_parameters: {} },
    ]) expect((yield* fx.call(path, json({ rich_message, ...options }))).status).toBe(400)
    const duplicate = new URLSearchParams({ chat_id, rich_message: '{"html":"a","html":"b"}' })
    expect((yield* fx.call(path, { method: "POST", body: duplicate })).status).toBe(400)
    expect((yield* fx.call(path, json({ chat_id: 7, rich_message }))).status).toBe(403)
    expect(fx.upstream.calls).toBe(before)
  }))))

test("rich uploads enforce nested policy and idempotency even when multipart names change", () =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const fx = yield* fixture
    const { virtual } = yield* provision(fx)
    const path = "/bot" + virtual + "/sendRichMessage"
    const snapshot = yield* fx.registry.snapshot()
    const bot = snapshot.bots.find((row) => row.mode === "managed")!
    const cred = snapshot.credentials.find((row) => row.kind === "virtual")!
    yield* fx.registry.admin(actor, {
      op: "credentialPolicy", target: target(cred), bots: [target(bot)], expiresAt: null,
      policy: { ...cred.policy, mediaTypes: ["photo"], maxUploadBytes: 4 },
    })
    const before = fx.upstream.calls
    for (const rich_message of [
      { html: "<b>Report</b>" }, details(photo("file_id")),
    ]) expect((yield* fx.call(path, json({ rich_message }))).status).toBe(403)
    const upload = (name: string, value: string, kind = "photo") => {
      const body = new FormData()
      body.set("chat_id", chat_id)
      body.set("rich_message", JSON.stringify(details({
        type: kind, [kind]: { type: kind, media: "attach://" + name },
      })))
      body.set(name, new File([value], "photo.jpg"))
      return fx.call(path, { method: "POST", body, headers: { "Idempotency-Key": "rich" } })
    }
    expect((yield* upload("one", "12345")).status).toBe(403)
    expect((yield* upload("two", "123", "document")).status).toBe(403)
    expect(fx.upstream.calls).toBe(before)
    expect((yield* upload("three", "123")).status).toBe(200)
    expect((yield* upload("four", "123")).status).toBe(200)
    expect((yield* upload("five", "456")).status).toBe(409)
    expect(fx.upstream.calls).toBe(before + 1)
  }))))
