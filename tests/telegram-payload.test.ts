import { expect, test } from "bun:test"
import { join } from "node:path"
import { BunFileSystem } from "@effect/platform-bun"
import { Effect, Fiber, FileSystem, type Scope } from "effect"
import { clearAbandonedUploads, parsePayload, readJson, readMethod, UploadDirectory } from "../src/telegram/index.ts"
import type { GatewayError, Method } from "../src/services/contracts.ts"

const root = "https://gateway.invalid"
const json = (data: unknown, query = "") => new Request(root + query, {
  method: "POST", headers: { "content-type": "application/json" },
  body: typeof data === "string" ? data : JSON.stringify(data),
})
const post = (body: string | URLSearchParams | FormData, query = "") => new Request(root + query, { method: "POST", body })

function run<A, E>(effect: Effect.Effect<A, E, Scope.Scope | FileSystem.FileSystem>) {
  return Effect.runPromise(Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const folder = yield* fs.makeTempDirectoryScoped()
    return yield* effect.pipe(Effect.provideService(UploadDirectory, folder))
  }).pipe(Effect.scoped, Effect.provide(BunFileSystem.layer)))
}

const checkError = (request: Request, method: Method, kind: GatewayError["kind"] = "BadRequest") =>
  parsePayload(request, method).pipe(
    Effect.flip,
    Effect.map((failure) => expect(failure.kind).toBe(kind)),
    Effect.scoped,
  )

test("method names canonicalize only supported Telegram methods", async () => {
  expect(await run(readMethod("sEnDmEdIaGrOuP"))).toBe("sendMediaGroup")
  for (const name of ["setWebhook", "logOut", "sendMessage/", "%67etMe", "deleteWebhook", "toString"]) {
    expect((await run(Effect.flip(readMethod(name)))).kind).toBe("Forbidden")
  }
  await run(Effect.gen(function* () {
    expect(yield* parsePayload(new Request(root), "getMe")).toEqual({ chatId: null, units: 0, body: null })
    yield* checkError(json({ extra: true }), "getMe")
    yield* checkError(new Request(root, { method: "DELETE" }), "getMe", "MethodNotAllowed")
    yield* checkError(post("raw"), "sendMessage", "UnsupportedMedia")
  }))
})

test("query, forms and JSON normalize destinations and preserve nested formatting", () => run(Effect.gen(function* () {
  const body = {
    chat_id: "-1001234567890", text: "شب بخیر 🌙", disable_notification: true,
    link_preview_options: { is_disabled: true }, entities: [{ type: "bold", offset: 0, length: 2 }],
  }
  const fields = new URLSearchParams(Object.entries(body).map(([key, value]): [string, string] =>
    [key, typeof value === "string" ? value : JSON.stringify(value)]))
  for (const request of [new Request(root + "?" + fields), post(fields), json({ ...body, chat_id: Number(body.chat_id) })]) {
    const result = yield* parsePayload(request, "sendMessage")
    expect(result.chatId).toBe(body.chat_id)
    expect(result.units).toBe(1)
    expect(JSON.parse(String(result.body))).toEqual(body)
  }
  const edited = yield* parsePayload(post(new URLSearchParams({ text: "after", message_id: "22" }), "?chat_id=00042"), "editMessageText")
  expect(edited.chatId).toBe("42")
  expect(JSON.parse(String(edited.body)).message_id).toBe(22)
})))

test("duplicate decoded keys and ambiguous parameter sources fail before forwarding", () => run(Effect.gen(function* () {
  for (const request of [
    json('{"chat_id":1,"chat\\u005fid":2,"text":"ok"}'),
    json('{"chat_id":1,"text":"a } , : {","link_preview_options":{"is_disabled":true,"is_disabled":false}}'),
    json({ chat_id: 1, text: "ok" }, "?chat_id=1"),
    post(new URLSearchParams("chat_id=1&%63hat_id=1&text=ok")),
    post(new URLSearchParams("text=ok&chat_id=1"), "?text=ok"),
    new Request(root + "?chat_id=1&text=%FF"),
    post(new URLSearchParams({ text: "ok", chat_id: "1", entities: "[not JSON]" })),
    post(new URLSearchParams({ text: "ok", chat_id: "1", entities: '[{"type":"a","type":"b"}]' })),
    json('{"chat_id":1.000000000000000001,"text":"hi"}'),
    json('{"chat_id":1e1,"text":"hi"}'),
    json([]), json(null),
  ]) yield* checkError(request, "sendMessage")
  const duplicate = yield* Effect.flip(readJson(json('{"token":"a","token":"b"}')))
  expect(duplicate.kind).toBe("BadRequest")
})))

test("unsafe chat IDs, cross-chat options, hidden senders and unsupported fields are denied", () => run(Effect.gen(function* () {
  for (const chat_id of [0, 1.5, "", "1e2", "--5", "42 ", "9007199254740992", 9_007_199_254_740_992, "bad", null]) {
    yield* checkError(json({ chat_id, text: "ok" }), "sendMessage")
  }
  for (const extra of [
    { business_connection_id: "x" }, { allow_paid_broadcast: true }, { ephemeral_message_parameters: {} },
    { reply_parameters: { message_id: 1, chat_id: 2 } }, { link_preview_options: { is_disabled: false, chat_id: 2 } },
    { entities: [{ type: "bold", offset: 0, length: 1, extra: true }] }, { reply_markup: {} },
  ]) yield* checkError(json({ chat_id: 1, text: "ok", ...extra }), "sendMessage")
  yield* checkError(json({ inline_message_id: "abc", text: "a" }), "editMessageText")
  yield* checkError(json({ chat_id: 1, text: "a" }), "editMessageText")
  const alias = yield* parsePayload(json({ chat_id: "@my_feed", text: "ok" }), "sendMessage")
  expect(alias.chatId).toBe("@my_feed")
})))

test("direct files and referenced multipart albums survive reserialization with scoped cleanup", () => run(Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const directory = yield* UploadDirectory
  const file = new File(["binary data"], "notes.txt", { type: "text/plain" })
  const form = new FormData()
  form.append("document", file)
  form.append("chat_id", "74")
  yield* Effect.scoped(Effect.gen(function* () {
    const output = yield* parsePayload(post(form), "sendDocument")
    expect((yield* fs.readDirectory(directory)).length).toBe(1)
    const received = yield* Effect.promise(() => new Response(output.body).formData())
    const document = received.get("document")
    expect(document).toBeInstanceOf(File)
    if (document instanceof File) {
      expect(document.name).toBe("notes.txt")
      expect(yield* Effect.promise(() => document.text())).toBe("binary data")
    }
    expect(received.get("chat_id")).toBe("74")
  }))
  expect(yield* fs.readDirectory(directory)).toEqual([])

  const group = new FormData()
  const media = [
    { type: "photo", media: "attach://img0", caption: "one" },
    { type: "photo", media: "https://images.invalid/2" },
    { type: "video", media: "existing_file-id" },
  ]
  group.append("chat_id", "74")
  group.append("media", JSON.stringify(media))
  group.append("img0", file)
  yield* Effect.scoped(Effect.gen(function* () {
    const result = yield* parsePayload(post(group), "sendMediaGroup")
    expect(result.units).toBe(3)
    const received = yield* Effect.promise(() => new Response(result.body).formData())
    expect(JSON.parse(String(received.get("media")))).toEqual(media)
    expect(received.get("img0")).toBeInstanceOf(File)
  }))
  expect(yield* fs.readDirectory(directory)).toEqual([])
})))

test("missing, unused and duplicate parts, invalid URLs, album types and oversize fields fail closed", () => run(Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const directory = yield* UploadDirectory
  for (const ref of ["attach://absent", "file:///tmp/upload", "http://remote.invalid/1", "attach://../bad"]) {
    yield* checkError(json({ chat_id: 1, photo: ref }), "sendPhoto")
  }
  for (const item of [{ type: "document", media: "abc" }, { type: "photo", media: "a", business_connection_id: "x" }]) {
    yield* checkError(json({ chat_id: 1, media: [{ type: "photo", media: "A" }, item] }), "sendMediaGroup")
  }
  for (const kind of ["field-after", "duplicate", "unused", "count", "size", "duplicate-ref", "query"]) {
    const form = new FormData()
    form.append("original", new File(["x"], "photo.jpg"))
    form.append("chat_id", "1")
    form.append("photo", kind === "unused" ? "existing" : "attach://original")
    if (kind === "field-after") form.append("chat_id", "2")
    if (kind === "duplicate") form.append("original", new File(["y"], "photo2.jpg"))
    if (kind === "count") for (let i = 0; i < 40; i++) form.append("x" + i, "1")
    if (kind === "size") form.append("caption", "x".repeat(1024 * 1024 + 1))
    if (kind === "duplicate-ref") {
      form.delete("photo")
      form.append("media", JSON.stringify(Array(2).fill({ type: "photo", media: "attach://original" })))
    }
    yield* checkError(post(form, kind === "query" ? "?original=x" : ""),
      kind === "duplicate-ref" ? "sendMediaGroup" : "sendPhoto",
      kind === "size" || kind === "count" ? "TooLarge" : "BadRequest")
    expect(yield* fs.readDirectory(directory)).toEqual([])
  }
  yield* checkError(json("a".repeat(1024 * 1024 + 1)), "sendMessage", "TooLarge")
})))

test("chunked multipart bodies enforce the aggregate limit and reject truncated files", () => run(Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const directory = yield* UploadDirectory
  const truncated = new TextEncoder().encode('--boundary\r\nContent-Disposition: form-data; name="document"; filename="x"\r\n\r\npartial')
  for (const bytes of [truncated, new Uint8Array(64 * 1024 * 1024 + 1)]) {
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bytes)
        controller.close()
      },
    })
    const request = new Request(root, { method: "POST", body, headers: { "content-type": "multipart/form-data; boundary=boundary" } })
    expect(request.headers.has("content-length")).toBe(false)
    yield* checkError(request, "sendDocument", bytes === truncated ? "BadRequest" : "TooLarge")
    expect(yield* fs.readDirectory(directory)).toEqual([])
  }
})))

test("cancelled streams release private files, and restart cleanup leaves unrelated entries alone", () => run(Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const directory = yield* UploadDirectory
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('--boundary\r\nContent-Disposition: form-data; name="document"; filename="test"\r\n\r\nbody'))
    },
  })
  const req = new Request(root, {
    method: "POST", headers: { "content-type": "multipart/form-data; boundary=boundary" }, body: stream,
  })
  const parsing = yield* Effect.forkChild(Effect.scoped(parsePayload(req, "sendDocument")))
  for (let i = 0; i < 100 && !(yield* fs.readDirectory(directory)).length; i++) yield* Effect.sleep(1)
  expect((yield* fs.readDirectory(directory)).length).toBe(1)
  yield* Fiber.interrupt(parsing)
  expect(yield* fs.readDirectory(directory)).toEqual([])
  yield* fs.makeDirectory(join(directory, "gateway-upload-xyz123"))
  yield* fs.makeDirectory(join(directory, "unrelated"))
  yield* clearAbandonedUploads
  expect(yield* fs.readDirectory(directory)).toEqual(["unrelated"])
})))
