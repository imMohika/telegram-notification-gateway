import { Push, processPush } from "../src/inbound/push.ts"
import { Diagnostics } from "../src/services/diagnostics.ts"
import { diagnostics } from "../src/controller/diagnostics.ts"
import { records } from "../src/database/records.ts"
import { setNetworks } from "../src/services/networks.ts"
import { Settings } from "../src/services/contracts.ts"
import { expect, test } from "bun:test"
import { Context, Effect, Fiber, Layer, Redacted } from "effect"
import { SqlClient } from "effect/sql"
import { Api } from "grammy"
import { Operator, type Page, type Step } from "../src/controller/ui.ts"
import { home } from "../src/controller/views.ts"
import { Channels, ChannelsLive } from "../src/inbound/channels.ts"
import { Intake } from "../src/inbound/intake.ts"
import { Inbox } from "../src/inbound/inbox.ts"
import { methods, type BotRecord, type CredentialRecord } from "../src/services/contracts.ts"
import { processDelivery } from "../src/services/delivery.ts"
import { actor, issue, target } from "./registry.fixture.ts"
import { fixture, fixtureTokens, provision, type Fixture } from "./http.fixture.ts"

const chat = -10012345
const data = "private-action-26874"
const markup = { inline_keyboard: [[{ text: "Review", callback_data: data }]] }
const notification = { chat_id: chat, text: "Review the record", reply_markup: markup }
const rules = { users: ["718"], singleUse: true, ttl: 3600 }
const post = (input: object, headers: Record<string, string> = {}): RequestInit => ({
  method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(input),
})

const grantCredential = Effect.fnUntraced(function* (fx: Fixture, bot: BotRecord, item: CredentialRecord) {
  yield* fx.registry.admin(actor, {
    op: "credentialPolicy", target: target(item), bots: [target(bot)], expiresAt: null,
    policy: { ...item.policy, methods },
  })
})

const setup = Effect.fnUntraced(function* (
  mode: keyof typeof fixtureTokens = "managed", manual = false, withAnswers = false,
) {
  const fx = yield* fixture
  const creds = yield* provision(fx)
  const id = fixtureTokens[mode].split(":")[0]!
  const find = Effect.map(fx.registry.snapshot(), (s) => s.bots.find((b) => b.telegramId === id)!)
  const old = yield* find
  yield* fx.registry.admin(actor, {
    op: "botPolicy", target: target(old),
    policy: { ...old.policy, methods: methods.filter((m) => withAnswers || m !== "answerCallbackQuery") },
  })
  const bot = yield* find
  const credential = Effect.map(fx.registry.snapshot(), (s) => s.credentials.find((c) => c.botIds.includes(bot.id)))
  const original = yield* credential
  if (original) yield* grantCredential(fx, bot, original)
  const item = yield* credential
  const recipient = { botId: bot.id, credentialId: item?.id ?? null }
  const intake = Context.get(fx.context, Intake)
  const channels = Context.get(fx.context, Channels)
  const token = mode === "managed" ? creds.virtual : fixtureTokens[mode]
  const root = (mode === "keyed" ? "/r/" + creds.relay : "") + "/bot" + token
  const connect = Effect.gen(function* () {
    const code = yield* intake.configure(actor, target(bot), true, 0)
    if (code) {
      const input = post({ token }, { authorization: "Bearer " + Redacted.value(code) })
      expect((yield* fx.call("/exchange/intake", input)).status).toBe(200)
      expect((yield* fx.call("/exchange/intake", input)).status).toBe(401)
    }
  })
  const enable = Effect.gen(function* () {
    const status = yield* channels.status(recipient)
    yield* channels.configure(actor, status.target, "poll", rules)
  })
  if (!manual) {
    yield* connect
    yield* enable
  }
  const click = (handle: string, n: number, user = 718, messageId = 12, chatId = chat, query = "query_" + n) => {
    const hook = fx.upstream.hooks.get(id)!
    return fx.call(new URL(hook.url).pathname, post({
      update_id: n,
      callback_query: {
        id: query, chat_instance: "instance", data: handle,
        from: { id: user, is_bot: false, first_name: "Canary-718", username: "demo" },
        message: {
          message_id: messageId, date: 1700000000, text: "hidden-original",
          chat: { id: chatId, type: "supergroup", title: "Private" },
        },
      },
    }, { "x-telegram-bot-api-secret-token": hook.secret_token }))
  }
  return { fx, creds, bot, item, recipient, root, connect, enable, click, intake, channels }
})

const screen = (fx: Fixture, step: Step) =>
  step.pipe(Effect.provideService(Operator, actor), Effect.provideContext(fx.context))
const choose = (fx: Fixture, page: Page, label: string) => {
  const action = page.rows.flat().find((item) => item.text === label)
  if (!action) throw new Error("Missing " + label)
  return screen(fx, action.next)
}

test("private controller setup requires confirmation, scoped delivery, actor rules and explicit disconnection", () =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const { fx, root, channels, recipient } = yield* setup("managed", true)
    const send = fx.call(root + "/sendMessage", post(notification))
    expect((yield* send).status).toBe(403)
    let page = yield* screen(fx, home())
    const select = Effect.fnUntraced(function* (label: string) { page = yield* choose(fx, page, label) })
    yield* select("My bots")
    yield* select("@test_103_bot · active")
    yield* select("Bot settings")
    yield* select("Callbacks")
    yield* select("Enable callbacks")
    expect(page.text).toContain("stopped all other pollers")
    expect(fx.upstream.hooks.size).toBe(0)
    yield* select("Confirm")
    expect(fx.upstream.hooks.size).toBe(1)
    expect((yield* send).status).toBe(403)
    yield* select("‹ Back")
    yield* select("‹ Back")
    yield* select("Apps · 1")
    yield* select("SDK · active")
    yield* select("App settings")
    yield* select("Callback delivery")
    yield* select("Long polling")
    yield* select("Specific user IDs")
    page = yield* screen(fx, page.input!("718,718"))
    expect(page.input).toBeDefined()
    page = yield* screen(fx, page.input!("718"))
    yield* select("1 day")
    yield* select("Continue")
    expect((yield* channels.status(recipient)).mode).toBeNull()
    yield* select("Confirm")
    expect((yield* channels.status(recipient)).rules).toEqual({ ...rules, ttl: 86400 })
    expect((yield* send).status).toBe(200)
    yield* select("Signed webhook")
    yield* select("Any Telegram user")
    yield* select("Continue")
    yield* select("Confirm")
    expect(page.code).toBeDefined()
    expect(page.text).toContain("/exchange/webhooks")
    const code = Redacted.value(page.code!)
    const input = post({ url: "https://127.0.0.1/private" }, { authorization: "Bearer " + code })
    expect((yield* fx.call("/exchange/webhooks", input)).status).toBe(400)
    expect((yield* channels.status(recipient)).mode).toBe("poll")
    yield* select("Refresh status")
    yield* select("Turn off")
    yield* select("Confirm")
    expect((yield* fx.call("/exchange/webhooks", input)).status).toBe(401)
    expect((yield* send).status).toBe(403)
    page = yield* screen(fx, home())
    for (const label of ["My bots", "@test_103_bot · active", "Bot settings", "Callbacks", "Disconnect", "Confirm"]) yield* select(label)
    expect(fx.upstream.hooks.size).toBe(0)
    expect(JSON.stringify(fx.logs).includes(code)).toBe(false)
  }))))

for (const mode of ["managed", "plain", "keyed"] as const) {
  test(mode + " routes only its own valid clicks and acknowledges offsets without upstream polling", () =>
    Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const { fx, root, click, creds } = yield* setup(mode)
      const send = fx.call(root + "/sendMessage", post(notification, { "idempotency-key": "review" }))
      const sent = yield* send
      expect(sent.status).toBe(200)
      expect(sent.headers.has("x-gateway-callbacks")).toBe(false)
      const handle = fx.upstream.lastHandle
      expect(handle.startsWith("cb_")).toBe(true)
      const original = yield* Effect.promise(() => sent.text())
      expect(original.includes(data) && !original.includes(handle)).toBe(true)
      const calls = fx.upstream.calls
      const replay = yield* send
      expect(yield* Effect.promise(() => replay.text())).toBe(original)
      const poll = fx.call(root + "/getUpdates")
      for (const invalid of [click(handle, 1, 719), click(handle, 2, 718, 33), click(handle, 3, 718, 12, -9), click(data, 4)]) {
        expect((yield* invalid).status).toBe(200)
      }
      const before = yield* poll
      expect(yield* Effect.promise(() => before.json())).toEqual({ ok: true, result: [] })
      const applied = yield* click(handle, 5)
      expect(yield* Effect.promise(() => applied.json())).toEqual({ method: "answerCallbackQuery", callback_query_id: "query_5" })
      const duplicate = yield* click(handle, 5)
      expect(yield* Effect.promise(() => duplicate.text())).toBe("")
      yield* click(handle, 6)
      const res = yield* poll
      const json = yield* Effect.promise(() => res.json())
      expect(json).toEqual({ ok: true, result: [{
        update_id: 1,
        callback_query: {
          id: expect.any(String), data, chat_instance: "instance",
          from: { id: 718, is_bot: false, first_name: "Canary-718", username: "demo" },
          message: { message_id: 12, date: 0, chat: { id: chat, type: "supergroup" } },
        },
      }] })
      expect(JSON.stringify(json).includes("query_5")).toBe(false)
      const again = yield* poll
      expect(yield* Effect.promise(() => again.json())).toEqual(json)
      const next = yield* fx.call(root + "/getUpdates?offset=2&limit=1")
      expect(yield* Effect.promise(() => next.json())).toEqual({ ok: true, result: [] })
      expect(fx.upstream.calls).toBe(calls)
      if (mode === "keyed") {
        const header = yield* fx.call("/bot" + fixtureTokens.keyed + "/getUpdates", {
          headers: { authorization: "Bearer " + creds.relay },
        })
        expect(header.status).toBe(200)
      }
      const traces = fx.spans.map((span) => [span.name, [...span.attributes], span.status._tag])
      const serialized = JSON.stringify([fx.logs, traces, yield* fx.registry.audits(0, 100)])
      for (const canary of [data, handle, "hidden-original", "Canary-718", creds.virtual, creds.relay,
        ...Array.from(fx.upstream.hooks.values()).flatMap((h) => [h.url, h.secret_token])]) {
        expect(serialized.includes(canary)).toBe(false)
      }
    }))))
}

test("a grammY long poll can answer once while a duplicate update and another caller are racing it", () =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const { fx, bot, root, creds, click, channels } = yield* setup("managed", false, true)
    const other = yield* issue("virtual", [bot]).pipe(Effect.provideContext(fx.context))
    yield* grantCredential(fx, bot, other.row)
    const second = "/bot" + Redacted.value(other.value)
    const status = yield* channels.status({ botId: bot.id, credentialId: other.row.id })
    yield* channels.configure(actor, status.target, "poll", rules)
    const api = new Api(creds.virtual, { apiRoot: fx.origin })
    const sent = yield* Effect.promise(() => api.sendMessage(chat, notification.text, { reply_markup: markup }))
    expect(sent.reply_markup).toEqual(markup)
    const handle = fx.upstream.lastHandle
    const watch = yield* Effect.promise(() => api.getUpdates({ timeout: 3, allowed_updates: ["callback_query"] }))
      .pipe(Effect.forkChild)
    yield* Effect.sleep(50)
    expect((yield* fx.call(root + "/getUpdates")).status).toBe(409)
    const inbound = yield* click(handle, 1).pipe(Effect.forkChild)
    const updates = yield* Fiber.join(watch)
    const query = updates[0]?.callback_query
    expect(query?.data).toBe(data)
    const copy = yield* click(handle, 1)
    expect(yield* Effect.promise(() => copy.text())).toBe("")
    const otherUpdates = yield* fx.call(second + "/getUpdates?offset=999")
    expect(yield* Effect.promise(() => otherUpdates.json())).toEqual({ ok: true, result: [] })
    const answer = { callback_query_id: query!.id, text: "Received" }
    const calls = fx.upstream.calls
    for (const [route, input] of [
      [second, answer], [root, { ...answer, callback_query_id: "query_1" }],
    ] as const) {
      expect((yield* fx.call(route + "/answerCallbackQuery", post(input))).status).toBe(403)
    }
    expect(fx.upstream.calls).toBe(calls)
    const ack = yield* fx.call(root + "/getUpdates?offset=2")
    expect(ack.status).toBe(200)
    expect(yield* Effect.promise(() => api.answerCallbackQuery(query!.id, { text: "Received" }))).toBe(true)
    expect(fx.upstream.lastAnswer).toEqual({ callback_query_id: "query_1", text: "Received" })
    expect((yield* fx.call(root + "/answerCallbackQuery", post(answer))).status).toBe(403)
    expect(fx.upstream.calls).toBe(calls + 1)
    const final = yield* Fiber.join(inbound)
    expect(yield* Effect.promise(() => final.text())).toBe("")
  }))))

test("revocation cuts off an open poll and a late click cannot enter the former inbox", () =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const { fx, root, click, item } = yield* setup()
    expect((yield* fx.call(root + "/sendMessage", post(notification))).status).toBe(200)
    const watch = yield* fx.call(root + "/getUpdates?timeout=3").pipe(Effect.forkChild)
    yield* Effect.sleep(75)
    yield* fx.registry.admin(actor, { op: "revoke", target: target(item!) })
    expect((yield* Fiber.join(watch)).status).toBe(401)
    yield* click(fx.upstream.lastHandle, 4)
    const sql = Context.get(fx.context, SqlClient.SqlClient)
    expect(yield* sql`SELECT * FROM callback_channels`).toBeEmpty()
    expect(yield* sql`SELECT * FROM callback_events`).toBeEmpty()
  }))))

test("answers expire automatically when the consumer stays silent", () =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const { fx, click, root } = yield* setup("managed", false, true)
    yield* fx.call(root + "/sendMessage", post(notification))
    const applied = yield* click(fx.upstream.lastHandle, 921)
    expect(yield* Effect.promise(() => applied.json())).toEqual({ method: "answerCallbackQuery", callback_query_id: "query_921" })
    const result = yield* fx.call(root + "/getUpdates")
    const { result: updates } = yield* Effect.promise(() => result.json() as Promise<{ result: { callback_query: { id: string } }[] }>)
    const expired = yield* fx.call(root + "/answerCallbackQuery", post({ callback_query_id: updates[0]!.callback_query.id }))
    expect(expired.status).toBe(403)
    expect(fx.upstream.lastAnswer).toBeUndefined()
  }))))

test("edits require ownership, retire old handles and limit repeated clicks to the lifetime of each button", () =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const { fx, root, click, channels, recipient, bot } = yield* setup()
    const other = yield* issue("virtual", [bot]).pipe(Effect.provideContext(fx.context))
    yield* grantCredential(fx, bot, other.row)
    const state = yield* channels.status(recipient)
    yield* channels.configure(actor, state.target, "poll", { ...rules, singleUse: false })
    const edit = { chat_id: chat, message_id: 12 }
    const original = yield* fx.call(root + "/sendPhoto", post({ chat_id: chat, photo: "demo", reply_markup: markup }))
    expect(original.status).toBe(200)
    const first = fx.upstream.lastHandle
    const second = "/bot" + Redacted.value(other.value)
    expect((yield* fx.call(second + "/editMessageReplyMarkup", post(edit))).status).toBe(403)
    expect((yield* fx.call(root + "/editMessageText", post({ ...edit, text: "edit" }))).status).toBe(403)
    expect((yield* fx.call(root + "/editMessageReplyMarkup", post({ ...edit, reply_markup: markup }))).status).toBe(200)
    const updated = fx.upstream.lastHandle
    expect(first !== updated).toBe(true)
    yield* click(first, 1)
    yield* click(updated, 2)
    yield* click(updated, 2)
    yield* click(updated, 3, 718, 12, chat, "query_2")
    yield* click(updated, 4)
    expect((yield* channels.status(recipient)).pending).toBe(2)
    expect((yield* fx.call(root + "/editMessageReplyMarkup", post(edit))).status).toBe(200)
    yield* click(updated, 5)
    expect((yield* channels.status(recipient)).pending).toBe(2)
    yield* fx.call(root + "/editMessageReplyMarkup", post({ ...edit, reply_markup: markup }))
    const sql = Context.get(fx.context, SqlClient.SqlClient)
    yield* sql`UPDATE callback_buttons SET expiresAt = 1`
    yield* click(fx.upstream.lastHandle, 6)
    expect((yield* channels.status(recipient)).pending).toBe(2)
    yield* sql`UPDATE callback_events SET expiresAt = 1`
    const poll = yield* fx.call(root + "/getUpdates")
    expect(yield* Effect.promise(() => poll.json())).toEqual({ ok: true, result: [] })
    yield* Context.get(fx.context, Inbox).prune
    expect(yield* sql`SELECT 1 FROM callback_events`).toBeEmpty()
    expect(yield* sql`SELECT 1 FROM callback_buttons`).toBeEmpty()
  }))))

test("a queued keyboard is pinned to the configured destination and cannot follow a replacement", () =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const { fx, root, click, enable, recipient, channels } = yield* setup()
    const enqueue = (key: string) =>
      fx.call(root + "/sendMessage", post(notification, { "idempotency-key": key, prefer: "respond-async" }))
    const run = processDelivery.pipe(Effect.provideContext(fx.context))
    const calls = fx.upstream.calls
    expect((yield* enqueue("first")).status).toBe(202)
    yield* enable
    yield* run
    expect(fx.upstream.calls).toBe(calls)
    expect((yield* enqueue("second")).status).toBe(202)
    yield* run
    expect(fx.upstream.calls).toBe(calls + 1)
    yield* click(fx.upstream.lastHandle, 2)
    expect((yield* channels.status(recipient)).pending).toBe(1)
    yield* enable
    expect((yield* channels.status(recipient)).pending).toBe(0)
  }))))

test("failure after Telegram accepts preserves the inactive warning on cached sends and queued receipts", () =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const { fx, root } = yield* setup()
    const sql = Context.get(fx.context, SqlClient.SqlClient)
    yield* sql`CREATE TRIGGER simulate_write_failure BEFORE INSERT ON callback_buttons
      BEGIN SELECT RAISE(ABORT, 'test'); END`
    const submit = (prefer?: string) => fx.call(root + "/sendMessage", post(notification, {
      "idempotency-key": prefer ? "queued" : "sync", ...(prefer && { prefer }),
    }))
    const calls = fx.upstream.calls
    const send = yield* submit()
    expect(send.status).toBe(200)
    expect(send.headers.get("x-gateway-callbacks")).toBe("inactive")
    expect((yield* submit()).headers.get("x-gateway-callbacks")).toBe("inactive")
    expect((yield* submit("respond-async")).status).toBe(202)
    yield* processDelivery.pipe(Effect.provideContext(fx.context))
    const receipt = yield* submit("status-only")
    expect(receipt.status).toBe(200)
    expect(receipt.headers.get("x-gateway-callbacks")).toBe("inactive")
    expect(fx.upstream.calls).toBe(calls + 2)
    expect(yield* sql`SELECT 1 FROM callback_buttons`).toBeEmpty()
  }))))

test("removing a destination blocks existing buttons and undelivered polling events", () =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const { fx, root, bot, click, channels, recipient } = yield* setup()
    yield* fx.call(root + "/sendMessage", post(notification))
    yield* click(fx.upstream.lastHandle, 8)
    expect((yield* channels.status(recipient)).pending).toBe(1)
    yield* fx.call(root + "/sendMessage", post(notification))
    const calls = fx.upstream.calls
    yield* fx.registry.admin(actor, { op: "botPolicy", target: target(bot), policy: { ...bot.policy, chats: [] } })
    yield* click(fx.upstream.lastHandle, 9)
    expect((yield* channels.status(recipient)).pending).toBe(1)
    const poll = yield* fx.call(root + "/getUpdates")
    expect(yield* Effect.promise(() => poll.json())).toEqual({ ok: true, result: [] })
    expect(fx.upstream.calls).toBe(calls)
    expect((yield* channels.status(recipient)).pending).toBe(0)
  }))))

test("concurrent clicks atomically consume a single-use button and never reach a different bot", () =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const { fx, root, click, channels, recipient, intake } = yield* setup()
    yield* fx.call(root + "/sendMessage", post(notification))
    const handle = fx.upstream.lastHandle
    const other = (yield* fx.registry.snapshot()).bots.find((b) => b.telegramId === "101")!
    const code = yield* intake.configure(actor, target(other), true, 0)
    const exchange = post({ token: fixtureTokens.plain }, { authorization: "Bearer " + Redacted.value(code!) })
    expect((yield* fx.call("/exchange/intake", exchange)).status).toBe(200)
    const proper = fx.upstream.hooks.get("103")!
    fx.upstream.hooks.set("103", fx.upstream.hooks.get("101")!)
    yield* click(handle, 20)
    expect((yield* channels.status(recipient)).pending).toBe(0)
    fx.upstream.hooks.set("103", proper)
    yield* Effect.all([click(handle, 21), click(handle, 22), click(handle, 23)], { concurrency: 3 })
    expect((yield* channels.status(recipient)).pending).toBe(1)
  }))))

test("an edit locks out concurrent edits and stale presses, and only a definite refusal restores its keyboard", () =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const { fx, click, root, channels, recipient } = yield* setup()
    const state = yield* channels.status(recipient)
    yield* channels.configure(actor, state.target, "poll", { ...rules, singleUse: false })
    yield* fx.call(root + "/sendMessage", post(notification))
    const handle = fx.upstream.lastHandle
    const start = Promise.withResolvers<void>()
    const finish = Promise.withResolvers<void>()
    fx.upstream.beforeEdit = () => {
      start.resolve()
      return finish.promise
    }
    const edit = { chat_id: chat, message_id: 12 }
    const refused = yield* fx.call(root + "/editMessageText", post({ ...edit, text: "throttle" })).pipe(Effect.forkChild)
    yield* Effect.promise(() => start.promise)
    try {
      expect((yield* fx.call(root + "/editMessageReplyMarkup", post(edit))).status).toBe(409)
      yield* click(handle, 1)
      expect((yield* channels.status(recipient)).pending).toBe(0)
    } finally {
      finish.resolve()
    }
    expect((yield* Fiber.join(refused)).status).toBe(429)
    yield* click(handle, 2)
    expect((yield* channels.status(recipient)).pending).toBe(1)
    expect((yield* fx.call(root + "/editMessageText", post({ ...edit, text: "drop" }))).status).toBe(502)
    yield* click(handle, 3)
    expect((yield* channels.status(recipient)).pending).toBe(1)
    const sql = Context.get(fx.context, SqlClient.SqlClient)
    yield* sql`CREATE TRIGGER fail_clear BEFORE DELETE ON callback_buttons BEGIN SELECT RAISE(ABORT, 'test'); END`
    const result = yield* fx.call(root + "/editMessageReplyMarkup", post(edit))
    expect(result.headers.get("x-gateway-callbacks")).toBe("inactive")
    yield* click(handle, 4)
    expect((yield* channels.status(recipient)).pending).toBe(1)
  }))))

test("owner delivery diagnostics require confirmation and leave the live poll and webhook intact", () =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const { fx, bot, item, root, click } = yield* setup()
    const before = fx.upstream.calls
    const hook = fx.upstream.hooks.get(bot.telegramId)
    const start = yield* screen(fx, diagnostics(bot, item!.id, home()))
    const chooseId = yield* choose(fx, start, "Choose destination")
    const selected = yield* screen(fx, chooseId.input!(String(chat)))
    const review = yield* choose(fx, selected, "Test delivery")
    expect(review.text).toContain("one real test")
    expect(fx.upstream.calls).toBe(before)
    const sent = yield* choose(fx, review, "Confirm")
    expect(sent.text).toContain("Test delivered")
    expect(fx.upstream.calls).toBe(before + 1)
    yield* click(fx.upstream.lastHandle, 27)
    const waiting = yield* choose(fx, sent, "‹ Back")
    expect(waiting.text).toContain("Click · poll")
    const update = yield* fx.call(root + "/getUpdates")
    const delivered = yield* Effect.promise(() => update.json() as Promise<{ result: unknown[] }>)
    expect(delivered.result.length).toBe(1)
    yield* fx.call(root + "/getUpdates?offset=2")
    const after = yield* choose(fx, waiting, "Refresh")
    expect(after.text).toContain("Click · delivered")
    const checked = yield* choose(fx, after, "Check Telegram")
    expect(checked.text).toContain("Authentication verified")
    expect(checked.text).toContain("Gateway webhook")
    expect(checked.text).toContain("Posting · Unavailable")
    const alternate = yield* screen(fx, diagnostics(bot, item!.id, home()))
    expect(alternate.text).not.toContain("Authentication verified")
    yield* fx.registry.lockdown(actor, "gateway", "", { active: true, revision: 0 })
    const locked = yield* screen(fx, diagnostics(bot, item!.id, home(), String(chat)))
    expect(locked.text).toContain("Lockdown active")
    expect(locked.rows.flat().some((row) => row.text === "Test delivery")).toBeFalse()
    expect(fx.upstream.hooks.get(bot.telegramId) === hook).toBeTrue()
    const telemetry = fx.logs.join("\n") + JSON.stringify(fx.spans.map((s) => Array.from(s.attributes.entries())))
    for (const canary of [fixtureTokens.managed, hook!.url, hook!.secret_token, "Gateway delivery test", "tng-test."]) {
      expect(telemetry.includes(canary)).toBeFalse()
    }
  }))))

test("relay diagnostics are private, token-bound, one-use and reject changed policy", () =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const { fx, bot, item } = yield* setup("keyed")
    const diagnostics = Context.get(fx.context, Diagnostics)
    const inspect = diagnostics.inspect(actor, bot.id, item!.id, String(chat))
    expect((yield* Effect.flip(diagnostics.inspect("333", bot.id, item!.id, null))).kind).toBe("Forbidden")
    const { intent } = yield* inspect
    const issue = Effect.gen(function* () {
      const code = yield* diagnostics.run(actor, intent)
      if (typeof code === "string") return yield* Effect.die("Missing setup code")
      return { authorization: "Bearer " + Redacted.value(code) }
    })
    const before = fx.upstream.calls
    const bad = yield* issue
    const check = (headers: { authorization: string }, token = fixtureTokens.keyed) =>
      fx.call("/exchange/diagnostics", post({ token }, headers))
    expect((yield* check(bad, fixtureTokens.plain)).status).toBe(401)
    expect((yield* check(bad)).status).toBe(401)
    expect(fx.upstream.calls).toBe(before)
    const code = yield* issue
    expect((yield* check(code)).status).toBe(200)
    expect((yield* check(code)).status).toBe(401)
    expect((yield* inspect).result).toContain("Authentication verified")
    const stale = yield* issue
    yield* fx.registry.admin(actor, { op: "suspend", target: target(bot) })
    expect((yield* check(stale)).status).toBe(409)
    expect(fx.logs.some((s) => s.includes(code.authorization) || s.includes(fixtureTokens.keyed))).toBeFalse()
  }))))

test("an open poll loses access after a network restriction changes", () =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const { fx, root, item } = yield* setup()
    const watch = yield* fx.call(root + "/getUpdates?timeout=3").pipe(Effect.forkChild)
    yield* Effect.sleep(90)
    yield* setNetworks(yield* records.pipe(Effect.provideContext(fx.context)), Context.get(fx.context, Settings))(
      actor, "credential", item!, ["192.0.2.0/24"])
    expect((yield* Fiber.join(watch)).status).toBe(403)
  }))))

test("delivery diagnostics use the existing webhook consumer and reflect its acknowledgement", () =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const { fx, bot, item, recipient, click } = yield* setup()
    const local = yield* Layer.build(Layer.fresh(ChannelsLive).pipe(Layer.provide(Layer.mock(Push, {
      validate: () => Effect.void,
    })))).pipe(Effect.provideContext(fx.context))
    const channels = Context.get(local, Channels)
    const previous = yield* channels.status(recipient)
    const code = yield* channels.configure(actor, previous.target, "webhook", rules)
    const key = yield* channels.exchange(code!, { url: "https://receiver.example/events" })
    const start = yield* screen(fx, diagnostics(bot, item!.id, home(), String(chat)))
    const review = yield* choose(fx, start, "Test delivery")
    expect(review.text).toContain("live webhook")
    const sent = yield* choose(fx, review, "Confirm")
    yield* click(fx.upstream.lastHandle, 28)
    const waiting = yield* choose(fx, sent, "‹ Back")
    expect(waiting.text).toContain("Click · ready")
    let received = false
    const receiver = Push.of({
      validate: () => Effect.die("Unexpected endpoint replacement"),
      send: (job) => job.reauthorize().pipe(Effect.map(() => {
        received = Redacted.value(job.key) === Redacted.value(key) && Redacted.value(job.body).includes("tng-test.")
        return { status: 204 }
      })),
    })
    expect(yield* processPush.pipe(Effect.provideContext(Context.add(fx.context, Push, receiver)))).toBeTrue()
    expect(received).toBeTrue()
    const after = yield* choose(fx, waiting, "Refresh")
    expect(after.text).toContain("Click · delivered")
    expect((yield* channels.status(recipient)).mode).toBe("webhook")
  }))))
