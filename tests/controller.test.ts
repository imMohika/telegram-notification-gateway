import { deflateSync } from "node:zlib"
import { Channels } from "../src/inbound/channels.ts"
import { Intake } from "../src/inbound/intake.ts"
import { expect, test } from "bun:test"
import { Clock, Effect, Fiber, Layer, Logger, Redacted } from "effect"
import { SqlClient } from "effect/sql"
import { TestClock } from "effect/testing"
import { Bot } from "grammy"
import type { ChatShared, ManagedBotCreated, UsersShared, WidgetQuery } from "grammy/types"
import { showHome } from "../src/pilot/menu.ts"
import { controllerEntities } from "../src/controller/format.ts"
import { pollController, wireController } from "../src/controller/index.ts"
import { roleFor } from "../src/services/roles.ts"
import {
  GatewayError, Registry, Settings, methods, type Activity, type AdminCommand, type BotRecord,
  type CredentialRecord, type HistoryQuery, type Snapshot,
} from "../src/services/contracts.ts"
import { actor as admin, approve, rejects, run, secret, target } from "./registry.fixture.ts"
import { fixture as httpFixture, fixtureTokens, provision } from "./http.fixture.ts"
import { headers as miniHeaders, launch } from "./miniapp.fixture.ts"

const robot = { id: 700, is_bot: true as const, first_name: "Controller", username: "controller_bot", can_manage_bots: true }
const user = (id: number) => ({ id, first_name: "Test", is_bot: false })
const chat = (id: number) => ({ type: "private" as const, id, first_name: "Test" })

const configuration = Settings.of({
  admins: new Set([admin, "43"]), operators: new Set(["44"]), viewers: new Set(["45"]),
  publicOrigin: "https://gateway.example",
  controllerToken: Redacted.make("700:offline"), host: "127.0.0.1", port: 0, databasePath: ":memory:",
  hmacKey: Redacted.make("unused"), encryptionKey: Redacted.make("unused"),
})
const settings = Layer.succeed(Settings, configuration)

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
  const snapshot: Snapshot = {
    bots: [managed, relay, pending], credentials: [key], today: 7, failed: 2, denied: 1, failures: 0, unknown: 1,
  }
  const events: Activity[] = Array.from({ length: 7 }, (_, n) => ({
    requestId: `request-${n}`, botId: managed.id, credentialId: key.id, at: n, method: "sendMessage",
    outcome: n === 0 ? "unknown" : "accepted", status: n === 0 ? 504 : 200, durationMs: 3, category: null,
  }))
  const changes: AdminCommand[] = []
  const filters: HistoryQuery[] = []
  const registry = Layer.succeed(Registry, Registry.of({
    toolSessions: new Map(),
    lockdown: () => Effect.succeed({ revision: 0, active: false }),
    member: (id) => Effect.sync(() => {
      const role = roleFor(configuration, id)
      return role && { id, role, botIds: null, revision: 0 }
    }),
    snapshot: () => Effect.succeed(snapshot),
    ready: () => Effect.void,
    admin: (actor, command) => Effect.gen(function* () {
      expect(actor === admin || (actor === "44" && ["suspend", "disable"].includes(command.op))).toBe(true)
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
    exchangeId: () => Effect.succeed("11111111-2222-4333-8444-555555555555"),
    enroll: () => Effect.die("Unexpected enrollment submission"),
    claim: () => Effect.die("Unexpected credential redemption"),
  }))
  return { managed, pending, snapshot, changes, filters, dependencies: Layer.merge(registry, settings) }
}

interface View {
  protect_content?: boolean
  parse_mode?: string
  message_id: number
  text: string
  entities?: { type: string; language?: string; offset: number; length: number }[]
  reply_markup: {
    inline_keyboard: Array<Array<{ text: string; callback_data?: string; copy_text?: { text: string }; web_app?: { url: string } }>>
    keyboard?: Array<Array<{
      text: string
      request_chat?: { request_id: number; chat_is_channel: boolean }
      request_managed_bot?: { request_id: number }
      request_users?: { request_id: number; user_is_bot: boolean; max_quantity: number }
    }>>
    remove_keyboard?: boolean
  }
}

function checkClaimCommand(view: View) {
  const app = view.reply_markup.inline_keyboard[0]?.[0]?.web_app
  expect(app?.url === configuration.publicOrigin + "/miniapp/claim/11111111-2222-4333-8444-555555555555").toBe(true)
  const block = view.entities?.find((entity) => entity.type === "pre" && entity.language === "bash")
  if (!block) throw new Error("Missing monospaced claim command")
  const command = view.text.slice(block.offset, block.offset + block.length)
  expect(command.includes(`curl -sS -X POST '${configuration.publicOrigin}/exchange/credentials'`)).toBe(true)
  expect(command.includes('Authorization: Bearer $code')).toBe(true)
  expect(command.includes("TEMPORARY_CODE")).toBe(false)
  expect(view.reply_markup.inline_keyboard.flat().some((key) => key.text === "Copy command" && key.copy_text?.text === command)).toBe(true)
}

const harness = Effect.fn("test.controller")(function* (registry?: Registry["Service"]) {
  const data = fixture()
  const views: View[] = []
  const widgets = {
    html: "", states: [] as string[], answers: [] as string[], fail: false, polling: false,
  }
  const calls: string[] = []
  const managed = { requested: [] as number[], token: fixtureTokens.managed }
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
        if (method === "getManagedBotToken") {
          managed.requested.push((await req.json() as { user_id: number }).user_id)
          return ok(managed.token)
        }
        if (method === "answerCallbackQuery" || method === "deleteMessage") return ok(true)
        if (method === "sendWidget" || method === "editMessageWidgetData") {
          if (widgets.fail) return Response.json({ ok: false, error_code: 400, description: "Unavailable" })
          const body = await req.json() as View & {
            chat_data: string; html: string; allow_queries: boolean; protect_content: boolean
            is_shared?: boolean; public_data?: string
          }
          if (body.is_shared || body.public_data || Buffer.byteLength(body.chat_data) > 1024) {
            return Response.json({ ok: false, error_code: 400, description: "Invalid state" })
          }
          widgets.states.push(body.chat_data)
          if (method === "editMessageWidgetData") return ok(true)
          if (!body.protect_content || !body.allow_queries) return Response.json({ ok: false, error_code: 400 })
          widgets.html = body.html
          const view = { message_id: ++messageId, text: "", reply_markup: body.reply_markup }
          views.push(view)
          return ok({ ...view, chat: chat(Number(admin)), date: 1, from: robot })
        }
        if (method === "answerWidgetQuery") {
          widgets.answers.push((await req.json() as { data: string }).data)
          return ok(true)
        }
        if (method === "getUpdates") {
          widgets.polling = (await req.json() as { allowed_updates: string[] }).allowed_updates.includes("widget_query")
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
          const view = { ...payload, message_id }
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
  const service = (
    content: { chat_shared: ChatShared } | { managed_bot_created: ManagedBotCreated } | { users_shared: UsersShared },
    actor = Number(admin), id?: number,
  ) => Effect.promise(() => bot.handleUpdate({
    update_id: ++update,
    message: { date: 1, message_id: id ?? ++messageId, from: user(actor), chat: chat(actor), ...content },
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
  const choose = (label: string, actor = Number(admin)) => press(lookup(label), actor)
  const buttons = () => last().reply_markup.inline_keyboard.flat().map((button) => button.text)
  const copied = () => last().reply_markup.inline_keyboard.flat().find((key) => key.copy_text)?.copy_text?.text
  const state = () => JSON.parse(widgets.states.at(-1)!) as {
    key: string; rows: string[][]; title: string; detail: string; chart: { values: number[] }
  }
  const choice = (label: string) => {
    const { key, rows } = state()
    const index = rows.flat().indexOf(label)
    if (index < 0) throw new Error("Missing widget action " + label)
    return key + "." + index
  }
  const query = (value: string, override: Partial<WidgetQuery> = {}) => Effect.promise(() => bot.handleUpdate({
    update_id: ++update,
    widget_query: {
      id: String(update), chat_instance: "widget", from: user(Number(admin)), chat: chat(Number(admin)),
      message_id: last().message_id, type: { type: "data" }, data: value, ...override,
    },
  }))
  const tap = (label: string) => query(choice(label))
  return { ...data, bot, poll, views, calls, last, send, press, lookup, choose, buttons, copied, service, managedToken: managed,
    widgets, state, choice, query, tap }
})

test("Add bot hands off to native creation or optional token entry without issuing a code on a widget query", () =>
  Effect.runPromise(Effect.gen(function* () {
    const t = yield* harness()
    yield* t.send("/widget")
    yield* t.tap("Add bot")
    expect(t.buttons()).toContain("Connect an existing bot")
    expect(t.changes).toHaveLength(0)
    expect(t.widgets.states.some((data) => data.includes("setup="))).toBe(false)
    yield* t.choose("Connect an existing bot")
    expect(t.changes).toEqual([{ op: "enroll", mode: "managed" }])
  }).pipe(Effect.scoped)))

test("widgets navigate in place and hand unsaved permission drafts to the keyboard for confirmation", () =>
  Effect.runPromise(Effect.gen(function* () {
    const t = yield* harness()
    yield* t.send("/start")
    const old = t.lookup("Settings")
    yield* t.choose("Settings")
    yield* t.choose("Dashboard")
    expect(t.buttons()).toEqual(["Keyboard view"])
    const keyboard = t.lookup("Keyboard view")
    expect(Buffer.byteLength(t.widgets.html)).toBeLessThanOrEqual(32768)
    expect(deflateSync(t.widgets.html, { level: 9 }).length).toBeLessThanOrEqual(4096)
    expect(t.widgets.html.includes("TelegramWidget")).toBe(true)
    yield* t.press(old)
    const first = t.choice("Managed bots")
    yield* t.query(first)
    yield* t.query(first)
    expect(t.widgets.answers).toEqual(["updated", "expired"])
    for (const name of ["@managed_bot · active", "Permissions", "Text only", "Rate limit", "60"]) yield* t.tap(name)
    expect(t.widgets.states.length).toBe(7)
    expect(t.calls.filter((call) => call === "sendWidget")).toHaveLength(1)
    expect(t.changes).toHaveLength(0)
    yield* t.press(keyboard)
    expect(t.last().text.includes("60 units/min")).toBe(true)
    expect(t.last().text.includes("sendPhoto")).toBe(false)
    yield* t.choose("Widget view")
    yield* t.tap("Methods")
    yield* t.tap("sendPhoto")
    yield* t.tap("‹ Back")
    const review = t.choice("Review changes")
    yield* t.query(review)
    expect(t.widgets.answers.at(-1)).toBe("chat")
    expect(t.last().text.includes("sendPhoto")).toBe(true)
    expect(t.buttons()).toContain("Confirm")
    expect(t.buttons()).not.toContain("Widget view")
    yield* t.query(review)
    expect(t.changes).toHaveLength(0)
    yield* t.choose("Confirm")
    const command = t.changes[0]
    if (command?.op !== "botPolicy") throw new Error("Missing policy")
    expect(command.policy.methods).toEqual(["getMe", "sendMessage", "sendPhoto"])
    expect(command.policy.chats).toEqual(["-123"])
    expect(command.policy.limit).toBe(60)
  }).pipe(Effect.scoped, Effect.provide(TestClock.layer()))))

test("widgets reject cross-user, non-private, forged, shared, wrong-message and expired requests", () =>
  Effect.runPromise(Effect.gen(function* () {
    const t = yield* harness()
    yield* t.send("/widget", 77)
    expect(t.widgets.states).toHaveLength(0)
    yield* t.send("/widget")
    const value = t.choice("Managed bots")
    expect(Buffer.byteLength(value)).toBeLessThanOrEqual(64)
    yield* t.query(value, { from: user(43), chat: chat(43) })
    yield* t.query(value, { chat: { type: "group", id: -123, title: "group" } })
    yield* t.query(value, { message_id: 999 })
    yield* t.query(value, { widget_id: "shared" })
    yield* t.query(value, { inline_message_id: "inline" })
    yield* t.query("invalid")
    yield* TestClock.adjust("5 minutes")
    yield* t.query(value)
    expect(t.widgets.states).toHaveLength(1)
    expect(t.widgets.answers.every((reply) => reply === "expired")).toBe(true)
    yield* t.send("/widget", 45)
    expect(t.state().rows.flat()).not.toContain("Add bot")
    yield* t.query(t.choice("Managed bots"), { from: user(45), chat: chat(45) })
    yield* t.query(t.choice("@managed_bot · active"), { from: user(45), chat: chat(45) })
    expect(t.state().rows.flat()).not.toContain("Permissions")
    expect(t.changes).toHaveLength(0)
  }).pipe(Effect.scoped, Effect.provide(TestClock.layer()))))

test("widget failures preserve keyboard navigation and quick grant choices", () =>
  Effect.runPromise(Effect.gen(function* () {
    const t = yield* harness()
    t.widgets.fail = true
    yield* t.send("/widget")
    expect(t.buttons()).toContain("App access")
    t.widgets.fail = false
    yield* t.choose("App access")
    yield* t.choose("Connect an app")
    yield* t.send("Expiry test")
    yield* t.choose("@managed_bot")
    yield* t.choose("Expiry")
    yield* t.choose("7 days")
    yield* t.choose("Widget view")
    t.widgets.fail = true
    yield* t.tap("Text only")
    expect(t.last().text.includes("Widget unavailable")).toBe(true)
    yield* t.choose("Review changes")
    yield* t.choose("Confirm")
    const command = t.changes[0]
    if (command?.op !== "issue") throw new Error("Expected grant")
    expect(command.expiresAt).toBe(7 * 86_400_000)
    expect(command.policy.methods).toEqual(["getMe", "sendMessage"])
    expect(t.widgets.states.every((data) => !data.includes("TEMPORARY_CODE"))).toBe(true)
    expect(t.buttons()).not.toContain("Widget view")
  }).pipe(Effect.scoped, Effect.provide(TestClock.layer()))))

test("private rich sends respect both policies and expose denials in credential activity", () =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const fx = yield* httpFixture
    const { virtual } = yield* provision(fx)
    const t = yield* harness(fx.registry).pipe(Effect.provideContext(fx.context))
    const { bots, credentials } = yield* fx.registry.snapshot()
    const bot = bots.find((item) => item.mode === "managed")!
    const grant = credentials.find((item) => item.kind === "virtual")!
    const any = { destinations: "any", chats: [] } as const
    yield* fx.registry.admin(admin, {
      op: "credentialPolicy", target: target(grant), bots: [target(bot)], expiresAt: null,
      policy: { ...grant.policy, ...any, allowFormatting: false },
    })
    const send = () => fx.call("/bot" + virtual + "/sendRichMessage", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ chat_id: "5000000001", rich_message: { blocks: [{ type: "paragraph", text: "Test" }] } }),
    })
    const before = fx.upstream.calls
    expect((yield* send()).status).toBe(403)
    yield* fx.registry.admin(admin, {
      op: "botPolicy", target: target(bot), policy: { ...bot.policy, ...any, allowFormatting: true },
    })
    const denied = yield* send()
    expect(denied.status).toBe(403)
    expect(fx.upstream.calls).toBe(before)
    const id = denied.headers.get("x-request-id")!
    yield* t.send("/widget")
    for (const action of ["Managed bots", "@test_103_bot · active", "Credentials · 1", "SDK · active"]) yield* t.tap(action)
    expect(t.state().detail).toContain("sendRichMessage blocked")
    yield* t.tap("Activity")
    yield* t.tap("Denied")
    expect(t.state().detail).toContain(id)
    yield* t.choose("Keyboard view")
    expect(t.last().text).toContain(id)
    for (const label of ["‹ Back", "Why these permissions?"]) yield* t.choose(label)
    expect(t.last().text).toContain("sendRichMessage · Formatting blocked by credential")
    for (const label of ["‹ Back", "Permissions", "Content rules", "Permit formatting", "‹ Back", "Review changes", "Confirm"]) {
      yield* t.choose(label)
    }
    expect((yield* send()).status).toBe(200)
    expect(fx.upstream.calls).toBe(before + 1)
  }))))

test("scoped usage and activity filters work with SQLite and private widget queries", () =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const fx = yield* httpFixture
    const creds = yield* provision(fx)
    const t = yield* harness(fx.registry).pipe(Effect.provideContext(fx.context))
    const { bots, credentials } = yield* fx.registry.snapshot()
    const managed = bots.find((bot) => bot.mode === "managed")!
    const grant = credentials.find((item) => item.kind === "virtual")!
    const now = yield* Clock.currentTimeMillis
    const sample: Activity = {
      requestId: "yesterday", at: now - 86_400_000, method: "sendMessage", botId: managed.id,
      credentialId: grant.id, status: 200, outcome: "accepted", category: null, durationMs: 14,
    }
    yield* fx.registry.record(sample)
    yield* fx.registry.record({ ...sample, requestId: "refused", at: now, status: 403, outcome: "denied" })
    yield* fx.registry.record({ ...sample, requestId: "other", botId: bots.find((b) => b.mode === "relay")!.id,
      credentialId: null, at: now })
    yield* t.send("/widget")
    yield* t.tap("Usage chart")
    expect(t.state().chart.values.reduce((a, b) => a + b)).toBe(1)
    yield* t.tap("7 days")
    expect(t.state().chart.values).toEqual([0, 0, 0, 0, 0, 1, 1])
    yield* t.tap("‹ Back")
    yield* t.tap("Managed bots")
    yield* t.tap("@test_103_bot · active")
    yield* t.tap("Usage chart")
    yield* t.tap("30 days")
    expect(t.state().chart.values).toHaveLength(30)
    expect(t.state().chart.values.slice(-2)).toEqual([1, 0])
    yield* t.tap("‹ Back")
    yield* t.tap("Activity")
    yield* t.tap("Denied")
    yield* t.choose("Keyboard view")
    expect(t.last().text.includes("refused")).toBe(true)
    expect(t.last().text.includes("yesterday")).toBe(false)
    expect(t.last().text.includes("other")).toBe(false)
    yield* t.send("/widget")
    for (const action of ["App access", "SDK · active · @test_103_bot", "Usage chart", "7 days"]) yield* t.tap(action)
    expect(t.state().chart.values.slice(-2)).toEqual([1, 0])
    yield* t.send("/widget")
    yield* t.tap("Reports")
    expect(t.state().rows.flat().some((label) => label.includes("Alerts"))).toBe(false)
    yield* t.choose("Keyboard view")
    yield* t.choose("Notifications")
    expect(t.buttons()).toContain("Alerts · Off")
    for (const secret of [...Object.values(creds), ...Object.values(fixtureTokens), fx.origin]) {
      expect(t.widgets.states.some((state) => state.includes(secret))).toBe(false)
    }
  }))))

test("callback user selection is prompt-bound and saved only after keyboard review", () =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const fx = yield* httpFixture
    yield* provision(fx)
    const snapshot = yield* fx.registry.snapshot()
    const bot = snapshot.bots.find((b) => b.mode === "managed")!
    const grant = snapshot.credentials.find((c) => c.kind === "virtual")!
    yield* fx.registry.admin(admin, {
      op: "botPolicy", target: target(bot), policy: { ...bot.policy, methods },
    })
    const latest = yield* fx.registry.snapshot()
    const current = latest.bots.find((b) => b.id === bot.id)!
    const item = latest.credentials.find((c) => c.id === grant.id)!
    yield* fx.registry.admin(admin, {
      op: "credentialPolicy", target: target(item), policy: { ...item.policy, methods },
      bots: [target(current)], expiresAt: null,
    })
    const intake = yield* Intake.pipe(Effect.provideContext(fx.context))
    const channels = yield* Channels.pipe(Effect.provideContext(fx.context))
    const recipient = { botId: bot.id, credentialId: grant.id }
    yield* intake.configure(admin, target(current), true, 0)
    const t = yield* harness(fx.registry).pipe(Effect.provideContext(fx.context))
    yield* t.send("/widget")
    for (const action of ["Managed bots", "@test_103_bot · active", "Credentials · 1", "SDK · active",
      "Callback delivery", "Long polling", "Pick people"]) yield* t.tap(action)
    const prompt = t.last()
    const picker = prompt.reply_markup.keyboard?.[0]?.[0]?.request_users
    if (!picker) throw new Error("Missing native people picker")
    expect(picker.user_is_bot).toBe(false)
    expect(picker.max_quantity).toBe(10)
    const share = (request_id: number, ids = [123, 456]) => ({
      users_shared: { request_id, users: ids.map((user_id) => ({ user_id })) },
    })
    yield* t.service(share(0))
    yield* t.service(share(picker.request_id), 43)
    yield* t.service(share(picker.request_id, [123, 123]))
    yield* t.service(share(picker.request_id), Number(admin), prompt.message_id)
    expect(t.last() === prompt).toBe(true)
    yield* t.service(share(picker.request_id))
    expect(t.views.at(-2)?.reply_markup.remove_keyboard).toBe(true)
    expect(t.last().text.includes("123, 456")).toBe(true)
    yield* t.choose("Widget view")
    yield* t.tap("1 day")
    yield* t.tap("Continue")
    expect((yield* channels.status(recipient)).mode).toBeNull()
    yield* t.choose("Confirm")
    expect((yield* channels.status(recipient)).rules).toEqual({ users: ["123", "456"], singleUse: true, ttl: 86400 })
  }))))

test("viewers can inspect and operators can contain incidents without gaining owner privileges", () =>
  Effect.runPromise(Effect.gen(function* () {
    const t = yield* harness()
    for (const actor of [45, 44]) {
      const choose = (label: string) => t.choose(label, actor)
      yield* t.send("/start", actor)
      expect(t.last().text).toContain(actor === 45 ? "viewer" : "operator")
      yield* choose("My bots")
      expect(t.buttons()).not.toContain("Add a bot")
      expect(t.buttons()).not.toContain("Create a new bot")
      yield* choose("@managed_bot · active")
      expect(t.buttons()).not.toContain("Replace token")
      expect(t.buttons()).not.toContain("Bot settings")
      expect(t.buttons()).not.toContain("Send test")
      expect(t.buttons()).not.toContain("Permissions")
      expect(t.buttons()).not.toContain("Diagnostics")
      expect(t.buttons()).not.toContain("Retire")
      expect(t.buttons().includes("Suspend")).toBe(actor === 44)
      if (actor === 44) {
        yield* choose("Suspend")
        yield* t.press(t.lookup("Confirm"), 45)
        expect(t.changes.length).toBe(0)
        yield* choose("Confirm")
      }
      yield* choose("Home")
      yield* choose("App access")
      expect(t.buttons()).not.toContain("Connect relay app")
      yield* choose("Monitoring · active")
      expect(t.buttons()).toContain("Check permissions")
      expect(t.buttons()).not.toContain("App settings")
      expect(t.buttons()).not.toContain("Send test")
      expect(t.buttons()).not.toContain("Remove access")
      expect(t.buttons()).not.toContain("Replace access key")
      expect(t.buttons()).not.toContain("Diagnostics")
      expect(t.buttons().includes("Disable")).toBe(actor === 44)
      if (actor === 44) {
        yield* choose("Disable")
        yield* choose("Confirm")
      }
    }
    expect(t.changes.map(({ op }) => op)).toEqual(["suspend", "disable"])
  }).pipe(Effect.scoped)))

test("native chat picks are single-use, owner-bound drafts and require a separate policy confirmation", () =>
  Effect.runPromise(Effect.gen(function* () {
    const t = yield* harness()
    yield* t.send("/start")
    yield* t.choose("My bots")
    yield* t.choose("@managed_bot · active")
    yield* t.choose("Recipients")
    yield* t.choose("Pick a chat")
    const prompt = t.last()
    const [group, channel] = prompt.reply_markup.keyboard![0]!
    expect(group?.request_chat?.chat_is_channel).toBe(false)
    expect(channel?.request_chat?.chat_is_channel).toBe(true)
    const request_id = channel!.request_chat!.request_id
    expect(request_id).not.toBe(group?.request_chat?.request_id)
    const share = (id: number, chat_id = -1002026) => ({ chat_shared: { request_id: id, chat_id } })
    yield* t.service(share(0))
    yield* t.service(share(request_id), 43)
    yield* t.service(share(request_id, 44))
    yield* t.service(share(request_id), Number(admin), prompt.message_id)
    expect(t.last()).toBe(prompt)
    yield* t.service(share(request_id))
    expect(t.views.at(-2)?.reply_markup.remove_keyboard).toBe(true)
    expect(t.last().text).toContain("-123, -1002026")
    yield* t.service(share(request_id, -1004050))
    expect(t.last().text).not.toContain("-1004050")
    yield* t.choose("Pick a chat")
    yield* t.send("Cancel selection")
    expect(t.last().text).toContain("-123, -1002026")
    yield* t.choose("Review changes")
    expect(t.changes.length).toBe(0)
    yield* t.choose("Confirm")
    const change = t.changes.at(-1)
    if (change?.op !== "botPolicy") throw new Error("Expected a policy update")
    expect(change.policy.chats).toEqual(["-123", "-1002026"])
  }).pipe(Effect.scoped)))

test("permission picks retain inherited chats and earlier selections through review", () =>
  Effect.runPromise(Effect.gen(function* () {
    const t = yield* harness()
    yield* t.send("/start")
    for (const label of ["App access", "Monitoring · active", "Permissions", "Recipients"]) yield* t.choose(label)
    for (const chat_id of [-456, -789, -456]) {
      yield* t.choose("Pick a chat")
      const request_id = t.last().reply_markup.keyboard![0]![0]!.request_chat!.request_id
      yield* t.service({ chat_shared: { request_id, chat_id } })
      expect(t.last().text).toContain("-123, -456")
    }
    yield* t.choose("Pick users")
    const picker = t.last().reply_markup.keyboard![0]![0]!.request_users!
    expect(picker.user_is_bot).toBe(false)
    const users = { users_shared: { request_id: picker.request_id, users: [{ user_id: 555 }, { user_id: 777 }] } }
    const prompt = t.last()
    yield* t.service(users, 43)
    yield* t.service({ users_shared: { ...users.users_shared, request_id: 0 } })
    expect(t.last()).toBe(prompt)
    yield* t.service(users)
    yield* t.choose("Chat IDs")
    yield* t.send("@someone")
    expect(t.last().text).toContain("Pick users")
    yield* t.send("555, 888")
    expect(t.last().text).toContain("-123, -456, -789, 555, 777, 888")
    yield* t.choose("Remove destination")
    yield* t.choose("Remove -456")
    yield* t.choose("Review changes")
    expect(t.changes).toHaveLength(0)
    yield* t.choose("Confirm")
    const cmd = t.changes.at(-1)
    if (cmd?.op !== "credentialPolicy") throw Error("Expected credential update")
    expect(cmd.policy.chats).toEqual(["-123", "-789", "555", "777", "888"])
  }).pipe(Effect.scoped)))

test("destination edits preserve the draft on overflow and require explicit replacement or narrowing", () =>
  Effect.runPromise(Effect.gen(function* () {
    const t = yield* harness()
    yield* t.send("/start")
    for (const label of ["My bots", "@managed_bot · active", "Recipients", "Chat IDs"]) yield* t.choose(label)
    yield* t.send(Array.from({ length: 100 }, (_, i) => i + 1).join(","))
    expect(t.last().text).toContain("unchanged")
    yield* t.choose("‹ Back")
    expect(t.last().text).toContain("Destinations · -123")
    yield* t.choose("Chat IDs")
    yield* t.choose("Replace list")
    yield* t.send("456")
    expect(t.last().text).toContain("Destinations · 456")
    expect(t.last().text).not.toContain("-123")
    yield* t.choose("Other options")
    yield* t.choose("Any chat")
    yield* t.choose("Chat IDs")
    yield* t.send("-987")
    yield* t.choose("‹ Back")
    expect(t.last().text).toContain("Destinations · Any chat")
    yield* t.choose("Chat IDs")
    yield* t.send("-987")
    yield* t.choose("Use selected IDs")
    expect(t.last().text).toContain("Destinations · -987")
    yield* t.choose("Remove destination")
    yield* t.choose("Remove -987")
    expect(t.last().text).toContain("No destinations")
    expect(t.changes).toHaveLength(0)
  }).pipe(Effect.scoped)))

const created = (id: number) => ({
  managed_bot_created: { bot: { id, is_bot: true, first_name: "Fixture", username: "fixture_bot" } },
})

test("Telegram-managed creation verifies the selected token and waits for separate owner approval", () =>
  run(Effect.scoped(Effect.gen(function* () {
    const registry = yield* Registry
    const t = yield* harness(registry)
    yield* t.service(created(103))
    yield* t.send("/start")
    yield* t.choose("Connect your first bot")
    yield* t.choose("Create a new bot")
    const prompt = t.last()
    expect(prompt.reply_markup.keyboard?.[0]?.[0]?.request_managed_bot?.request_id).toBeGreaterThan(0)
    yield* t.service(created(103), 43)
    yield* t.service(created(103), 44)
    yield* t.service(created(103), Number(admin), prompt.message_id)
    yield* t.service(created(700))
    expect(t.last()).toBe(prompt)
    yield* t.service(created(103))
    expect(t.last().text).toContain("103")
    expect(t.managedToken.requested).toEqual([])
    const confirmation = t.lookup("Confirm")
    yield* t.press(confirmation)
    yield* t.press(confirmation)
    yield* t.service(created(103))
    expect(t.managedToken.requested).toEqual([103])
    const before = (yield* registry.snapshot()).bots
    expect(before.map(({ status }) => status)).toEqual(["pending"])
    expect(before[0]?.telegramId).toBe("103")
    expect(before[0]?.mode).toBe("managed")
    expect(t.last().text).toContain("Submission · " + before[0]!.id)
    yield* t.choose("Approve @test_103")
    expect((yield* registry.snapshot()).bots[0]?.status).toBe("active")
    expect(JSON.stringify(t.views).includes(t.managedToken.token)).toBe(false)
    expect(t.views.every((view) => !view.text.includes("ex_"))).toBe(true)
  }))))

test("native creation rejects expired prompts, disabled management and mismatched token identities", () =>
  run(Effect.scoped(Effect.gen(function* () {
    const registry = yield* Registry
    const t = yield* harness(registry)
    yield* t.send("/start")
    yield* t.choose("Connect your first bot")
    t.bot.botInfo = { ...t.bot.botInfo, can_manage_bots: false }
    yield* t.choose("Create a new bot")
    expect(t.last().text).toContain("@BotFather")
    yield* t.choose("Check again")
    yield* TestClock.adjust("5 minutes")
    yield* t.service(created(103))
    expect(t.last().text).toContain("This menu closed")
    expect(t.managedToken.requested).toEqual([])
    yield* t.send("/start")
    yield* t.choose("Connect your first bot")
    yield* t.choose("Create a new bot")
    yield* t.service(created(104))
    yield* t.choose("Confirm")
    expect(t.managedToken.requested).toEqual([104])
    expect(JSON.stringify(t.views).includes(t.managedToken.token)).toBe(false)
    expect((yield* registry.snapshot()).bots).toEqual([])
  }))))

test("the controller can review usage, change personal subscriptions and reject stale buttons", () =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const fx = yield* httpFixture
    const t = yield* harness(fx.registry).pipe(Effect.provideContext(fx.context))
    yield* t.send("/start")
    yield* t.choose("How it works")
    yield* t.choose("Settings")
    yield* t.choose("Activity")
    yield* t.choose("Reports")
    expect(t.last().text).toContain("Usage reports")
    yield* t.choose("Yesterday")
    expect(t.last().text).toContain("Daily usage · UTC")
    yield* t.choose("‹ Back")
    yield* t.choose("Last week")
    expect(t.last().text).toContain("Weekly usage · UTC")
    yield* t.send("/start")
    yield* t.choose("How it works")
    yield* t.choose("Settings")
    yield* t.choose("Notifications")
    const toggle = t.lookup("Daily · Off")
    yield* t.press(toggle)
    yield* t.press(toggle)
    expect(t.buttons()).toContain("Daily · On")
    yield* t.choose("Weekly · Off")
    yield* t.choose("Alerts · Off")
    yield* t.send("/start")
    yield* t.choose("How it works")
    yield* t.choose("Settings")
    yield* t.choose("Notifications")
    expect(t.buttons()).toContain("Daily · On")
    expect(t.buttons()).toContain("Weekly · On")
    expect(t.buttons()).toContain("Alerts · On")
    expect((yield* fx.registry.audits(0, 10)).filter((row) => row.action === "subscription")).toHaveLength(3)
    expect(fx.upstream.calls).toBe(0)
  }))))

test("the viewer simulator explains a destination denial and never dispatches", () =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const t = yield* harness()
    const viewer = 45
    yield* t.send("/start", viewer)
    for (const label of ["App access", "Monitoring · active", "Check permissions", "sendMessage"]) {
      yield* t.choose(label, viewer)
    }
    yield* t.send('{"chat_id":-777,"text":"synthetic"}', viewer)
    expect(t.last().text).toContain("Denied")
    expect(t.last().text).toContain("destination")
    expect(t.last().text).not.toContain("synthetic")
    yield* t.choose("Try again", viewer)
    yield* t.choose("sendMessage", viewer)
    yield* t.send('{"chat_id":-123,"text":"synthetic"}', viewer)
    expect(t.last().text).toContain("Allowed by the current policy")
    expect(t.changes).toEqual([])
  }))))

test("malformed callback coordinates are declined before the menu parser", () =>
  Effect.runPromise(Effect.gen(function* () {
    const t = yield* harness()
    yield* t.send("/start")
    const original = t.lookup("My bots")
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
    yield* t.choose("My bots")
    yield* t.choose("@managed_bot · active")
    yield* t.choose("Bot settings")
    yield* t.choose("Access controls")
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
    yield* t.choose("Bot settings")
    yield* t.choose("Access controls")
    yield* t.choose("Retire")
    t.managed.revision++
    yield* t.choose("Confirm")
    expect(t.last().text).toContain("no longer")
    expect(t.changes.length).toBe(1)
    yield* t.send("/start")
    yield* t.choose("My bots")
    yield* t.choose("@new_bot · pending")
    const expired = t.lookup("Approve @new_bot")
    yield* TestClock.adjust("5 minutes")
    yield* t.press(expired)
    expect(t.buttons()).toContain("My bots")
    expect(t.buttons()).toContain("Review bots · 1")
    yield* t.press(expired)
    expect(t.changes.length).toBe(1)
  }).pipe(Effect.scoped, Effect.provide(TestClock.layer()))))

test("controller formatting keeps UTF-16 offsets and literal punctuation in labels and IDs", () => {
  const title = "📬 Build_[west]* · Virtual token"
  const text = title + "\nReference · id_with-dashes\nFailures · 2   Denied · 3   Unknown · 1\nDestinations · -123, 456"
  expect(controllerEntities(text).map(({ type, offset, length }) => [type, text.slice(offset, offset + length)])).toEqual([
    ["bold", title], ["bold", "Reference"], ["code", "id_with-dashes"],
    ["bold", "Failures"], ["bold", "Denied"], ["bold", "Unknown"],
    ["bold", "Destinations"], ["code", "-123, 456"],
  ])
})

test("controller text stays copyable and styled across protected exchanges", () =>
  Effect.runPromise(Effect.gen(function* () {
    const t = yield* harness()
    const spans = (type: string) => {
      const view = t.last()
      return view.entities?.filter((e) => e.type === type).map((e) => view.text.slice(e.offset, e.offset + e.length)) ?? []
    }
    yield* t.send("/start")
    expect(t.last().protect_content).not.toBe(true)
    expect(spans("bold")).toContain("Notification gateway · Online")
    yield* t.choose("My bots")
    yield* t.choose("@managed_bot · active")
    expect(t.last().parse_mode).toBeUndefined()
    expect(spans("code")).toContain("100")
    expect(spans("bold")).toContain("Status")
    yield* t.choose("Home")
    yield* t.choose("Settings")
    yield* t.choose("Examples")
    expect(spans("pre").includes(t.copied()!)).toBe(true)
    yield* t.choose("‹ Back")
    yield* t.choose("‹ Back")
    yield* t.choose("My bots")
    const menu = t.last().message_id
    yield* t.choose("Add a bot")
    yield* t.choose("Connect an existing bot")
    const exchange = t.last().message_id
    expect(exchange).not.toBe(menu)
    expect(t.last().protect_content).toBe(true)
    expect(t.copied()).toBeUndefined()
    yield* t.choose("Use CLI or share code")
    expect(t.last().message_id).toBe(exchange)
    expect(spans("code").includes(t.copied()!)).toBe(true)
    yield* t.choose("Review bot")
    yield* t.choose("My bots")
    expect(t.last().message_id).not.toBe(exchange)
    expect(t.last().protect_content).not.toBe(true)
  }).pipe(Effect.scoped)))

test("enrollment and approval expose only a one-use code and verified identity", () =>
  Effect.runPromise(Effect.gen(function* () {
    const t = yield* harness()
    yield* t.send("/start")
    yield* t.choose("My bots")
    yield* t.choose("Add a bot")
    yield* t.choose("Advanced connection")
    yield* t.choose("Register a relay bot")
    const app = t.last().reply_markup.inline_keyboard[0]?.[0]?.web_app
    yield* t.choose("Use CLI or share code")
    expect(t.last().text).toContain("/exchange/bots")
    expect(t.last().text).toContain("TEMPORARY_CODE")
    expect(t.copied()).toBe("TEMPORARY_CODE")
    expect(app?.url === configuration.publicOrigin + "/miniapp/enroll/11111111-2222-4333-8444-555555555555").toBe(true)
    yield* t.choose("Review bot")
    yield* t.choose("My bots")
    yield* t.choose("@new_bot · pending")
    expect(t.last().text).toContain(t.pending.telegramId)
    yield* t.choose("Deny")
    yield* t.choose("Cancel")
    yield* t.choose("Approve @new_bot")
    expect(t.changes.map((change) => change.op)).toEqual(["enroll", "approve"])
    yield* t.choose("My bots")
    yield* t.choose("@relay_bot · active")
    yield* t.choose("Bot settings")
    yield* t.choose("Access controls")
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

test("new app grants follow bot changes unless an owner chooses exceptions", () =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const t = yield* harness()
    yield* t.send("/start")
    yield* t.choose("App access")
    yield* t.choose("Connect an app")
    yield* t.send("Build notifier")
    yield* t.choose("@managed_bot")
    expect(t.last().text).toContain("Inherit methods")
    yield* t.choose("Review changes")
    expect(t.last().text).toContain("sendMessage")
    expect(t.last().text).toContain("120 units/min")
    expect(t.changes).toHaveLength(0)
    yield* t.choose("Confirm")
    const grant = t.changes[0]
    if (grant?.op !== "issue") throw new Error("Missing grant")
    expect(grant.policy).toEqual({ methods: [], deniedMethods: [], destinations: "inherit", chats: [], limit: "inherit" })
  }))))

test("restoring inheritance on an existing app requires review and keeps expiry and bindings", () =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const t = yield* harness()
    yield* t.send("/start")
    for (const label of ["App access", "Monitoring · active", "Permissions", "Content rules",
      "Block formatting", "‹ Back", "Inherit bot permissions", "Review changes"]) yield* t.choose(label)
    expect(t.last().text).toContain("Formatting inherited")
    expect(t.last().text).toContain("120 units/min")
    expect(t.changes).toHaveLength(0)
    yield* t.choose("Confirm")
    const edit = t.changes[0]
    if (edit?.op !== "credentialPolicy") throw new Error("Missing grant update")
    expect(edit.policy).toEqual({ methods: [], deniedMethods: [], destinations: "inherit", chats: [], limit: "inherit" })
    expect(edit.expiresAt).toBeNull()
    expect(edit.bots).toEqual([{ id: "managed-uuid", revision: 3 }])
  }))))

test("draft grants use typed prompts, narrow destinations, expiry, binding and confirmation", () =>
  Effect.runPromise(Effect.gen(function* () {
    const t = yield* harness()
    yield* t.send("/start")
    yield* t.choose("App access")
    yield* t.choose("Connect an app")
    yield* t.send("someone else", 77)
    yield* t.send("123:sensitive")
    yield* t.send("rk_" + "A".repeat(43))
    expect(t.last().text).toContain("Name this app")
    yield* t.send("Build notifier")
    yield* t.choose("@managed_bot")
    yield* t.choose("Recipients")
    yield* t.choose("Chat IDs")
    yield* t.send("-123, -123")
    expect(t.last().text).toContain("numeric")
    yield* t.send("-123, -456")
    yield* t.choose("More permissions")
    yield* t.choose("Customize")
    yield* t.choose("Rate limit")
    yield* t.send("25")
    yield* t.choose("Methods")
    yield* t.choose("sendPhoto · inherit")
    yield* t.choose("Deny")
    yield* t.choose("‹ Back")
    yield* t.choose("‹ Back")
    yield* t.choose("Expiry")
    yield* t.send("2")
    yield* t.choose("Review changes")
    const [effective, app] = t.last().text.split("App policy")
    expect(effective).toContain("-123")
    expect(effective).not.toContain("-456")
    expect(effective).not.toContain("sendPhoto")
    expect(app).toContain("-456")
    expect(app).toContain("Deny · sendPhoto")
    expect(t.changes.length).toBe(0)
    yield* t.choose("Confirm")
    const issue = t.changes[0]
    if (issue?.op !== "issue") throw new Error("Expected an issue command")
    expect(issue.bots).toEqual([{ id: "managed-uuid", revision: 3 }])
    expect(issue.policy.limit).toBe(25)
    expect(issue.policy.chats).toEqual(["-123", "-456"])
    expect(issue.expiresAt).toBe(2 * 86_400_000)
    yield* t.choose("Use CLI or share code")
    checkClaimCommand(t.last())
    yield* t.choose("View apps")
    expect(t.buttons()).toContain("Refresh")
    expect(t.buttons()).not.toContain("Build notifier · active")
    expect(t.views.every((view) => !view.text.includes("123:sensitive"))).toBe(true)
  }).pipe(Effect.scoped, Effect.provide(TestClock.layer()))))

test("paginates activity and checks the selected credential before rotation or revocation", () =>
  Effect.runPromise(Effect.gen(function* () {
    const t = yield* harness()
    yield* t.send("/start")
    yield* t.choose("App access")
    yield* t.choose("Monitoring · active")
    yield* t.choose("Activity")
    expect(t.last().text).toContain("Delivery unknown")
    yield* t.choose("Next ›")
    expect(t.filters.at(-1)).toEqual({ offset: 6, limit: 7, credentialId: "credential-uuid" })
    expect(t.last().text).toContain("request-6")
    yield* t.choose("‹ Back")
    yield* t.choose("App settings")
    yield* t.choose("Replace access key")
    yield* t.choose("Confirm")
    expect(t.last().text).toContain("old credential")
    yield* t.choose("Use CLI or share code")
    checkClaimCommand(t.last())
    yield* t.choose("View apps")
    yield* t.choose("Remove access")
    yield* t.choose("Confirm")
    expect(t.changes.map((command) => command.op)).toEqual(["rotate", "revoke"])
    yield* t.send("/start")
    yield* t.choose("Activity")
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
    expect(t.widgets.polling).toBe(true)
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
    const code = () => secret(t.copied()!)
    yield* t.send("/start")
    yield* t.choose("Connect your first bot")
    yield* t.choose("Connect an existing bot")
    yield* t.choose("Use CLI or share code")
    yield* registry.enroll(code(), secret("111:private-fixture"))
    yield* t.choose("Review bot")
    yield* t.choose("Approve @test_111")
    yield* t.choose("Chat IDs")
    yield* t.send("-101")
    yield* t.choose("Continue")
    yield* t.choose("Review changes")
    yield* t.choose("Confirm")
    yield* t.choose("Home")
    yield* t.choose("App access")
    yield* t.choose("Connect an app")
    yield* t.send("Canary")
    yield* t.choose("@test_111")
    yield* t.choose("Review changes")
    yield* t.choose("Confirm")
    yield* t.choose("Use CLI or share code")
    const first = { token: yield* registry.claim(code()), key: null }
    yield* registry.authorize(first, "sendMessage", "-101")
    yield* rejects(registry.authorize(first, "sendMessage", "-102"), "Forbidden")
    yield* t.choose("View apps")
    yield* t.choose("Canary · active")
    yield* t.choose("App settings")
    yield* t.choose("Replace access key")
    yield* t.choose("Confirm")
    yield* t.choose("Use CLI or share code")
    const second = { token: yield* registry.claim(code()), key: null }
    yield* rejects(registry.authenticate(first, "getMe"))
    yield* registry.authorize(second, "sendMessage", "-101")
    yield* t.choose("View apps")
    yield* t.choose("Disable")
    yield* t.choose("Confirm")
    yield* rejects(registry.authenticate(second, "getMe"))
    yield* t.choose("App settings")
    yield* t.choose("Enable")
    yield* t.choose("Confirm")
    yield* registry.authenticate(second, "getMe")
    yield* t.choose("App settings")
    yield* t.choose("Remove access")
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
    const code = () => secret(t.copied()!)
    const original = secret("222:original")
    const replacement = secret("222:updated")
    yield* t.send("/start")
    yield* t.choose("Connect your first bot")
    yield* t.choose("Advanced connection")
    yield* t.choose("Register a relay bot")
    yield* t.choose("Use CLI or share code")
    yield* registry.enroll(code(), original)
    yield* t.choose("Review bot")
    yield* t.choose("Approve @test_222")
    yield* t.send("/start")
    yield* t.choose("App access")
    yield* t.choose("Connect relay app")
    yield* t.send("Relay deployment")
    yield* t.choose("@test_222")
    yield* t.choose("Continue")
    yield* t.choose("Review changes")
    yield* t.choose("Confirm")
    yield* t.choose("Use CLI or share code")
    const key = yield* registry.claim(code())
    yield* registry.authenticate({ token: original, key }, "getMe")
    yield* t.send("/start")
    yield* t.choose("My bots")
    yield* t.choose("@test_222 · active")
    yield* t.choose("Bot settings")
    yield* t.choose("Access controls")
    yield* t.choose("Replace token")
    yield* t.choose("Confirm")
    yield* t.choose("Use CLI or share code")
    yield* registry.enroll(code(), replacement)
    yield* t.choose("Review bot")
    expect(t.last().text).toContain("removes existing relay key bindings")
    yield* t.choose("Review replacement")
    yield* t.choose("Confirm")
    yield* rejects(registry.authenticate({ token: original, key }, "getMe"))
    yield* rejects(registry.authenticate({ token: replacement, key }, "getMe"))
    yield* t.send("/start")
    yield* t.choose("App access")
    yield* t.choose("Relay deployment · active")
    yield* t.choose("Permissions")
    yield* t.choose("Customize")
    yield* t.choose("Connected bots")
    yield* t.choose("@test_222")
    yield* t.choose("Continue")
    yield* t.choose("Review changes")
    yield* t.choose("Confirm")
    yield* registry.authenticate({ token: replacement, key }, "getMe")
  }).pipe(Effect.scoped)))

test("first notification uses the verified bot, keeps named recipients and sends once after review", () =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const fx = yield* httpFixture
    const t = yield* harness(fx.registry).pipe(Effect.provideContext(fx.context))
    const choose = Effect.fnUntraced(function* (...labels: string[]) {
      for (const label of labels) yield* t.choose(label)
    })
    const initData = launch(yield* Clock.currentTimeMillis)
    const submit = (label: string, input: object) => {
      const url = t.last().reply_markup.inline_keyboard.flat().find((button) => button.text === label)?.web_app?.url
      if (!url) throw new Error("Missing secure form")
      return fx.call(new URL(url).pathname, {
        method: "POST", headers: miniHeaders, body: JSON.stringify({ initData, ...input }),
      })
    }

    yield* t.send("/start")
    expect(t.buttons()).toEqual(["Connect your first bot", "How it works"])
    yield* choose("Connect your first bot", "Connect an existing bot")
    expect(t.copied()).toBeUndefined()
    yield* choose("Review bot", "‹ Back")
    expect((yield* submit("Connect securely", { token: fixtureTokens.managed })).status).toBe(202)
    const other = yield* fx.registry.admin(admin, { op: "enroll", mode: "relay" })
    yield* fx.registry.enroll(other!, secret(fixtureTokens.plain))
    yield* choose("Review bot", "Approve @test_103_bot")
    expect(t.last().text).toContain("2 of 4")
    expect(t.buttons()).not.toContain("Continue")
    yield* choose("Pick users")
    const people = t.last().reply_markup.keyboard![0]![0]!.request_users!
    expect(people).toMatchObject({ request_name: true })
    yield* t.service({ users_shared: {
      request_id: people.request_id, users: [{ user_id: 333, first_name: "Mina", last_name: "Test" }],
    } })
    yield* choose("Pick a chat")
    const group = t.last().reply_markup.keyboard![0]![0]!.request_chat!
    expect(group).toMatchObject({ request_title: true })
    yield* t.service({ chat_shared: { request_id: group.request_id, chat_id: -10012345, title: "Test team" } })
    yield* choose("Continue")
    expect(t.buttons()).toContain("✓ Text only")
    yield* choose("Text + media", "‹ Back")
    expect(t.last().text).toContain("Mina Test · 333")
    expect(t.last().text).toContain("Test team · -10012345")
    yield* choose("Continue")
    expect(t.buttons()).toContain("✓ Text + media")
    yield* choose("Text only", "Review changes", "Confirm")
    const { bots } = yield* fx.registry.snapshot()
    const bot = bots.find((item) => item.status === "active")!
    expect(bot.telegramId).toBe("103")
    expect(bot.policy.chats).toEqual(["333", "-10012345"])
    expect(bot.policy.methods).toEqual(["getMe", "sendMessage"])
    expect(JSON.stringify(bot).includes("Test team")).toBe(false)
    expect(t.last().text).toContain("4 of 4")
    yield* choose("Connect an app")
    yield* t.send("Build alerts")
    expect(t.buttons()).toEqual(["Review changes", "Expiry", "Edit access", "Cancel"])
    yield* choose("Edit access", "‹ Back", "Review changes", "Confirm")
    expect(t.copied()).toBeUndefined()
    yield* choose("I saved the key")
    expect(t.buttons()).not.toContain("Send test")
    yield* choose("‹ Back")
    const duplicate = yield* fx.registry.admin(admin, {
      op: "issue", kind: "virtual", label: "Build alerts", bots: [target(bot)],
      policy: { ...bot.policy, chats: ["333"] }, expiresAt: null,
    })
    yield* fx.registry.claim(duplicate!)
    const claim = yield* submit("Get app key", {})
    expect(claim.status).toBe(200)
    const data = yield* Effect.promise(() => claim.json() as Promise<{ result: { token: string } }>)
    yield* choose("I saved the key")
    expect(t.last().text).toContain("Build alerts · active")
    expect(t.last().text).toContain("Reference · ")
    const calls = fx.upstream.calls
    yield* choose("Send test", "-10012345", "Cancel", "333")
    expect(t.last().text).toContain("Recipient · 333")
    expect(fx.upstream.calls).toBe(calls)
    const confirm = t.lookup("Confirm")
    yield* t.press(confirm)
    expect(t.last().text).toContain("Test delivered")
    yield* t.press(confirm)
    expect(fx.upstream.calls).toBe(calls + 1)
    expect(fx.upstream.lastMethod).toBe("sendMessage")
    expect(JSON.stringify(t.views).includes(data.result.token)).toBe(false)
    expect(JSON.stringify(t.views).includes(fixtureTokens.managed)).toBe(false)
  }))))

test("bot shortcuts recover saved progress and a paused app invalidates a reviewed test", () =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const fx = yield* httpFixture
    const t = yield* harness(fx.registry).pipe(Effect.provideContext(fx.context))
    const { registry } = fx
    const code = yield* registry.admin(admin, { op: "enroll", mode: "managed" })
    yield* registry.enroll(code!, secret(fixtureTokens.managed))
    yield* t.send("/start")
    yield* t.choose("Review bots · 1")
    yield* t.choose("Approve @test_103_bot")
    yield* t.send("/start")
    yield* t.choose("Choose recipients · @test_103_bot")
    yield* t.choose("Chat IDs")
    yield* t.send("-10012345")
    for (const label of ["Continue", "Review changes", "Confirm"]) yield* t.choose(label)
    yield* t.send("/start")
    yield* t.choose("Connect app · @test_103_bot")
    yield* t.choose("Connect an app")
    yield* t.send("Release alerts")
    for (const label of ["Review changes", "Confirm", "Use CLI or share code"]) yield* t.choose(label)
    yield* registry.claim(secret(t.copied()!))
    yield* t.choose("‹ Back")
    expect(t.buttons()).toContain("Send test")
    expect(t.copied()).toBeUndefined()
    const { credentials } = yield* registry.snapshot()
    yield* t.send("/start")
    expect(t.buttons()).toEqual(["My bots", "App access", "Activity", "Settings", "Add a bot"])
    yield* t.choose("My bots")
    yield* t.choose("@test_103_bot · active")
    expect(t.buttons()).not.toContain("Continue setup")
    expect(t.buttons()).not.toContain("Replace token")
    yield* t.choose("Send test")
    expect(t.last().text).toContain("Release alerts")
    expect(t.last().text).toContain("Recipient · -10012345")
    const calls = fx.upstream.calls
    yield* registry.admin(admin, { op: "disable", target: target(credentials[0]!) })
    yield* t.choose("Confirm")
    expect(fx.upstream.calls).toBe(calls)
    yield* t.send("/start")
    yield* t.choose("My bots")
    yield* t.choose("@test_103_bot · active")
    expect(t.buttons()).not.toContain("Send test")
    expect(t.last().text).toContain("No active app")
  }))))

test("controller actions govern the next request through the live HTTP and SQLite layers", () =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const fx = yield* httpFixture
    const t = yield* harness(fx.registry).pipe(Effect.provideContext(fx.context))
    const allowed = "-10012345"
    const codes: string[] = []
    const exchangeHeader = () => {
      const code = t.copied()
      if (!code) throw new Error("Missing exchange button")
      codes.push(code)
      return { authorization: "Bearer " + code }
    }
    const claim = Effect.fnUntraced(function* () {
      const headers = exchangeHeader()
      const app = t.last().reply_markup.inline_keyboard[0]?.[0]?.web_app
      const id = yield* fx.registry.exchangeId(secret(t.copied()!))
      expect(app?.url.endsWith("/miniapp/claim/" + id)).toBe(true)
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
    yield* t.choose("Connect your first bot")
    yield* t.choose("Connect an existing bot")
    yield* t.choose("Use CLI or share code")
    const enrollment = yield* fx.call("/exchange/bots", {
      method: "POST",
      headers: { ...exchangeHeader(), "content-type": "application/json" },
      body: JSON.stringify({ token: fixtureTokens.managed }),
    })
    expect(enrollment.status).toBe(202)
    expect(fx.upstream.lastMethod).toBe("getMe")
    yield* t.choose("Review bot")
    yield* t.choose("Approve @test_103_bot")
    yield* t.choose("Chat IDs")
    yield* t.send(allowed)
    yield* t.choose("Continue")
    yield* t.choose("Review changes")
    yield* t.choose("Confirm")
    yield* t.choose("Home")
    yield* t.choose("App access")
    yield* t.choose("Connect an app")
    yield* t.send("Production")
    yield* t.choose("@test_103_bot")
    yield* t.choose("Review changes")
    expect(t.last().text).toContain(allowed)
    yield* t.choose("Confirm")
    yield* t.choose("Use CLI or share code")
    const first = yield* claim()
    const sent = yield* send(first, 200)
    const denied = yield* send(first, 403, "-10012346")
    yield* t.choose("View apps")
    yield* t.choose("Production · active")
    yield* t.choose("Activity")
    for (const field of [sent, denied, "accepted · HTTP 200", "denied · HTTP 403"]) {
      expect(t.last().text).toContain(field)
    }
    yield* t.choose("‹ Back")
    yield* t.choose("App settings")
    yield* t.choose("Replace access key")
    yield* t.choose("Confirm")
    yield* send(first, 200)
    yield* t.choose("Use CLI or share code")
    const rotated = yield* claim()
    yield* send(first, 401)
    yield* send(rotated, 200)
    yield* t.choose("View apps")
    yield* t.choose("Disable")
    yield* t.choose("Confirm")
    yield* t.choose("App settings")
    yield* send(rotated, 401)
    yield* t.choose("Enable")
    yield* t.choose("Confirm")
    yield* t.choose("App settings")
    yield* send(rotated, 200)
    yield* t.choose("Remove access")
    yield* t.choose("Confirm")
    yield* send(rotated, 401)
    yield* t.send("/start")
    expect(t.last().text).toContain("Active apps · 0")
    expect(t.last().text).toContain("Sent today · 4")
    yield* t.choose("Activity")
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

test("the paired private start opens a working management keyboard without a second command", () =>
  Effect.runPromise(Effect.gen(function* () {
    const t = yield* harness()
    const owner = {
      userId: admin,
      start: Redacted.make({
        update_id: 99,
        message: {
          message_id: 10, date: 1, from: { ...user(Number(admin)), is_bot: false }, chat: chat(Number(admin)),
          text: "/start pairing_code", entities: [{ type: "bot_command", offset: 0, length: 6 }],
        },
      } as const),
    }
    expect((yield* Effect.flip(showHome(t.bot, { ...owner, userId: "999" }))).kind).toBe("Menu")
    expect(t.views.length).toBe(0)
    const navigated = yield* showHome(t.bot, owner)
    expect(t.calls.filter((name) => name === "sendMessage")).toHaveLength(1)
    expect(t.buttons()).toContain("My bots")
    expect(t.buttons()).toContain("App access")
    yield* t.choose("Settings")
    expect(t.last().text).toContain("Gateway settings")
    yield* t.choose("‹ Back")
    yield* navigated.pipe(Effect.timeout("1 second"))
    expect(t.buttons()).toContain("My bots")
  }).pipe(Effect.scoped)))

test("guided setup saves approval separately, resumes after cancellation and issues a restricted grant", () =>
  run(Effect.scoped(Effect.gen(function* () {
    const registry = yield* Registry
    for (const mode of ["managed", "relay"] as const) {
      const t = yield* harness(registry)
      const managed = mode === "managed"
      const id = managed ? "1531" : "1532"
      const token = secret(id + ":private-fixture")
      const code = () => secret(t.copied()!)
      const choose = Effect.fnUntraced(function* (...labels: string[]) {
        for (const label of labels) yield* t.choose(label)
      })
      yield* t.send("/start")
      if (managed) expect(t.buttons()).toEqual(["Connect your first bot", "How it works"])
      if (managed) yield* choose("Connect your first bot", "Connect an existing bot")
      else yield* choose("Add a bot", "Advanced connection", "Register a relay bot")
      yield* choose("Use CLI or share code")
      yield* registry.enroll(code(), token)
      yield* choose("Review bot", "Approve @test_" + id)
      expect(t.last().text).toContain("Choose recipients")
      yield* choose("Chat IDs")
      yield* t.send("-201")
      yield* choose("Cancel")
      const approved = (yield* registry.snapshot()).bots.find((bot) => bot.telegramId === id)!
      expect(approved.policy.chats).toEqual([])
      yield* choose("Continue setup", "Chat IDs")
      yield* t.send("-202")
      yield* choose("Continue", "Customize", "Presets", "Text notifications", "Apply to draft", "Review changes", "Confirm")
      expect(t.last().text).toContain("4 of 4")
      yield* choose("Connect an app")
      yield* t.send(mode + " deployment")
      yield* choose("Expiry")
      yield* t.send("1")
      yield* choose("Review changes")
      expect(t.last().text).toContain("4 of 4")
      yield* choose("Why these permissions?")
      expect(t.last().text).toContain("sendPhoto · Blocked by bot")
      yield* choose("‹ Back", "Confirm", "Use CLI or share code")
      const grant = yield* registry.claim(code())
      const auth = managed ? { token: grant, key: null } : { token, key: grant }
      yield* registry.authorize(auth, "sendMessage", "-202")
      yield* rejects(registry.authorize(auth, "sendMessage", "-201"), "Forbidden")
      yield* rejects(registry.authorize(auth, "sendPhoto", "-202"), "Forbidden")
      yield* choose("View apps")
      // The default menu hash for Refresh with one bound credential contains NUL.
      expect(t.last().reply_markup.inline_keyboard.flat().every((key) =>
        !key.callback_data || /^[\x20-\x7e]{1,64}$/.test(key.callback_data))).toBe(true)
      yield* choose(mode + " deployment · active", "‹ Back")
      expect(t.last().text).toContain("bound to @test_" + id)
      yield* TestClock.adjust("1 day")
      yield* rejects(registry.authorize(auth, "sendMessage", "-202"))
      expect(JSON.stringify(t.views).includes(Redacted.value(grant))).toBe(false)
      expect(JSON.stringify(t.views).includes(Redacted.value(token))).toBe(false)
    }
  }))))

test("relay setup handles expired codes, denied registrations and explicit token-only confirmation", () =>
  run(Effect.scoped(Effect.gen(function* () {
    const registry = yield* Registry
    const t = yield* harness(registry)
    const code = () => secret(t.copied()!)
    const token = secret("1581:private-fixture")
    const choose = Effect.fnUntraced(function* (...labels: string[]) {
      for (const label of labels) yield* t.choose(label)
    })
    yield* t.send("/start")
    yield* choose("Connect your first bot", "Advanced connection", "Register a relay bot", "Use CLI or share code")
    const expired = code()
    yield* TestClock.adjust("4 minutes")
    yield* choose("‹ Back")
    yield* TestClock.adjust("1 minute")
    yield* choose("Use CLI or share code")
    expect(t.copied()).toBeUndefined()
    expect(t.buttons()).toContain("New link")
    yield* rejects(registry.enroll(expired, token))
    yield* t.send("/start")
    yield* choose("Connect your first bot", "Advanced connection", "Register a relay bot", "Use CLI or share code")
    yield* registry.enroll(code(), token)
    yield* choose("Review bot", "Deny", "Confirm")
    expect((yield* registry.snapshot()).bots).toHaveLength(0)
    yield* choose("Add a bot", "Advanced connection", "Register a relay bot", "Use CLI or share code")
    yield* registry.enroll(code(), token)
    yield* choose("Review bot", "Approve @test_1581", "Chat IDs")
    yield* t.send("-300")
    yield* choose("Continue", "Review changes", "Confirm", "Allow token only")
    expect(t.last().text).toContain("without a key")
    yield* rejects(registry.authenticate({ token, key: null }, "getMe"))
    yield* choose("Confirm")
    yield* registry.authorize({ token, key: null }, "sendMessage", "-300")
    yield* rejects(registry.authorize({ token, key: null }, "sendMessage", "-301"), "Forbidden")
  }))))

test("member selection binds one private picker, scopes the operator and invalidates a pending action on removal", () =>
  run(Effect.scoped(Effect.gen(function* () {
    const registry = yield* Registry
    const assigned = yield* approve("managed", secret("1601:synthetic"))
    yield* approve("managed", secret("1602:synthetic"))
    const t = yield* harness(registry)
    yield* t.send("/start")
    yield* t.choose("Settings")
    yield* t.choose("Members")
    yield* t.choose("Choose user")
    const picker = t.last()
    const request = picker.reply_markup.keyboard![0]![0]!.request_users!
    expect(request.user_is_bot).toBe(false)
    expect(request.max_quantity).toBe(1)
    const share = (request_id: number, ids: number[]) => ({ users_shared: {
      request_id, users: ids.map((user_id) => ({ user_id })),
    } })
    const actor = 778
    yield* t.service(share(-request.request_id, [actor]))
    yield* t.service(share(request.request_id, [actor, 779]))
    expect(t.last()).toBe(picker)
    yield* t.service(share(request.request_id, [actor]))
    expect(t.views.at(-2)?.reply_markup.remove_keyboard).toBe(true)
    expect(t.last().text).toContain("Telegram ID 778")
    yield* t.choose("Operator")
    yield* t.choose("@test_1601")
    yield* t.choose("Review operator")
    expect(yield* registry.member("778")).toBeUndefined()
    yield* t.choose("Confirm")
    expect((yield* registry.member("778"))?.botIds).toEqual([assigned.id])
    yield* t.send("/start", actor)
    expect(t.last().text).toContain("Active bots · 1")
    for (const label of ["Audit history", "Members", "Reports", "Notifications", "Usage chart"]) {
      expect(t.buttons()).not.toContain(label)
    }
    yield* t.send("/widget", actor)
    expect(t.state().rows.flat()).not.toContain("Usage chart")
    expect(t.state().rows.flat()).not.toContain("Reports")
    yield* t.choose("Keyboard view", actor)
    yield* t.choose("My bots", actor)
    expect(t.buttons()).not.toContain("@test_1602 · active")
    yield* t.choose("@test_1601 · active", actor)
    yield* t.choose("Suspend", actor)
    const stale = t.lookup("Confirm")
    const message = t.last().message_id
    yield* t.send("/start")
    for (const label of ["Settings", "Members", "778 · operator", "Remove", "Confirm"]) yield* t.choose(label)
    expect(yield* registry.member("778")).toBeUndefined()
    const count = t.views.length
    yield* t.press(stale, actor, message)
    yield* t.send("/start", actor)
    expect(t.views.length).toBe(count)
    expect((yield* registry.snapshot()).bots.find((bot) => bot.id === assigned.id)?.status).toBe("active")
  }))))

test("attention filters match UTC counts and Back keeps inventory position", () =>
  run(Effect.scoped(Effect.gen(function* () {
    const registry = yield* Registry
    const first = yield* approve("managed", secret("1771:synthetic"))
    for (let i = 2; i < 8; i++) yield* approve("managed", secret("177" + i + ":synthetic"))
    for (const outcome of ["denied", "failed", "rejected", "unknown", "accepted"] as const) {
      yield* registry.record({
        at: 0, botId: first.id, credentialId: null, requestId: "req-" + outcome, outcome, status: 400,
        method: "sendMessage", durationMs: 1, category: null,
      })
    }
    const t = yield* harness(registry)
    yield* t.send("/start")
    expect(t.last().text).toContain("Failures · 2   Denied · 1   Unknown · 1")
    yield* t.choose("Needs attention · 4")
    expect(t.last().text).not.toContain("req-accepted")
    yield* t.choose("Unknown")
    expect(t.last().text).toContain("req-unknown")
    expect(t.last().text).not.toContain("req-denied")
    yield* t.choose("Audit history")
    yield* t.choose("‹ Back")
    expect(t.last().text).toContain("req-unknown")
    expect(t.last().text).not.toContain("req-denied")
    yield* t.choose("‹ Back")
    yield* t.choose("My bots")
    yield* t.choose("Next ›")
    yield* t.choose("@test_1771 · active")
    yield* t.choose("‹ Back")
    expect(t.buttons()).toContain("‹ Previous")
    expect(t.buttons()).not.toContain("Next ›")
    yield* TestClock.adjust("1 day")
    yield* t.send("/start")
    expect(t.buttons()).not.toContain("Needs attention · 4")
    yield* t.choose("Settings")
    yield* t.choose("Examples")
    const text = t.copied()!
    expect(text.includes("<TOKEN>") && text.includes("<CHAT_ID>")).toBe(true)
    expect(text.length).toBeLessThanOrEqual(256)
    yield* t.choose("‹ Back")
    expect(t.last().text).toContain("Gateway settings")
  }))))

test("a relay grant requires visiting every binding before confirmation and shows individual caps", () =>
  run(Effect.scoped(Effect.gen(function* () {
    const registry = yield* Registry
    const bot = yield* approve("relay", secret("1831:synthetic"))
    yield* registry.admin(admin, {
      op: "botPolicy", target: target(bot), policy: { ...bot.policy, methods: ["getMe"], limit: 3 },
    })
    yield* approve("relay", secret("1832:synthetic"))
    const t = yield* harness(registry)
    yield* t.send("/start")
    yield* t.choose("App access")
    yield* t.choose("Connect relay app")
    yield* t.send("Shared relay")
    for (const label of ["@test_1831", "@test_1832", "Continue", "Review changes"]) yield* t.choose(label)
    expect(t.buttons()).not.toContain("Confirm")
    expect(t.last().text).toContain("Limit · 3 units/min")
    yield* t.choose("Next ›")
    expect(t.last().text).toContain("Limit · 120 units/min")
    expect(t.buttons()).toContain("Confirm")
    yield* t.choose("Cancel")
    expect((yield* registry.snapshot()).credentials).toHaveLength(0)
  }))))

test("owner incident references open scoped activity and a delivery test sends only on explicit confirmation", () =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const fx = yield* httpFixture
    const keys = yield* provision(fx)
    const t = yield* harness(fx.registry).pipe(Effect.provideContext(fx.context))
    const { bots, credentials } = yield* fx.registry.snapshot()
    const managed = bots.find((item) => item.mode === "managed")!
    const virtual = credentials.find((item) => item.kind === "virtual")!
    const choose = Effect.fnUntraced(function* (...labels: string[]) {
      for (const label of labels) yield* t.choose(label)
    })
    yield* fx.registry.record({
      botId: managed.id, credentialId: virtual.id, requestId: "incident-case", at: 1,
      method: "sendMessage", outcome: "rejected", status: 401, durationMs: 1, category: null,
    }).pipe(Effect.provideContext(fx.context))
    yield* t.send("/start")
    yield* choose("My bots", "@test_103_bot · active")
    expect(t.buttons()).toContain("Bot settings")
    yield* choose("Activity", "Incidents")
    const row = t.buttons().find((label) => label.startsWith("bot disconnected · "))!
    expect(t.last().text).toContain("@test_103_bot")
    const id = t.last().text.split("Reference · ")[1]!
    expect(fx.logs.some((entry) => entry.includes(id))).toBe(true)
    yield* choose(row, "Activity")
    expect(t.last().text).toContain("incident-case")
    yield* choose("‹ Back", "Diagnostics")
    const before = fx.upstream.calls
    expect(t.buttons()).not.toContain("Test delivery")
    yield* t.choose("Choose destination")
    yield* t.send("-10012345")
    yield* t.choose("Test delivery")
    expect(t.last().text).toContain("consumes quota")
    expect(t.last().text).toContain("SDK")
    expect(t.last().text).toContain("-10012345")
    yield* choose("Cancel", "Test delivery")
    expect(fx.upstream.calls).toBe(before)
    const confirm = t.lookup("Confirm")
    yield* t.press(confirm)
    yield* t.press(confirm)
    expect(fx.upstream.calls).toBe(before + 1)
    expect(t.last().text).toContain("Test delivered")
    expect(JSON.stringify(t.views).includes(keys.virtual)).toBe(false)
    expect(JSON.stringify(t.views).includes(fixtureTokens.managed)).toBe(false)
  }))))

test("interactive grants expose intake, delivery and permitted clickers on the binding and review", () =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const fx = yield* httpFixture
    yield* provision(fx)
    const t = yield* harness(fx.registry).pipe(Effect.provideContext(fx.context))
    const managed = (yield* fx.registry.snapshot()).bots.find((item) => item.mode === "managed")!
    yield* fx.registry.admin(admin, {
      op: "botPolicy", target: target(managed), policy: { ...managed.policy, methods },
    })
    const virtual = (yield* fx.registry.snapshot()).credentials.find((item) => item.kind === "virtual")!
    yield* fx.registry.admin(admin, {
      op: "credentialPolicy", target: target(virtual), policy: { ...virtual.policy, methods }, expiresAt: null,
      bots: [{ id: managed.id, revision: managed.revision + 1 }],
    })
    const choose = Effect.fnUntraced(function* (...labels: string[]) {
      for (const label of labels) yield* t.choose(label)
    })
    yield* t.send("/start")
    yield* choose("My bots", "@test_103_bot · active", "Bot settings", "Callbacks", "Enable callbacks", "Confirm",
      "‹ Back", "‹ Back", "Apps · 1", "SDK · active", "App settings")
    expect(t.buttons()).toContain("Diagnostics")
    yield* choose("Callback delivery", "Long polling", "Specific user IDs")
    yield* t.send("803,804")
    yield* choose("Continue", "Confirm", "‹ Back")
    expect(t.last().text).toContain("Delivery · Long polling")
    expect(t.last().text).toContain("Allowed clickers · 803, 804")
    const before = fx.upstream.calls
    yield* choose("‹ Back", "Permissions", "Review changes")
    expect(t.last().text).toContain("Allowed clickers · 803, 804")
    expect(fx.upstream.calls).toBe(before)
  }))))

test("long network reviews reveal the full change before confirmation and the menu remains usable", () =>
  run(Effect.scoped(Effect.gen(function* () {
    const bot = yield* approve("managed", secret("1901:synthetic"))
    const registry = yield* Registry
    const sql = yield* SqlClient.SqlClient
    const values = Array.from({ length: 64 }, (_, n) =>
      "2001:0db8:ffff:ffff:ffff:ffff:ffff:" + n.toString(16).padStart(4, "0") + "/128")
    yield* sql`INSERT INTO networks (scope, id, cidrs) VALUES ('bot', ${bot.id}, ${JSON.stringify(values)})`
    const t = yield* harness(registry)
    yield* t.send("/start")
    yield* t.choose("My bots")
    yield* t.choose("@test_1901 · active")
    yield* t.choose("Bot settings")
    yield* t.choose("Networks")
    yield* t.choose("Remove network · " + values[0])
    expect(t.buttons()).not.toContain("Confirm")
    yield* t.choose("Next part ›")
    expect(t.last().text).toContain(values.at(-1)!)
    yield* t.choose("‹ Previous part")
    yield* t.choose("Next part ›")
    yield* t.choose("Confirm")
    expect(t.last().text).toContain("Network policy saved")
    expect(t.views.every((view) => view.text.length <= 4096)).toBe(true)
    const [row] = yield* sql<{ cidrs: string }>`SELECT cidrs FROM networks`
    expect(JSON.parse(row!.cidrs)).toEqual(values.slice(1))
  }))))

test("owner lockdown cancels only after confirmation and the simulator reflects recovery", () =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const fx = yield* httpFixture
    yield* provision(fx)
    const t = yield* harness(fx.registry).pipe(Effect.provideContext(fx.context))
    const choose = Effect.fnUntraced(function* (...labels: string[]) {
      for (const label of labels) yield* t.choose(label)
    })
    const before = fx.upstream.calls
    yield* t.send("/start")
    yield* choose("Settings", "Emergency stop", "Start lockdown", "Cancel")
    expect((yield* fx.registry.lockdown(admin, "gateway", "")).active).toBe(false)
    yield* choose("Emergency stop", "Start lockdown", "Confirm")
    expect((yield* fx.registry.lockdown(admin, "gateway", "")).active).toBe(true)
    const simulate = Effect.fnUntraced(function* () {
      yield* t.send("/start")
      yield* choose("My bots", "@test_103_bot · active", "Apps · 1", "SDK · active", "Check permissions", "getMe")
    })
    yield* simulate()
    expect(t.last().text.toLowerCase().includes("lockdown is active")).toBe(true)
    yield* t.send("/start")
    yield* choose("Settings", "Emergency stop", "End lockdown", "Confirm")
    yield* simulate()
    expect(t.last().text).toContain("Allowed by the current policy")
    expect(fx.upstream.calls).toBe(before)
  }))))

test("signed tools follow the current controller menu and reject stale reviews and mismatched scopes", () =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const fx = yield* httpFixture
    yield* provision(fx)
    const t = yield* harness(fx.registry).pipe(Effect.provideContext(fx.context))
    const now = yield* Clock.currentTimeMillis
    const calls = fx.upstream.calls
    const app = (purpose: string) => {
      const url = t.last().reply_markup.inline_keyboard[0]?.[0]?.web_app?.url
      if (!url) throw new Error("Missing controller Mini App")
      const { pathname, search, hash } = new URL(url)
      expect(pathname.startsWith("/miniapp/" + purpose + "/") && !search && !hash).toBe(true)
      return pathname
    }
    const post = (path: string, input: object = {}, actor = admin) => fx.call(path, {
      method: "POST", headers: miniHeaders, body: JSON.stringify({ initData: launch(now, actor), ...input }),
    })
    yield* t.send("/start")
    yield* t.choose("My bots")
    yield* t.choose("@test_103_bot · active")
    yield* t.choose("Bot settings")
    const edit = app("permissions")
    expect((yield* post(edit, { action: "load" }, "100")).status).toBe(401)
    expect((yield* post(edit.replace("/permissions/", "/activity/"))).status).toBe(401)
    expect((yield* post(edit, { action: "load" })).status).toBe(200)
    const review = yield* post(edit, {
      action: "review", methods: ["getMe"], destinations: "allowlist", chats: [], limit: 7,
    })
    expect(review.status).toBe(200)
    const { result } = yield* Effect.promise(() => review.json() as Promise<{ result: { reviewId: string } }>)
    yield* t.choose("‹ Back")
    yield* t.choose("Activity")
    const activity = app("activity")
    expect((yield* post(edit, { action: "save", reviewId: result.reviewId })).status).toBe(401)
    expect((yield* post(activity)).status).toBe(200)
    expect((yield* post(activity, { botId: "another" })).status).toBe(403)
    yield* t.send("/start")
    expect((yield* post(activity)).status).toBe(401)
    yield* t.choose("My bots")
    yield* t.choose("@test_101_bot · active")
    yield* t.choose("Check permissions")
    const simulator = app("simulator")
    expect((yield* post(simulator)).status).toBe(200)
    expect((yield* post(simulator, { method: "getMe", json: "{}" })).status).toBe(200)
    const current = fx.registry.toolSessions.get(admin)!
    current.expires = now
    expect((yield* post(simulator)).status).toBe(401)
    expect(fx.upstream.calls).toBe(calls)
    for (const path of [edit, activity, simulator]) {
      const response = yield* fx.call(path)
      const html = yield* Effect.promise(() => response.text())
      expect(html.includes("const miniApp =") && !html.includes("{{bridge}}") && !html.includes("{{nonce}}")).toBe(true)
    }
  }))))
