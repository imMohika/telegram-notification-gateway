import { expect, test } from "bun:test"
import { Clock, Context, Effect, Layer, Redacted } from "effect"
import { deliveryMenu, intakeMenu } from "../src/controller/callbacks.ts"
import { diagnostics } from "../src/controller/diagnostics.ts"
import { Operator, type Page, type Step } from "../src/controller/ui.ts"
import { home } from "../src/controller/views.ts"
import { handleRequest } from "../src/gateway/http.ts"
import { Channels, ChannelsLive } from "../src/inbound/channels.ts"
import { Intake } from "../src/inbound/intake.ts"
import { Push } from "../src/inbound/push.ts"
import { fixture, fixtureTokens, provision, type Fixture } from "./http.fixture.ts"
import { headers, launch } from "./miniapp.fixture.ts"
import { actor, target } from "./registry.fixture.ts"

const navigate = Effect.fnUntraced(function* (fx: Fixture, start: Step, ...labels: string[]) {
  const view = (step: Step) => step.pipe(Effect.provideService(Operator, actor), Effect.provideContext(fx.context))
  let page = yield* view(start)
  for (const label of labels) {
    const next = page.rows.flat().find((button) => button.text === label)?.next
    if (!next) return yield* Effect.die("Missing controller action")
    page = yield* view(next)
  }
  return page
})

function link(page: Page, purpose: string) {
  if (!page.code || !page.miniApp) throw new Error("Missing exchange")
  const code = Redacted.value(page.code)
  const { pathname, search, hash } = new URL(page.miniApp.url)
  expect(pathname.startsWith("/miniapp/" + purpose + "/") && !search && !hash).toBe(true)
  expect(page.miniApp.url.includes(code)).toBe(false)
  return { pathname, code }
}

const relay = Effect.fnUntraced(function* () {
  const fx = yield* fixture
  yield* provision(fx)
  const bot = (yield* fx.registry.snapshot()).bots.find((row) => row.relayAuth === "token_only")!
  const now = yield* Clock.currentTimeMillis
  const post = (path: string, id = actor, extra = {}) => fx.call(path, {
    method: "POST", headers, body: JSON.stringify({ initData: launch(now, id), token: fixtureTokens.plain, ...extra }),
  })
  const bearer = (purpose: string, code: string) => fx.call("/exchange/" + purpose, {
    method: "POST", headers: { ...headers, authorization: "Bearer " + code },
    body: JSON.stringify({ token: fixtureTokens.plain }),
  })
  return { fx, bot, post, bearer }
})

test("Mini App relay intake applies the confirmed action only once and shares consumption with bearer requests", () =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const { fx, bot, post, bearer } = yield* relay()
    const menu = intakeMenu(bot, home())
    const before = fx.upstream.calls
    const connect = yield* navigate(fx, menu, "Enable callbacks", "Confirm")
    const { pathname, code } = link(connect, "intake")
    expect(connect.miniApp?.text).toBe("Connect callbacks")
    expect((yield* fx.call(pathname)).status).toBe(200)
    expect((yield* post(pathname, "100")).status).toBe(401)
    expect((yield* post(pathname.replace("/intake/", "/diagnostics/"))).status).toBe(401)
    expect((yield* post(pathname, actor, { enable: false })).status).toBe(400)
    expect(fx.upstream.calls).toBe(before)
    expect((yield* post(pathname)).status).toBe(200)
    expect(fx.upstream.hooks.size).toBe(1)
    expect((yield* bearer("intake", code)).status).toBe(401)
    const disconnect = yield* navigate(fx, menu, "Disconnect", "Confirm")
    const other = link(disconnect, "intake")
    expect(disconnect.miniApp?.text).toBe("Disconnect callbacks")
    expect((yield* bearer("intake", other.code)).status).toBe(200)
    expect((yield* post(other.pathname)).status).toBe(401)
    expect(fx.upstream.hooks.size).toBe(0)
    expect(fx.upstream.calls - before).toBe(4)
  }))))

test("relay check cannot become a test send and competing redemptions send only one reviewed test", () =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const { fx, bot, post, bearer } = yield* relay()
    const menu = diagnostics(bot, null, home(), "-10012345")
    const check = yield* navigate(fx, menu, "Check Telegram")
    const { pathname, code } = link(check, "diagnostics")
    expect(check.miniApp?.text).toBe("Check relay")
    const before = fx.upstream.calls
    expect((yield* post(pathname, "100")).status).toBe(401)
    expect((yield* post(pathname, actor, { send: true })).status).toBe(400)
    expect(fx.upstream.calls).toBe(before)
    expect((yield* post(pathname)).status).toBe(200)
    expect((yield* bearer("diagnostics", code)).status).toBe(401)
    expect((yield* navigate(fx, menu)).text.includes("Authentication verified")).toBe(true)
    const review = yield* navigate(fx, menu, "Test delivery")
    expect(!!review.miniApp).toBe(false)
    const send = yield* navigate(fx, menu, "Test delivery", "Confirm")
    const other = link(send, "diagnostics")
    expect(send.miniApp?.text).toBe("Send reviewed test")
    const calls = fx.upstream.calls
    const results = yield* Effect.all([post(other.pathname), bearer("diagnostics", other.code)], { concurrency: "unbounded" })
    expect(results.map((r) => r.status).sort()).toEqual([200, 401])
    expect(fx.upstream.calls - calls).toBe(1)
    expect(fx.upstream.lastMethod).toBe("sendMessage")
    const telemetry = JSON.stringify([fx.logs, fx.spans.map((s) => [...s.attributes])])
    for (const value of [code, other.code, fixtureTokens.plain, "Gateway delivery test"]) {
      expect(telemetry.includes(value)).toBe(false)
    }
  }))))

test("webhook Mini App verifies ownership before destination validation and reveals the signing key once", () =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const fx = yield* fixture
    yield* provision(fx)
    const { bots, credentials } = yield* fx.registry.snapshot()
    const bot = bots.find((item) => item.mode === "managed")!
    const credentialId = credentials.find((item) => item.botIds.includes(bot.id))!.id
    yield* Context.get(fx.context, Intake).configure(actor, target(bot), true, 0)
    const menu = deliveryMenu(bot, credentialId, home())
    const actions = ["Signed webhook", "Any Telegram user", "Continue", "Confirm"]
    const now = yield* Clock.currentTimeMillis
    const blocked = link(yield* navigate(fx, menu, ...actions), "webhook")
    expect((yield* fx.call(blocked.pathname, {
      method: "POST", headers, body: JSON.stringify({ initData: launch(now), url: "https://127.0.0.1/events" }),
    })).status).toBe(400)
    let validations = 0
    const local = yield* Layer.build(Layer.fresh(ChannelsLive).pipe(Layer.provide(Layer.mock(Push, {
      validate: () => Effect.sync(() => { validations++ }),
    })))).pipe(Effect.provideContext(fx.context))
    const context = Context.merge(fx.context, local)
    const page = yield* navigate({ ...fx, context }, menu, ...actions)
    const { pathname, code } = link(page, "webhook")
    const url = "https://receiver.example/events"
    // A different service instance has the same SQLite database but no link.
    expect((yield* fx.call(pathname, {
      method: "POST", headers, body: JSON.stringify({ initData: launch(now), url }),
    })).status).toBe(401)
    const post = (id = actor) => handleRequest(new Request(headers.origin + pathname, {
      method: "POST", headers, body: JSON.stringify({ initData: launch(now, id), url }),
    })).pipe(Effect.provideContext(context))
    expect((yield* post("100")).status).toBe(401)
    expect(validations).toBe(0)
    const response = yield* post()
    expect(response.status).toBe(200)
    expect(response.headers.get("cache-control")).toBe("no-store")
    const body = yield* Effect.promise(() => response.json() as Promise<{ result: { signing_key: string } }>)
    expect(body.result.signing_key.startsWith("wh_")).toBe(true)
    expect((yield* post()).status).toBe(401)
    expect((yield* fx.call("/exchange/webhooks", {
      method: "POST", headers: { ...headers, authorization: "Bearer " + code }, body: JSON.stringify({ url }),
    })).status).toBe(401)
    expect(validations).toBe(1)
    expect((yield* Context.get(context, Channels).status({ botId: bot.id, credentialId })).mode).toBe("webhook")
    const telemetry = JSON.stringify([fx.logs, fx.spans.map((s) => [...s.attributes])])
    for (const value of [url, code, body.result.signing_key]) expect(telemetry.includes(value)).toBe(false)
  }))))
