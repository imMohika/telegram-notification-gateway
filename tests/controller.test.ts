import { expect, test } from "bun:test"
import { Effect, Fiber, Layer, Logger, Redacted } from "effect"
import { TestClock } from "effect/testing"
import { Bot } from "grammy"
import { pollController, wireController } from "../src/controller/index.ts"
import {
  GatewayError, Registry, Settings, methods, type Activity, type AdminCommand, type BotRecord,
  type CredentialRecord, type HistoryQuery, type Snapshot,
} from "../src/services/contracts.ts"
import { actor as admin, rejects, run, secret } from "./registry.fixture.ts"
import { fixture as httpFixture, fixtureTokens } from "./http.fixture.ts"

const robot = { id: 700, is_bot: true as const, first_name: "Controller", username: "controller_bot" }
const user = (id: number) => ({ id, first_name: "Test", is_bot: false })
const chat = (id: number) => ({ type: "private" as const, id, first_name: "Test" })

const settings = Layer.succeed(Settings, Settings.of({
  admins: new Set([admin, "43"]), publicOrigin: "https://gateway.example",
  controllerToken: Redacted.make("700:offline"), host: "127.0.0.1", port: 0, databasePath: ":memory:",
  hmacKey: Redacted.make("unused"), encryptionKey: Redacted.make("unused"),
}))

function fixture() {
  const managed: BotRecord = {
    id: "managed-uuid", telegramId: "100", username: "managed_bot", mode: "managed",
    status: "active", relayAuth: "key_required", revision: 3, replaces: null,
    policy: { methods: methods.slice(0, 5), chats: ["-123"], destinations: "allowlist", limit: 120 },
  }
  const relay: BotRecord = { ...managed, mode: "relay", id: "relay-uuid", telegramId: "101", username: "relay_bot" }
  const pending: BotRecord = {
    ...relay, id: "pending-uuid", status: "pending", revision: 1, telegramId: "102", username: "new_bot",
  }
  const key: CredentialRecord = {
    id: "credential-uuid", label: "Monitoring", kind: "virtual", status: "active", botIds: [managed.id],
    policy: { methods, destinations: "inherit", chats: [], limit: 30 },
    revision: 2, expiresAt: null, lastUsed: 1000,
  }
  const snapshot: Snapshot = { bots: [managed, relay, pending], credentials: [key], today: 7, failed: 2 }
  const events: Activity[] = Array.from({ length: 7 }, (_, n) => ({
    requestId: `request-${n}`, botId: managed.id, credentialId: key.id, at: n, method: "sendMessage",
    outcome: n === 0 ? "unknown" : "accepted", status: n === 0 ? 504 : 200, durationMs: 3, category: null,
  }))
  const changes: AdminCommand[] = []
  const filters: HistoryQuery[] = []
  const registry = Layer.succeed(Registry, Registry.of({
    snapshot: () => Effect.succeed(snapshot),
    ready: () => Effect.void,
    admin: (actor, command) => Effect.gen(function* () {
      expect(actor).toBe(admin)
      if ("target" in command && command.target.id === managed.id && command.target.revision !== managed.revision) {
        return yield* new GatewayError({ kind: "Forbidden" })
      }
      changes.push(command)
      return ["enroll", "issue", "rotate"].includes(command.op) ? Redacted.make("TEMPORARY_CODE") : null
    }),
    history: (query) => {
      filters.push(query)
      return Effect.succeed(events.slice(query.offset, query.offset + query.limit))
    },
    audits: () => Effect.succeed([{ actor: admin, target: "id", action: "approved", at: 12345 }]),
    record: () => Effect.void,
    prune: () => Effect.void,
    authenticate: () => Effect.die("Unexpected client authentication"),
    authorize: () => Effect.die("Unexpected client authorization"),
    authorizeQueued: () => Effect.die("Unexpected queued authorization"),
    enroll: () => Effect.die("Unexpected enrollment submission"),
    claim: () => Effect.die("Unexpected credential redemption"),
  }))
  return { managed, pending, snapshot, changes, filters, dependencies: Layer.merge(registry, settings) }
}

interface View {
  message_id: number
  text: string
  reply_markup: { inline_keyboard: Array<Array<{
    text: string; callback_data?: string; copy_text?: { text: string }
  }>> }
}

const harness = Effect.fn("test.controller")(function* (registry?: Registry["Service"]) {
  const data = fixture()
  const views: View[] = []
  const calls: string[] = []
  const poll = { inFlight: 0, max: 0, starts: 0, stopped: 0, conflict: false, started: Promise.withResolvers<void>() }
  let update = 0
  let messageId = 10
  const server = yield* Effect.acquireRelease(
    Effect.sync(() => Bun.serve({
      hostname: "127.0.0.1", port: 0,
      async fetch(req) {
        const method = new URL(req.url).pathname.split("/").at(-1) ?? ""
        calls.push(method)
        const ok = (result: unknown) => Response.json({ ok: true, result })
        if (method === "getMe") return ok(robot)
        if (method === "answerCallbackQuery") return ok(true)
        if (method === "getUpdates") {
          if (poll.conflict) {
            poll.conflict = false
            return Response.json({ ok: false, error_code: 409, description: "SENSITIVE_FIXTURE" }, { status: 409 })
          }
          poll.inFlight++
          poll.starts++
          poll.started.resolve()
          poll.max = Math.max(poll.max, poll.inFlight)
          return new Promise<Response>((resolve) => {
            req.signal.addEventListener("abort", () => {
              poll.inFlight--
              poll.stopped++
              resolve(ok([]))
            }, { once: true })
          })
        }
        if (method === "sendMessage" || method === "editMessageText") {
          const payload = await req.json() as View
          const message_id = method === "sendMessage" ? ++messageId : payload.message_id
          const view = { message_id, text: payload.text, reply_markup: payload.reply_markup }
          views.push(view)
          return ok({ ...view, chat: chat(Number(admin)), date: 1, from: robot })
        }
        return Response.json({ ok: false, error_code: 404, description: "Unexpected call" })
      },
    })),
    (instance) => Effect.promise(() => instance.stop(true)),
  )
  const bot = new Bot("700:offline", {
    client: { apiRoot: `http://127.0.0.1:${server.port}`, timeoutSeconds: 2 },
  })
  bot.botInfo = yield* Effect.promise(() => bot.api.getMe())
  const env = registry ? Layer.merge(Layer.succeed(Registry, registry), settings) : data.dependencies
  yield* wireController(bot).pipe(Effect.provide(env))
  const last = () => {
    const current = views.at(-1)
    if (!current) throw new Error("No controller view")
    return current
  }
  const send = (text: string, actor = Number(admin), group = false) => Effect.promise(() =>
    bot.handleUpdate({
      update_id: ++update,
      message: {
        date: 1, message_id: ++messageId, from: user(actor),
        chat: group ? { type: "group", title: "Group", id: -7 } : chat(actor), text,
        entities: text.startsWith("/") ? [{ type: "bot_command", offset: 0, length: text.length }] : [],
      },
    }))
  const lookup = (label: string) => {
    const key = last().reply_markup.inline_keyboard.flat().find((entry) => entry.text === label)
    if (!key?.callback_data) throw new Error(`Missing menu action "${label}"`)
    return key.callback_data
  }
  const press = (callback: string, actor = Number(admin), message_id = last().message_id) =>
    Effect.promise(() => bot.handleUpdate({
      update_id: ++update,
      callback_query: {
        id: String(update), chat_instance: "instance", from: user(actor), data: callback,
        message: { message_id, date: 1, chat: chat(actor), from: robot },
      },
    }))
  const choose = (label: string) => press(lookup(label))
  return { ...data, bot, poll, views, calls, last, send, press, lookup, choose }
})

test("malformed callback coordinates are declined before the menu parser", () =>
  Effect.runPromise(Effect.gen(function* () {
    const t = yield* harness()
    yield* t.send("/start")
    const original = t.lookup("Managed bots")
    for (const [index, value] of [[2, "tampered"], [1, "x"], [1, "-1"], [2, "0junk"], [1, "ff"]] as const) {
      const parts = original.split("/")
      parts[index] = value
      yield* t.press(parts.join("/"))
      expect(t.calls.at(-1)).toBe("answerCallbackQuery")
      expect(t.views.length).toBe(1)
    }
    yield* t.press(original)
    expect(t.views.length).toBe(2)
  }).pipe(Effect.scoped)))

test("rejects group, unauthorized, replayed, cross-admin, stale and expired input", () =>
  Effect.runPromise(Effect.gen(function* () {
    const t = yield* harness()
    yield* t.send("/start", 77)
    yield* t.send("/start", Number(admin), true)
    expect(t.views.length).toBe(0)
    yield* t.send("/start")
    expect(t.last().text).toContain("Sent today · 7")
    yield* t.choose("Managed bots")
    yield* t.choose("@managed_bot · active")
    yield* t.choose("Suspend")
    const confirmation = t.lookup("Confirm")
    yield* t.press(confirmation, 77)
    yield* t.press(confirmation, 43)
    yield* t.press(confirmation, Number(admin), 999)
    const altered = confirmation.split("/")
    altered[3] = "tampered"
    yield* t.press(altered.join("/"))
    expect(t.changes.length).toBe(0)
    yield* t.press(confirmation)
    yield* t.press(confirmation)
    expect(t.changes.map((change) => change.op)).toEqual(["suspend"])
    yield* t.choose("Retire")
    t.managed.revision++
    yield* t.choose("Confirm")
    expect(t.last().text).toContain("no longer")
    expect(t.changes.length).toBe(1)
    yield* t.send("/start")
    yield* t.choose("Relay allowlist")
    yield* t.choose("@new_bot · pending")
    yield* t.choose("Approve")
    const expired = t.lookup("Confirm")
    yield* TestClock.adjust("5 minutes")
    yield* t.press(expired)
    expect(t.changes.length).toBe(1)
  }).pipe(Effect.scoped, Effect.provide(TestClock.layer()))))

test("enrollment and approval expose only a one-use code and verified identity", () =>
  Effect.runPromise(Effect.gen(function* () {
    const t = yield* harness()
    yield* t.send("/start")
    yield* t.choose("Relay allowlist")
    yield* t.choose("Add bot")
    expect(t.last().text).toContain("/exchange/bots")
    expect(t.last().text).toContain("TEMPORARY_CODE")
    expect(t.last().reply_markup.inline_keyboard[0]?.[0]?.copy_text?.text).toBe("TEMPORARY_CODE")
    yield* t.choose("Review registrations")
    yield* t.choose("@new_bot · pending")
    expect(t.last().text).toContain(t.pending.telegramId)
    yield* t.choose("Approve")
    yield* t.choose("Cancel")
    yield* t.choose("Approve")
    yield* t.choose("Confirm")
    expect(t.changes.map((change) => change.op)).toEqual(["enroll", "approve"])
    yield* t.choose("@relay_bot · active")
    yield* t.choose("Allow token only")
    expect(t.last().text).toContain("without a key")
    yield* t.choose("Confirm")
    expect(t.changes.at(-1)?.op).toBe("auth")
    for (const view of t.views) {
      for (const key of view.reply_markup.inline_keyboard.flat()) {
        if (!key.callback_data) continue
        expect(Buffer.byteLength(key.callback_data)).toBeLessThanOrEqual(64)
        expect(/TEMPORARY_CODE|uuid|700:offline/.test(key.callback_data)).toBe(false)
      }
    }
  }).pipe(Effect.scoped)))

test("draft grants use typed prompts, narrow destinations, expiry, binding and confirmation", () =>
  Effect.runPromise(Effect.gen(function* () {
    const t = yield* harness()
    yield* t.send("/start")
    yield* t.choose("Credentials")
    yield* t.choose("New virtual token")
    yield* t.send("someone else", 77)
    yield* t.send("123:sensitive")
    yield* t.send("rk_" + "A".repeat(43))
    expect(t.last().text).toContain("credential label")
    yield* t.send("Build notifier")
    yield* t.choose("@managed_bot")
    yield* t.choose("Chat IDs")
    yield* t.send("-123, -123")
    expect(t.last().text).toContain("numeric")
    yield* t.send("-123, -456")
    yield* t.choose("Rate limit")
    yield* t.send("25")
    yield* t.choose("Methods")
    yield* t.choose("✓ sendPhoto")
    yield* t.choose("‹ Back")
    yield* t.choose("Expiry")
    yield* t.send("2")
    yield* t.choose("Review changes")
    expect(t.last().text).toContain("-123")
    expect(t.last().text).not.toContain("-456")
    expect(t.last().text).not.toContain("sendPhoto")
    expect(t.changes.length).toBe(0)
    yield* t.choose("Confirm")
    const issue = t.changes[0]
    if (issue?.op !== "issue") throw new Error("Expected an issue command")
    expect(issue.bots).toEqual([{ id: "managed-uuid", revision: 3 }])
    expect(issue.policy.limit).toBe(25)
    expect(issue.policy.chats).toEqual(["-123", "-456"])
    expect(issue.expiresAt).toBe(2 * 86_400_000)
    expect(t.last().text).toContain("/exchange/credentials")
    expect(t.views.every((view) => !view.text.includes("123:sensitive"))).toBe(true)
  }).pipe(Effect.scoped, Effect.provide(TestClock.layer()))))

test("paginates activity and checks the selected credential before rotation or revocation", () =>
  Effect.runPromise(Effect.gen(function* () {
    const t = yield* harness()
    yield* t.send("/start")
    yield* t.choose("Credentials")
    yield* t.choose("Monitoring · active")
    yield* t.choose("Activity")
    expect(t.last().text).toContain("Delivery unknown")
    yield* t.choose("Next ›")
    expect(t.filters.at(-1)).toEqual({ offset: 6, limit: 7, credentialId: "credential-uuid" })
    expect(t.last().text).toContain("request-6")
    yield* t.choose("‹ Back")
    yield* t.choose("Rotate")
    yield* t.choose("Confirm")
    expect(t.last().text).toContain("old credential")
    yield* t.choose("View credentials")
    yield* t.choose("Revoke")
    yield* t.choose("Confirm")
    expect(t.changes.map((command) => command.op)).toEqual(["rotate", "revoke"])
    yield* t.send("/start")
    yield* t.choose("Audit history")
    expect(t.last().text).toContain("approved")
  }).pipe(Effect.scoped)))

test("the polling fiber releases getUpdates on interruption before a restart", () =>
  Effect.runPromise(Effect.gen(function* () {
    const t = yield* harness()
    const waitFor = (condition: () => boolean) => Effect.gen(function* () {
      while (!condition()) yield* Effect.sleep("5 millis")
    }).pipe(Effect.timeout("1 second"))
    for (const iteration of [1, 2]) {
      const fiber = yield* pollController(t.bot).pipe(Effect.forkScoped)
      yield* waitFor(() => t.poll.starts === iteration)
      yield* Fiber.interrupt(fiber)
      yield* waitFor(() => t.poll.stopped === iteration)
    }
    expect(t.poll.max).toBe(1)
    expect(t.poll.inFlight).toBe(0)
    expect(t.calls).not.toContain("deleteWebhook")
  }).pipe(Effect.scoped)))

test("polling logs a sanitized conflict and retries without disturbing a webhook", () => {
  const warnings: string[] = []
  const warning = Promise.withResolvers<void>()
  const logger = Logger.make(({ message }) => {
    warnings.push(String(message))
    if (String(message).includes("webhook")) warning.resolve()
  })
  return Effect.runPromise(Effect.gen(function* () {
    const t = yield* harness()
    t.poll.conflict = true
    const fiber = yield* pollController(t.bot).pipe(Effect.forkScoped)
    yield* Effect.promise(() => warning.promise)
    expect(t.poll.starts).toBe(0)
    yield* TestClock.adjust("5 seconds")
    yield* Effect.promise(() => t.poll.started.promise)
    yield* Fiber.interrupt(fiber)
    expect(warnings.some((text) => text.includes("SENSITIVE_FIXTURE"))).toBe(false)
    expect(t.calls).not.toContain("deleteWebhook")
    expect(t.poll.starts).toBe(1)
  }).pipe(Effect.scoped, Effect.provide(Logger.layer([logger])), Effect.provide(TestClock.layer())))
})

test("Telegram menus administer real grants in SQLite without exposing the managed token", () =>
  run(Effect.gen(function* () {
    const registry = yield* Registry
    const t = yield* harness(registry)
    const code = () => secret(t.last().reply_markup.inline_keyboard[0]![0]!.copy_text!.text)
    yield* t.send("/start")
    yield* t.choose("Managed bots")
    yield* t.choose("Add bot")
    yield* registry.enroll(code(), secret("111:private-fixture"))
    yield* t.choose("Review registrations")
    yield* t.choose("@test_111 · pending")
    yield* t.choose("Approve")
    yield* t.choose("Confirm")
    yield* t.choose("@test_111 · active")
    yield* t.choose("Permissions")
    yield* t.choose("Chat IDs")
    yield* t.send("-101")
    yield* t.choose("Review changes")
    yield* t.choose("Confirm")
    yield* t.choose("Home")
    yield* t.choose("Credentials")
    yield* t.choose("New virtual token")
    yield* t.send("Canary")
    yield* t.choose("@test_111")
    yield* t.choose("Review changes")
    yield* t.choose("Confirm")
    const first = { token: yield* registry.claim(code()), key: null }
    yield* registry.authorize(first, "sendMessage", "-101")
    yield* rejects(registry.authorize(first, "sendMessage", "-102"), "Forbidden")
    yield* t.choose("View credentials")
    yield* t.choose("Canary · active")
    yield* t.choose("Rotate")
    yield* t.choose("Confirm")
    const second = { token: yield* registry.claim(code()), key: null }
    yield* rejects(registry.authenticate(first, "getMe"))
    yield* registry.authorize(second, "sendMessage", "-101")
    yield* t.choose("View credentials")
    yield* t.choose("Disable")
    yield* t.choose("Confirm")
    yield* rejects(registry.authenticate(second, "getMe"))
    yield* t.choose("Enable")
    yield* t.choose("Confirm")
    yield* registry.authenticate(second, "getMe")
    yield* t.choose("Revoke")
    yield* t.choose("Confirm")
    yield* rejects(registry.authenticate(second, "getMe"))
    const serialized = JSON.stringify(t.views)
    for (const value of ["111:private-fixture", Redacted.value(first.token), Redacted.value(second.token)]) {
      expect(serialized.includes(value)).toBe(false)
    }
  }).pipe(Effect.scoped)))

test("relay replacement requires approval and an explicit key rebind through the controller", () =>
  run(Effect.gen(function* () {
    const registry = yield* Registry
    const t = yield* harness(registry)
    const code = () => secret(t.last().reply_markup.inline_keyboard[0]![0]!.copy_text!.text)
    const original = secret("222:original")
    const replacement = secret("222:updated")
    yield* t.send("/start")
    yield* t.choose("Relay allowlist")
    yield* t.choose("Add bot")
    yield* registry.enroll(code(), original)
    yield* t.choose("Review registrations")
    yield* t.choose("@test_222 · pending")
    yield* t.choose("Approve")
    yield* t.choose("Confirm")
    yield* t.send("/start")
    yield* t.choose("Credentials")
    yield* t.choose("New relay key")
    yield* t.send("Relay deployment")
    yield* t.choose("@test_222")
    yield* t.choose("Continue")
    yield* t.choose("Review changes")
    yield* t.choose("Confirm")
    const key = yield* registry.claim(code())
    yield* registry.authenticate({ token: original, key }, "getMe")
    yield* t.send("/start")
    yield* t.choose("Relay allowlist")
    yield* t.choose("@test_222 · active")
    yield* t.choose("Replace token")
    yield* t.choose("Confirm")
    yield* registry.enroll(code(), replacement)
    yield* t.choose("Review registrations")
    yield* t.choose("@test_222 · pending")
    expect(t.last().text).toContain("removes existing relay key bindings")
    yield* t.choose("Approve")
    yield* t.choose("Confirm")
    yield* rejects(registry.authenticate({ token: original, key }, "getMe"))
    yield* rejects(registry.authenticate({ token: replacement, key }, "getMe"))
    yield* t.send("/start")
    yield* t.choose("Credentials")
    yield* t.choose("Relay deployment · active")
    yield* t.choose("Permissions")
    yield* t.choose("Bindings")
    yield* t.choose("@test_222")
    yield* t.choose("Continue")
    yield* t.choose("Review changes")
    yield* t.choose("Confirm")
    yield* registry.authenticate({ token: replacement, key }, "getMe")
  }).pipe(Effect.scoped)))

test("controller actions govern the next request through the live HTTP and SQLite layers", () =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const fx = yield* httpFixture
    const t = yield* harness(fx.registry).pipe(Effect.provideContext(fx.context))
    const allowed = "-10012345"
    const codes: string[] = []
    const exchangeHeader = () => {
      const code = t.last().reply_markup.inline_keyboard[0]?.[0]?.copy_text?.text
      if (!code) throw new Error("Missing exchange button")
      codes.push(code)
      return { authorization: "Bearer " + code }
    }
    const claim = Effect.fnUntraced(function* () {
      const headers = exchangeHeader()
      const response = yield* fx.call("/exchange/credentials", { method: "POST", headers })
      expect(response.status).toBe(200)
      expect(response.headers.get("cache-control")).toBe("no-store")
      const data = yield* Effect.promise(() => response.json() as Promise<{ result: { token: string } }>)
      expect((yield* fx.call("/exchange/credentials", { method: "POST", headers })).status).toBe(401)
      return secret(data.result.token)
    })
    const send = Effect.fnUntraced(function* (token: ReturnType<typeof secret>, expected: number, chatId = allowed) {
      const before = fx.upstream.calls
      const response = yield* fx.call("/bot" + Redacted.value(token) + "/sendMessage", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ chat_id: chatId, text: "PRIVATE_CONTROLLER_FIXTURE" }),
      })
      expect(response.status).toBe(expected)
      expect(fx.upstream.calls - before).toBe(expected === 200 ? 1 : 0)
      if (expected === 200) {
        expect(fx.upstream.lastId).toBe("103")
        expect(fx.upstream.lastMethod).toBe("sendMessage")
        const result = yield* Effect.promise(() => response.json() as Promise<{ result: { message_id: number } }>)
        expect(result.result.message_id).toBe(12)
      }
      const id = response.headers.get("x-request-id")
      if (!id) throw new Error("Missing request ID")
      return id
    })

    yield* t.send("/start")
    yield* t.choose("Managed bots")
    yield* t.choose("Add bot")
    const enrollment = yield* fx.call("/exchange/bots", {
      method: "POST",
      headers: { ...exchangeHeader(), "content-type": "application/json" },
      body: JSON.stringify({ token: fixtureTokens.managed }),
    })
    expect(enrollment.status).toBe(202)
    expect(fx.upstream.lastMethod).toBe("getMe")
    yield* t.choose("Review registrations")
    yield* t.choose("@test_103_bot · pending")
    yield* t.choose("Approve")
    yield* t.choose("Confirm")
    yield* t.choose("@test_103_bot · active")
    yield* t.choose("Permissions")
    yield* t.choose("Chat IDs")
    yield* t.send(allowed)
    yield* t.choose("Review changes")
    yield* t.choose("Confirm")
    yield* t.choose("Home")
    yield* t.choose("Credentials")
    yield* t.choose("New virtual token")
    yield* t.send("Production")
    yield* t.choose("@test_103_bot")
    yield* t.choose("Review changes")
    expect(t.last().text).toContain(allowed)
    yield* t.choose("Confirm")
    const first = yield* claim()
    const sent = yield* send(first, 200)
    const denied = yield* send(first, 403, "-10012346")
    yield* t.choose("View credentials")
    yield* t.choose("Production · active")
    yield* t.choose("Activity")
    for (const field of [sent, denied, "accepted · HTTP 200", "denied · HTTP 403"]) {
      expect(t.last().text).toContain(field)
    }
    yield* t.choose("‹ Back")
    yield* t.choose("Rotate")
    yield* t.choose("Confirm")
    yield* send(first, 200)
    const rotated = yield* claim()
    yield* send(first, 401)
    yield* send(rotated, 200)
    yield* t.choose("View credentials")
    yield* t.choose("Disable")
    yield* t.choose("Confirm")
    yield* send(rotated, 401)
    yield* t.choose("Enable")
    yield* t.choose("Confirm")
    yield* send(rotated, 200)
    yield* t.choose("Revoke")
    yield* t.choose("Confirm")
    yield* send(rotated, 401)
    yield* t.send("/start")
    expect(t.last().text).toContain("Active credentials · 0")
    expect(t.last().text).toContain("Sent today · 4")
    yield* t.choose("Audit history")
    for (const field of ["Administrator " + admin, "disable", "enable", "revoke"]) {
      expect(t.last().text).toContain(field)
    }
    expect(fx.upstream.mismatch).toBe(false)
    expect(fx.upstream.leakedHeader).toBe(false)
    expect(fx.upstream.calls).toBe(5)
    const telemetry = JSON.stringify([fx.logs, fx.spans.map((span) => Object.fromEntries(span.attributes))])
    const chatViews = JSON.stringify(t.views)
    for (const raw of [fixtureTokens.managed, Redacted.value(first), Redacted.value(rotated), "PRIVATE_CONTROLLER_FIXTURE"]) {
      expect(telemetry.includes(raw)).toBe(false)
      expect(chatViews.includes(raw)).toBe(false)
    }
    for (const code of codes) expect(telemetry.includes(code)).toBe(false)
  }))))
