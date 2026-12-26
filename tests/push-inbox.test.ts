import { expect, test } from "bun:test"
import { mkdtempSync, readFileSync, rmSync, rmdirSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Effect, Exit, Layer, Logger, Redacted } from "effect"
import { SqlClient } from "effect/sql"
import { TestClock } from "effect/testing"
import { prepareButtons } from "../src/inbound/buttons.ts"
import { Channels, ChannelsLive } from "../src/inbound/channels.ts"
import { Inbox, InboxLive } from "../src/inbound/inbox.ts"
import type { IncomingClick } from "../src/inbound/intake.ts"
import { Push, processPush, type PushJob } from "../src/inbound/push.ts"
import { pushKeyPattern } from "../src/inbound/push-signature.ts"
import { VaultLive } from "../src/security/vault.ts"
import { GatewayError, Registry, Settings, type Payload } from "../src/services/contracts.ts"
import { actor, approve, policy, rejects, request, run, secret, syntheticSettings, target } from "./registry.fixture.ts"

const real = secret("9017:real_token_canary")
const endpoint = { url: "https://receiver.example.net/canary-path?tenant=test123" }
const originalData = "ack:original_data_canary"
const rules = { users: ["117"], ttl: 3600, singleUse: false }
const chatId = "-1001112223334"

class Receiver {
  validations = 0
  attempts: PushJob[] = []
  statuses: number[] = []

  readonly layer = Layer.succeed(Push, Push.of({
    validate: (url) => Effect.suspend(() => {
      this.validations++
      return Redacted.value(url) === endpoint.url ? Effect.void : Effect.fail(new GatewayError({ kind: "BadRequest" }))
    }),
    send: (job) => job.reauthorize().pipe(Effect.map(() => {
      this.attempts.push(job)
      return { status: this.statuses.shift() ?? 204 }
    })),
  }))
}

function runInbox<A, E>(
  receiver: Receiver,
  program: Effect.Effect<A, E, Registry | Channels | Inbox | Push | SqlClient.SqlClient>,
  filename = ":memory:",
) {
  const services = Layer.merge(ChannelsLive, InboxLive).pipe(
    Layer.provideMerge([VaultLive, receiver.layer]),
    Layer.provide(Layer.succeed(Settings, syntheticSettings(filename))),
  )
  return run(program.pipe(Effect.provide(services), Effect.provide(Logger.layer([]))), filename)
}

const recipient = Effect.gen(function* () {
  const registry = yield* Registry
  const sql = yield* SqlClient.SqlClient
  const pending = yield* approve("managed", real)
  const methods = ["sendMessage", "answerCallbackQuery"] as const
  yield* registry.admin(actor, {
    op: "botPolicy", target: target(pending), policy: { ...pending.policy, methods, chats: [chatId] },
  })
  const bot = (yield* registry.snapshot()).bots[0]!
  const code = yield* request({
    op: "issue", kind: "virtual", label: "Worker", bots: [target(bot)],
    policy: { ...policy, methods }, expiresAt: null,
  })
  const token = yield* registry.claim(code)
  const access = yield* registry.authorize({ token, key: null }, "sendMessage", chatId)
  const credential = (yield* registry.snapshot()).credentials[0]!
  // Seed the activated intake. The separate intake suite exercises Telegram registration.
  yield* sql`INSERT INTO telegram_intake (botId, tokenRevision, revision, state, urlKey, secretKey)
    VALUES (${bot.id}, ${access.tokenRevision}, 1, 'active', ${"a".repeat(64)}, ${"b".repeat(64)})`
  const channels = yield* Channels
  const before = (yield* channels.status(access)).target
  return { access, token, credential, bot, before }
})

const configured = Effect.gen(function* () {
  const channels = yield* Channels
  const owner = yield* recipient
  const code = yield* channels.configure(actor, owner.before, "webhook", rules)
  if (!code) return yield* Effect.die("missing webhook code")
  const key = yield* channels.exchange(code, endpoint)
  const after = (yield* channels.status(owner.access)).target
  return { ...owner, code, key, after }
})

const queued = Effect.gen(function* () {
  const owner = yield* configured
  const inbox = yield* Inbox
  const payload: Payload = {
    chatId, units: 1, body: "{}",
    markup: { inline_keyboard: [[{ text: "Acknowledge", callback_data: originalData }]] },
  }
  const channel = yield* inbox.prepare(owner.access, "sendMessage", payload)
  if (!channel) return yield* Effect.die("missing button destination")
  const { buttons } = yield* prepareButtons(payload)
  const message = { chat: { id: Number(chatId) }, message_id: 42 }
  yield* inbox.bind(owner.access, "sendMessage", payload, message, channel, buttons)
  const click: IncomingClick = {
    botId: owner.bot.id, tokenRevision: owner.access.tokenRevision, intakeRevision: 1, chatId,
    updateId: 999, queryId: "telegram_query_canary", chatInstance: "instance_canary",
    userId: "117", firstName: "first_name_canary", messageId: 42, chatType: "supergroup", data: buttons[0]!.id,
  }
  expect(yield* inbox.accept({ ...click, userId: "118" })).toBeNull()
  const event = yield* inbox.accept(click)
  if (!event || !event.wait) return yield* Effect.die("missing callback event or answer")
  expect(yield* inbox.accept({ ...click, queryId: "new_query" })).toBeUndefined()
  expect(yield* inbox.accept({ ...click, updateId: 1000 })).toBeUndefined()
  return { ...owner, click, event }
})

const claim = Effect.gen(function* () {
  const job = yield* (yield* Inbox).takePush()
  if (!job) return yield* Effect.die("expected a callback lease")
  return job
})

test("only a current owner can grant an endpoint and a code has one winner under concurrent exchange", () => {
  const receiver = new Receiver()
  return runInbox(receiver, Effect.gen(function* () {
    const channels = yield* Channels
    const { access, before, bot } = yield* recipient
    yield* rejects(channels.configure("101", before, "webhook", rules), "Forbidden")
    yield* rejects(channels.configure(actor, { ...before, intakeRevision: 0 }, "webhook", rules), "Conflict")
    const expired = yield* channels.configure(actor, before, "webhook", rules)
    yield* TestClock.adjust("5 minutes")
    yield* rejects(channels.exchange(expired!, endpoint))
    yield* rejects(channels.exchange(secret("unissued"), endpoint))
    expect(receiver.validations).toBe(0)

    const code = yield* channels.configure(actor, before, "webhook", rules)
    yield* rejects(channels.exchange(code!, { ...endpoint, extra: 1 }), "BadRequest")
    yield* rejects(channels.exchange(code!, { url: "invalid" }), "BadRequest")
    const attempts = yield* Effect.all([
      Effect.exit(channels.exchange(code!, endpoint)), Effect.exit(channels.exchange(code!, endpoint)),
    ], { concurrency: 2 })
    expect(attempts.filter(Exit.isSuccess).length).toBe(1)
    const previous = receiver.validations
    yield* rejects(channels.exchange(code!, endpoint))
    expect(receiver.validations).toBe(previous)
    const active = yield* channels.status(access)
    expect(active.mode).toBe("webhook")
    yield* rejects(channels.configure(actor, before, "off", rules), "Conflict")
    const stale = yield* channels.configure(actor, active.target, "webhook", rules)
    yield* (yield* Registry).admin(actor, {
      op: "botPolicy", target: target(bot), policy: { ...bot.policy, limit: bot.policy.limit + 1 },
    })
    yield* rejects(channels.exchange(stale!, endpoint), "Conflict")
    expect((yield* channels.status(access)).target.id === active.target.id).toBe(true)
  }))
})

test("SQLite preserves the click and its key through a retry, a dead letter and an owner redrive", () => {
  const receiver = new Receiver()
  receiver.statuses.push(503, 410, 204)
  return runInbox(receiver, Effect.gen(function* () {
    const channels = yield* Channels
    const { access, event, after, before, key, click } = yield* queued
    expect(pushKeyPattern.test(Redacted.value(key))).toBe(true)
    expect(yield* processPush).toBe(true)
    expect(yield* processPush).toBe(false)
    expect((yield* channels.status(access)).pending).toBe(1)
    yield* TestClock.adjust("5 seconds")
    expect(yield* processPush).toBe(true)
    const state = yield* channels.status(access)
    expect([state.dead, state.pending, state.lastStatus]).toEqual([1, 0, 410])
    expect(yield* processPush).toBe(false)
    yield* rejects(channels.redrive("101", after), "Forbidden")
    yield* rejects(channels.redrive(actor, before), "Conflict")
    yield* channels.redrive(actor, after)
    expect(yield* processPush).toBe(true)
    expect(yield* processPush).toBe(false)
    expect((yield* channels.status(access)).dead).toBe(0)
    expect(receiver.attempts.map((job) => job.attempts)).toEqual([1, 2, 1])
    const body = Redacted.value(receiver.attempts[0]!.body)
    for (const job of receiver.attempts) {
      expect(job.id === event.id && Redacted.value(job.body) === body).toBe(true)
      expect(Redacted.value(job.key) === Redacted.value(key) && Redacted.value(job.url) === endpoint.url).toBe(true)
    }
    const { callback_query, update_id } = JSON.parse(body)
    expect(update_id).toBe(1)
    expect(callback_query.id === event.id && callback_query.data === originalData).toBe(true)
    expect(callback_query.from.id === Number(click.userId) && callback_query.message.chat.id === Number(chatId)).toBe(true)
    expect(body.includes(click.queryId) || body.includes(click.data)).toBe(false)
  }))
})

test("only one worker can lease an event and an owner cannot redrive an expired dead letter", () => {
  const receiver = new Receiver()
  return runInbox(receiver, Effect.gen(function* () {
    const { after, access } = yield* queued
    const inbox = yield* Inbox
    const channels = yield* Channels
    const claims = yield* Effect.forEach([1, 2, 3, 4], () => inbox.takePush(), { concurrency: 4 })
    const winners = claims.filter((item) => item !== undefined)
    expect(winners.length).toBe(1)
    yield* inbox.finishPush(winners[0]!, { state: "dead", status: 400, nextAt: null })
    expect((yield* channels.status(access)).dead).toBe(1)
    yield* TestClock.adjust("24 hours")
    yield* channels.redrive(actor, after)
    expect(yield* inbox.takePush()).toBeUndefined()
    expect((yield* channels.status(access)).dead).toBe(0)
    yield* inbox.prune
    const sql = yield* SqlClient.SqlClient
    expect((yield* sql`SELECT 1 FROM callback_events`).length).toBe(0)
  }))
})

test("replacement drops old buttons and queued data, rotates the key and invalidates an in-flight claim", () => {
  const receiver = new Receiver()
  return runInbox(receiver, Effect.gen(function* () {
    const channels = yield* Channels
    const inbox = yield* Inbox
    const { after, key, click } = yield* queued
    const old = yield* claim
    const code = yield* channels.configure(actor, after, "webhook", rules)
    yield* old.reauthorize()
    const next = yield* channels.exchange(code!, endpoint)
    expect(Redacted.value(key) === Redacted.value(next)).toBe(false)
    yield* rejects(old.reauthorize(), "Forbidden")
    expect(yield* inbox.accept({ ...click, queryId: "new_query", updateId: 1000 })).toBeNull()
    expect(yield* inbox.takePush()).toBeUndefined()
  }))
})

test("encrypted SQLite leases survive restart and reject stale completions and revoked credentials", async () => {
  const directory = mkdtempSync(join(tmpdir(), "gateway-push-"))
  const filename = join(directory, "live.sqlite")
  const receiver = new Receiver()
  try {
    const saved = await runInbox(receiver, Effect.gen(function* () {
      const { credential, token, code, key, click } = yield* queued
      const job = yield* claim
      yield* job.reauthorize()
      return { credential, token, code, key, click, job }
    }), filename)
    const contents = readFileSync(filename)
    const { click, job } = saved
    const secrets = [real, saved.token, saved.code, saved.key, job.body]
    for (const value of [
      ...secrets.map((value) => Redacted.value(value)), endpoint.url, "canary-path", originalData, click.data,
      click.queryId, click.firstName, click.chatInstance,
    ]) expect(contents.includes(value)).toBe(false)

    await runInbox(receiver, Effect.gen(function* () {
      const registry = yield* Registry
      const inbox = yield* Inbox
      yield* TestClock.adjust("29999 millis")
      expect(yield* inbox.takePush()).toBeUndefined()
      yield* TestClock.adjust("1 millis")
      const recovered = yield* claim
      expect(recovered.attempts).toBe(2)
      expect(recovered.id === job.id && Redacted.value(recovered.body) === Redacted.value(job.body)).toBe(true)
      expect(Redacted.value(recovered.key) === Redacted.value(saved.key)).toBe(true)
      yield* inbox.finishPush(job, { state: "delivered", status: 200, nextAt: null })
      yield* recovered.reauthorize()
      yield* registry.admin(actor, { op: "revoke", target: target(saved.credential) })
      yield* rejects(recovered.reauthorize(), "Forbidden")
      expect(yield* inbox.takePush()).toBeUndefined()
    }), filename)
  } finally {
    for (const suffix of ["", "-wal", "-shm"]) rmSync(filename + suffix, { force: true })
    rmdirSync(directory)
  }
})
