import { expect, test } from "bun:test"
import { mkdtempSync, readFileSync, rmSync, rmdirSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { SqliteClient } from "@effect/sql-sqlite-bun"
import { Effect, Exit, Fiber, Layer, Redacted } from "effect"
import { FetchHttpClient } from "effect/http"
import { SqlClient } from "effect/sql"
import { TestClock } from "effect/testing"
import { MigrationLive } from "../src/database/migrations.ts"
import { Intake, IntakeLive } from "../src/inbound/intake.ts"
import { VaultLive } from "../src/security/vault.ts"
import { Registry, Settings, type Secret } from "../src/services/contracts.ts"
import { LimitsLive } from "../src/services/limits.ts"
import { RegistryLive } from "../src/services/registry.ts"
import { TelegramLive } from "../src/telegram/transport.ts"
import { actor, approve, rejects, secret, syntheticSettings, target } from "./registry.fixture.ts"

const token = secret("4301:approved_canary")
const replacement = secret("4301:replacement_canary")
const secretHeader = "X-Telegram-Bot-Api-Secret-Token"
const query = {
  id: "12345678", chat_instance: "-332211", data: "button_handle",
  from: { id: 7199254740991, is_bot: false, first_name: "Jo", username: "jool", language_code: "en-US" },
  message: { message_id: 13, date: 123456, text: "private text", chat: { id: -1000000000001, type: "supergroup" } },
}
const update = { update_id: 42, callback_query: query }

class Webhooks {
  methods: string[] = []
  url = ""
  header = ""
  fault: "lost" | "redirect" | "stalled" | "refused" | "oversized" | null = null
  inspected?: () => Promise<void>
  readonly fetch = Object.assign(async (input: unknown, init?: RequestInit) => {
    const url = new URL(String(input))
    const [, raw, method] = /^\/bot([^/]+)\/(\w+)$/.exec(url.pathname) ?? []
    expect(url.origin === "https://api.telegram.org" && url.search === "").toBe(true)
    expect([Redacted.value(token), Redacted.value(replacement)].includes(raw ?? "")).toBe(true)
    expect(init?.method).toBe("POST")
    expect(init?.credentials).toBe("omit")
    expect(init?.redirect).toBe("manual")
    for (const key of ["authorization", "cookie", "traceparent"]) expect(new Headers(init?.headers).has(key)).toBe(false)
    if (method === "getMe") return Response.json({ ok: true, result: { id: 4301, is_bot: true, username: "demo_bot" } })
    this.methods.push(method ?? "")
    if (method === "getWebhookInfo") {
      await this.inspected?.()
      if (this.fault === "redirect") return Response.redirect("https://elsewhere.invalid/")
      if (this.fault === "stalled") return new Response(new ReadableStream())
      if (this.fault === "oversized") return Response.json({ ok: true, result: { url: "", extra: "x".repeat(65_536) } })
      return Response.json({ ok: true, result: { url: this.url, pending_update_count: 0 } })
    }
    const body = JSON.parse(new TextDecoder().decode(init?.body as Uint8Array))
    expect(body.drop_pending_updates).toBe(false)
    if (this.fault === "refused") return Response.json({ ok: false, error_code: 400, description: "refused" })
    if (method === "setWebhook") {
      expect(body.allowed_updates).toEqual(["callback_query"])
      expect(/^https:\/\/example\.invalid\/telegram\/[a-zA-Z0-9_-]{43}$/.test(body.url)).toBe(true)
      expect(/^[a-zA-Z0-9_-]{43}$/.test(body.secret_token) && !body.url.includes(body.secret_token)).toBe(true)
      this.url = body.url
      this.header = body.secret_token
    } else {
      expect(method).toBe("deleteWebhook")
      this.url = this.header = ""
    }
    if (this.fault === "lost") throw new Error("synthetic lost reply")
    return Response.json({ ok: true, result: true })
  }, { preconnect: fetch.preconnect })

  post(body: unknown = update) {
    return new Request(this.url, {
      method: "POST", headers: { "Content-Type": "application/json", [secretHeader]: this.header },
      body: typeof body === "string" ? body : JSON.stringify(body),
    })
  }
}

function run<A, E>(
  hooks: Webhooks, program: Effect.Effect<A, E, Intake | Registry | SqlClient.SqlClient>,
  filename = ":memory:", overrides: Partial<Settings["Service"]> = {},
) {
  const db = MigrationLive.pipe(Layer.provideMerge(SqliteClient.layer({ filename, foreignKeys: true })))
  const settings = Layer.succeed(Settings, { ...syntheticSettings(filename), ...overrides })
  const services = Layer.merge(IntakeLive, RegistryLive).pipe(
    Layer.provideMerge(LimitsLive),
    Layer.provideMerge([db, TelegramLive, VaultLive]),
    Layer.provide([FetchHttpClient.layer, settings]),
    Layer.provide(Layer.succeed(FetchHttpClient.Fetch, hooks.fetch)),
  )
  return Effect.runPromise(program.pipe(Effect.provide(services), Effect.provide(TestClock.layer())))
}

function redeem(code: Secret, value = token) {
  return new Request("https://example.invalid/exchange/intake", {
    method: "POST", headers: { "Content-Type": "application/json", authorization: "Bearer " + Redacted.value(code) },
    body: JSON.stringify({ token: Redacted.value(value) }),
  })
}

test("managed intake is owner-only, respects existing hooks and keeps both secrets out of storage", () => {
  const hooks = new Webhooks()
  return run(hooks, Effect.gen(function* () {
    const intake = yield* Intake
    const bot = yield* approve("managed", token)
    const owner = target(bot)
    expect(yield* intake.status(bot.id)).toEqual({ enabled: false, pending: false, revision: 0 })
    yield* rejects(intake.configure("44", owner, true, 0), "Forbidden")
    yield* rejects(intake.configure(actor, { ...owner, revision: 2 }, true, 0))
    expect(hooks.methods).toEqual([])
    hooks.url = "https://elsewhere.invalid/foreign"
    yield* rejects(intake.configure(actor, owner, true, 0), "Forbidden")
    expect(hooks.methods).toEqual(["getWebhookInfo"])
    hooks.url = ""
    expect(yield* intake.configure(actor, owner, true, 0)).toBeNull()
    yield* rejects(intake.configure(actor, owner, true, 0))
    expect(hooks.methods).toEqual(["getWebhookInfo", "getWebhookInfo", "setWebhook"])
    const state = yield* intake.status(bot.id)
    expect(state.enabled).toBe(true)
    expect(yield* intake.receive(hooks.post())).toEqual({
      botId: bot.id, tokenRevision: 1, intakeRevision: state.revision, updateId: 42, queryId: query.id,
      chatInstance: query.chat_instance, userId: String(query.from.id), firstName: "Jo", username: "jool",
      languageCode: "en-US", chatId: String(query.message.chat.id), messageId: 13, chatType: "supergroup", data: query.data,
    })
    const sql = yield* SqlClient.SqlClient
    const saved = JSON.stringify([yield* sql`SELECT * FROM telegram_intake`, yield* sql`SELECT * FROM audit`])
    for (const value of [hooks.url.slice(-43), hooks.header, Redacted.value(token), query.message.text]) {
      expect(saved.includes(value)).toBe(false)
    }
    const old = hooks.post()
    hooks.url = "https://elsewhere.invalid/new-registration"
    yield* intake.configure(actor, owner, false, state.revision)
    expect(hooks.methods.at(-1)).toBe("getWebhookInfo")
    expect(hooks.methods.includes("deleteWebhook")).toBe(false)
    yield* rejects(intake.receive(old))
  }))
})

test("intake authenticates before parsing and accepts only bounded, unambiguous message callbacks", () => {
  const hooks = new Webhooks()
  return run(hooks, Effect.gen(function* () {
    const intake = yield* Intake
    const bot = yield* approve("managed", token)
    yield* intake.configure(actor, target(bot), true, 0)
    for (const header of ["", "x".repeat(43), hooks.header + ", " + hooks.header]) {
      const request = hooks.post("malformed")
      request.headers.set(secretHeader, header)
      yield* rejects(intake.receive(request))
    }
    yield* rejects(intake.receive(new Request(hooks.url + "/extra", hooks.post())))
    yield* rejects(intake.receive(new Request(hooks.url + "?extra", hooks.post())), "BadRequest")
    yield* rejects(intake.receive(new Request(hooks.url)), "MethodNotAllowed")
    const huge = hooks.post("a".repeat(1024 * 1024 + 1))
    huge.headers.delete("content-length")
    yield* rejects(intake.receive(huge), "TooLarge")
    yield* rejects(intake.receive(hooks.post('{"update_id":1,"update_\\u0069d":2}')), "BadRequest")
    yield* rejects(intake.receive(hooks.post('{"update_id":1.000000000000001}')), "BadRequest")
    for (const wrong of [
      { update_id: 1, message: query.message }, { ...update, message: query.message },
      { ...update, update_id: "42" }, { ...update, update_id: -1 }, { ...update, update_id: 2 ** 53 },
    ]) expect(yield* intake.receive(hooks.post(wrong))).toBeNull()
    for (const extra of [
      { id: 123 }, { game_short_name: "game" }, { inline_message_id: "inline" },
      { from: { ...query.from, is_bot: true } }, { from: { ...query.from, id: 2 ** 53 } },
      { message: { ...query.message, date: 0 } }, { message: { ...query.message, message_id: "13" } },
      { data: "😀".repeat(17) }, { data: "" }, { data: "\ud800" },
    ]) {
      expect(yield* intake.receive(hooks.post({ ...update, callback_query: { ...query, ...extra } }))).toBeNull()
    }
    expect(hooks.methods).toEqual(["getWebhookInfo", "setWebhook"])
  }))
})

test("relay setup codes expire, supersede older grants and authorize one exact-token exchange", () => {
  const hooks = new Webhooks()
  return run(hooks, Effect.gen(function* () {
    const intake = yield* Intake
    const bot = yield* approve("relay", token)
    const sql = yield* SqlClient.SqlClient
    const issue = Effect.fnUntraced(function* (enable = true) {
      const state = yield* intake.status(bot.id)
      return (yield* intake.configure(actor, target(bot), enable, state.revision))!
    })
    const expired = yield* issue()
    yield* TestClock.adjust("5 minutes")
    yield* rejects(intake.exchange(redeem(expired)))
    const older = yield* issue()
    const wrong = yield* issue()
    yield* rejects(intake.exchange(redeem(older)))
    yield* rejects(intake.exchange(redeem(wrong, replacement)))
    yield* rejects(intake.exchange(redeem(wrong)))
    const code = yield* issue()
    const saved = JSON.stringify([yield* sql`SELECT * FROM telegram_intake_codes`, yield* sql`SELECT * FROM bots`])
    expect(saved.includes(Redacted.value(code)) || saved.includes(Redacted.value(token))).toBe(false)
    const malformed = redeem(code)
    malformed.headers.append("Authorization", "Bearer " + Redacted.value(code))
    yield* rejects(intake.exchange(malformed))
    yield* rejects(intake.exchange(redeem(code, secret("4301:invalid/path"))), "BadRequest")
    expect(hooks.methods).toEqual([])
    const outcomes = yield* Effect.all([1, 2].map(() => Effect.exit(intake.exchange(redeem(code)))), { concurrency: 2 })
    expect(outcomes.filter(Exit.isSuccess)).toHaveLength(1)
    expect(hooks.methods).toEqual(["getWebhookInfo", "setWebhook"])
    const remove = yield* issue(false)
    expect((yield* intake.status(bot.id)).enabled).toBe(true)
    expect((yield* intake.receive(hooks.post()))?.botId).toBe(bot.id)
    const response = yield* intake.exchange(redeem(remove))
    expect(response.headers.get("cache-control")).toBe("no-store")
    expect(yield* Effect.promise(() => response.json())).toEqual({ ok: true, result: { enabled: false } })
    expect(hooks.methods.slice(-2)).toEqual(["getWebhookInfo", "deleteWebhook"])
    expect((yield* intake.status(bot.id)).enabled).toBe(false)
  }))
})

test("token replacement invalidates intake and stale relay codes before any configuration request", () => {
  const hooks = new Webhooks()
  return run(hooks, Effect.gen(function* () {
    const intake = yield* Intake
    const bot = yield* approve("relay", token)
    const code = (yield* intake.configure(actor, target(bot), true, 0))!
    yield* intake.exchange(redeem(code))
    const old = hooks.post()
    const remove = (yield* intake.configure(actor, target(bot), false, (yield* intake.status(bot.id)).revision))!
    const next = yield* approve("relay", replacement, bot)
    yield* rejects(intake.exchange(redeem(remove)))
    yield* rejects(intake.receive(hooks.post()))
    const status = yield* intake.status(bot.id)
    expect(status.enabled).toBe(false)
    expect(status.pending).toBe(true)
    expect(hooks.methods).toHaveLength(2)
    const enable = (yield* intake.configure(actor, target(next), true, status.revision))!
    yield* intake.exchange(redeem(enable, replacement))
    yield* rejects(intake.receive(old))
    expect((yield* intake.receive(hooks.post()))?.tokenRevision).toBe(2)
    yield* (yield* Registry).admin(actor, { op: "suspend", target: target(next) })
    yield* rejects(intake.receive(hooks.post()))
  }))
})

async function withDatabase(work: (filename: string) => Promise<void>) {
  const dir = mkdtempSync(join(tmpdir(), "gateway-intake-"))
  const filename = join(dir, "test.sqlite")
  try {
    await work(filename)
  } finally {
    for (const suffix of ["", "-wal", "-shm"]) rmSync(filename + suffix, { force: true })
    rmdirSync(dir)
  }
}

test("restart preserves intake without any Telegram calls and invalidates a former owner's code", () =>
  withDatabase(async (filename) => {
    const hooks = new Webhooks()
    const { id, removal } = await run(hooks, Effect.gen(function* () {
      const intake = yield* Intake
      const bot = yield* approve("relay", token)
      const code = (yield* intake.configure(actor, target(bot), true, 0))!
      yield* intake.exchange(redeem(code))
      const state = yield* intake.status(bot.id)
      const removal = (yield* intake.configure(actor, target(bot), false, state.revision))!
      return { id: bot.id, removal }
    }), filename)
    const contents = readFileSync(filename)
    for (const value of [hooks.url.slice(-43), hooks.header, Redacted.value(token), Redacted.value(removal)]) {
      expect(contents.includes(value)).toBe(false)
    }
    hooks.methods = []
    await run(hooks, Effect.gen(function* () {
      const intake = yield* Intake
      expect((yield* intake.status(id)).enabled).toBe(true)
      expect((yield* intake.receive(hooks.post()))?.botId).toBe(id)
      yield* rejects(intake.exchange(redeem(removal)))
      expect(hooks.methods).toEqual([])
    }), filename, { admins: new Set(["77"]) })
  }))

test("a new controller identity cannot receive or reconfigure its previous notification webhook", () =>
  withDatabase(async (filename) => {
    const hooks = new Webhooks()
    const { bot, removal, revision } = await run(hooks, Effect.gen(function* () {
      const intake = yield* Intake
      const bot = yield* approve("relay", token)
      const code = (yield* intake.configure(actor, target(bot), true, 0))!
      yield* intake.exchange(redeem(code))
      const removal = (yield* intake.configure(actor, target(bot), false, (yield* intake.status(bot.id)).revision))!
      return { bot, removal, revision: (yield* intake.status(bot.id)).revision }
    }), filename)
    hooks.methods = []
    await run(hooks, Effect.gen(function* () {
      const intake = yield* Intake
      expect((yield* intake.status(bot.id)).enabled).toBe(false)
      yield* rejects(intake.receive(hooks.post()))
      yield* rejects(intake.configure(actor, target(bot), true, revision))
      yield* rejects(intake.exchange(redeem(removal)))
      expect(hooks.methods).toEqual([])
    }), filename, { controllerToken: secret("4301:controller_changed") })
  }))

test("a lost mutation reply leaves intake inert and allows explicit recovery of either exact URL", () => {
  const hooks = new Webhooks()
  return run(hooks, Effect.gen(function* () {
    const intake = yield* Intake
    const bot = yield* approve("managed", token)
    const change = Effect.fnUntraced(function* (enable: boolean) {
      return yield* intake.configure(actor, target(bot), enable, (yield* intake.status(bot.id)).revision)
    })
    hooks.fault = "lost"
    yield* rejects(change(true), "Upstream")
    expect((yield* intake.status(bot.id)).pending).toBe(true)
    yield* rejects(intake.receive(hooks.post()), "Unavailable")
    hooks.fault = "refused"
    yield* rejects(change(true), "Upstream")
    hooks.fault = null
    yield* change(true)
    expect((yield* intake.status(bot.id)).enabled).toBe(true)
    hooks.fault = "lost"
    yield* rejects(change(false), "Upstream")
    expect((yield* intake.status(bot.id)).pending).toBe(true)
    hooks.fault = null
    yield* change(false)
    expect((yield* intake.status(bot.id)).pending).toBe(false)
    expect(hooks.methods.filter((method) => method === "deleteWebhook")).toHaveLength(1)
  }))
})

test("bounded webhook inspection rejects redirects, slow responses and a suspension during the lookup", () => {
  const hooks = new Webhooks()
  return run(hooks, Effect.gen(function* () {
    const intake = yield* Intake
    const bot = yield* approve("managed", token)
    const install = intake.configure(actor, target(bot), true, 0)
    for (const fault of ["redirect", "oversized"] as const) {
      hooks.fault = fault
      yield* rejects(install, "Upstream")
    }
    hooks.fault = "stalled"
    const slow = yield* Effect.forkChild(Effect.flip(install))
    yield* TestClock.adjust("16 seconds")
    expect((yield* Fiber.join(slow)).kind).toBe("Timeout")
    hooks.fault = null
    const inspecting = Promise.withResolvers<void>()
    const resume = Promise.withResolvers<void>()
    hooks.inspected = () => {
      inspecting.resolve()
      return resume.promise
    }
    const active = yield* Effect.forkChild(Effect.flip(install))
    yield* Effect.promise(() => inspecting.promise)
    yield* (yield* Registry).admin(actor, { op: "suspend", target: target(bot) })
    resume.resolve()
    expect((yield* Fiber.join(active)).kind).toBe("Unauthorized")
    expect(hooks.methods).toEqual(Array(4).fill("getWebhookInfo"))
  }))
})
