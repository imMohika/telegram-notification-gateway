import { expect, test } from "bun:test"
import { mkdtempSync, readFileSync, rmSync, rmdirSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Effect, Redacted } from "effect"
import { pushBodyLimit, pushHeaders, signPush } from "../src/inbound/push-signature.ts"
import { PilotReceiver, pilotReceiverLive } from "../src/pilot/receiver.ts"
const key = "wh_" + "k".repeat(43)
const rotated = "wh_" + "r".repeat(43)
const expected = { userId: "12345678", chatId: "-10012345678", messageId: 19, action: "ack-sensitive" }
const eventId = "opaque-id-sensitive"
const event = {
  update_id: 1,
  callback_query: {
    id: eventId, data: expected.action, chat_instance: "instance",
    from: { id: Number(expected.userId), is_bot: false, first_name: "test-sensitive" },
    message: { message_id: expected.messageId, date: 0, chat: { id: Number(expected.chatId), type: "supergroup" } },
  },
}
const body = JSON.stringify(event)
const run = <A, E>(program: Effect.Effect<A, E, PilotReceiver>, path = ":memory:") =>
  Effect.runPromise(Effect.provide(program, pilotReceiverLive(path)))

const send = (port: number, options: {
  body?: string; signed?: string; key?: string; id?: string; age?: number; path?: string; headers?: Record<string, string>
} = {}) => Effect.promise(async () => {
  const timestamp = String(Math.floor(Date.now() / 1_000) - (options.age ?? 0))
  const id = options.id ?? eventId
  const payload = options.body ?? body
  const signature = signPush(options.key ?? key, id, timestamp, Buffer.from(options.signed ?? payload))
  const result = await fetch(`http://127.0.0.1:${port}${options.path ?? "/clicks"}`, {
    method: "POST", body: payload, signal: AbortSignal.timeout(2_000), redirect: "error", keepalive: false, proxy: false,
    headers: {
      "content-type": "application/json", [pushHeaders.id]: id, [pushHeaders.timestamp]: timestamp,
      [pushHeaders.signature]: signature, ...options.headers,
    },
  }).catch((error: unknown) => {
    // Bun may close the connection while the client is still writing an oversized body.
    if (payload.length > pushBodyLimit && error instanceof Error && "code" in error && error.code === "ECONNRESET") {
      return null
    }
    throw error
  })
  if (!result) return "closed"
  await result.body?.cancel()
  return result.status
})

test("pilot requires an armed, authenticated click on the sole endpoint", () =>
  run(Effect.gen(function* () {
    const receiver = yield* PilotReceiver
    const { port } = receiver
    expect(yield* send(port)).toBe(401)
    expect((yield* Effect.flip(receiver.arm(expected))).kind).toBe("Conflict")
    yield* receiver.configure(Redacted.make(key))
    expect(yield* send(port)).toBe(403)
    expect((yield* Effect.flip(receiver.arm({ ...expected, action: "a".repeat(65) }))).kind).toBe("BadRequest")
    yield* receiver.arm(expected)
    expect(yield* send(port, { path: "/configure" })).toBe(404)
    expect(yield* send(port, { path: "/clicks?extra=1" })).toBe(404)
    expect(yield* send(port, { headers: { "content-type": "text/plain" } })).toBe(415)
    expect(yield* send(port, { headers: { "content-encoding": "gzip" } })).toBe(415)
    expect([413, "closed"]).toContain(yield* send(port, { body: "x".repeat(pushBodyLimit + 1) }))
    expect(yield* send(port, { body: body + " ", signed: body })).toBe(401)
    expect(yield* send(port, { key: rotated })).toBe(401)
    expect(yield* send(port, { age: 301 })).toBe(401)
    expect(yield* send(port, { age: -310 })).toBe(401)
    expect(yield* send(port, { id: "different" })).toBe(403)
    expect(yield* send(port, { body: body.replace('"update_id":1', '"update_id":1,"update_id":1') })).toBe(400)
    expect(yield* send(port, { body: body.replace('"is_bot":false', '"is_bot":true') })).toBe(400)
    for (const modified of [
      body.replace(expected.userId, "87654321"), body.replace(expected.chatId, "-10023456789"),
      body.replace('"message_id":19', '"message_id":20'), body.replace(expected.action, "wrong"),
    ]) expect(yield* send(port, { body: modified })).toBe(403)
    expect(yield* receiver.received()).toBeNull()
    yield* receiver.configure(Redacted.make(rotated))
    expect(yield* send(port)).toBe(401)
    expect(yield* send(port, { key: rotated })).toBe(403)
    yield* receiver.arm(expected)
    expect(yield* send(port, { key: rotated })).toBe(204)
    const receipt = yield* receiver.received()
    expect(receipt?.id === eventId && !receipt.retried && receipt.at <= Date.now()).toBe(true)
    expect((yield* Effect.flip(receiver.configure(Redacted.make("invalid")))).kind).toBe("BadRequest")
    expect(yield* receiver.received()).toBeNull()
    expect(yield* send(port, { key: rotated })).toBe(401)
  })))

test("a forced failure reserves one exact delivery, then accepts one retry under concurrency", () =>
  run(Effect.gen(function* () {
    const receiver = yield* PilotReceiver
    yield* receiver.configure(Redacted.make(key))
    yield* receiver.arm({ ...expected, failFirst: true })
    expect(yield* send(receiver.port)).toBe(503)
    expect(yield* receiver.received()).toBeNull()
    expect(yield* send(receiver.port, { body: body + " " })).toBe(409)
    expect(yield* send(receiver.port, { id: "another", body: body.replace(eventId, "another") })).toBe(409)
    expect(yield* receiver.received()).toBeNull()
    const attempts = yield* Effect.all([send(receiver.port, { age: 1 }), send(receiver.port)], { concurrency: 2 })
    expect(attempts).toEqual([204, 204])
    const receipt = yield* receiver.received()
    expect(receipt?.id === eventId && receipt.retried).toBe(true)
    expect(yield* send(receiver.port)).toBe(204)
    expect((yield* receiver.received()) === receipt).toBe(true)
  })))

test("pilot closes its listener and recognizes committed duplicates after reopening a private database", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gateway-receiver-"))
  const path = join(dir, "receiver.sqlite")
  try {
    const port = await run(Effect.gen(function* () {
      const receiver = yield* PilotReceiver
      yield* receiver.configure(Redacted.make(key))
      yield* receiver.arm(expected)
      expect(yield* send(receiver.port)).toBe(204)
      expect((yield* receiver.received())?.id === eventId).toBe(true)
      return receiver.port
    }), path)
    const closed = await fetch(`http://127.0.0.1:${port}/clicks`, {
      keepalive: false, proxy: false, redirect: "error", signal: AbortSignal.timeout(1_000),
    }).then(() => false, () => true)
    expect(closed).toBe(true)
    const stored = readFileSync(path)
    for (const value of [expected.userId, expected.chatId, expected.action, eventId, key, "test-sensitive"]) {
      expect(stored.includes(value)).toBe(false)
    }
    await run(Effect.gen(function* () {
      const receiver = yield* PilotReceiver
      yield* receiver.configure(Redacted.make(key))
      yield* receiver.arm(expected)
      expect(yield* send(receiver.port)).toBe(204)
      expect(yield* receiver.received()).toBeNull()
      expect(yield* send(receiver.port, { body: body + " " })).toBe(409)
      expect(yield* send(receiver.port, { id: "another", body: body.replace(eventId, "another") })).toBe(409)
    }), path)
  } finally {
    for (const suffix of ["", "-wal", "-shm"]) rmSync(path + suffix, { force: true })
    rmdirSync(dir)
  }
})
