import { expect, test } from "bun:test"
import { Effect } from "effect"
import { home } from "../src/controller/views.ts"
import { simulator } from "../src/controller/simulator.ts"
import { Operator, type Page, type Step } from "../src/controller/ui.ts"
import { methods } from "../src/services/contracts.ts"
import { MessageOwnership } from "../src/services/ownership.ts"
import { fixture, provision, type Fixture } from "./http.fixture.ts"
import { actor, target } from "./registry.fixture.ts"

const chat = "-10012345"
const request = { method: "POST", headers: { "content-type": "application/json" } }
const screen = (fx: Fixture, step: Step) =>
  step.pipe(Effect.provideService(Operator, actor), Effect.provideContext(fx.context))
const choose = (fx: Fixture, page: Page, label: string) => {
  const option = page.rows.flat().find((item) => item.text === label)
  if (!option) throw new Error("Missing control " + label)
  return screen(fx, option.next)
}

test("a controller draft configures templates and topic rules that take effect at the next HTTP request", () =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const fx = yield* fixture
    const { virtual } = yield* provision(fx)
    let page = yield* screen(fx, home())
    const click = Effect.fnUntraced(function* (name: string) { page = yield* choose(fx, page, name) })
    const input = Effect.fnUntraced(function* (text: string) { page = yield* screen(fx, page.input!(text)) })
    yield* click("Managed bots")
    yield* click("@test_103_bot · active")
    yield* click("Permissions")
    yield* click("Content rules")
    yield* click("Define templates")
    yield* click("Add or replace")
    yield* input("status Build {{id}} complete")
    yield* click("‹ Back")
    yield* click("Template access")
    yield* input("status")
    yield* click("Block links")
    yield* click("Topics")
    yield* input(chat + ":7")
    yield* click("‹ Back")
    yield* click("Review changes")
    expect(page.text).toContain("Templates only · status")
    expect(page.text).toContain("Topics · " + chat + ":7")
    const send = (data: object) => fx.call("/bot" + virtual + "/sendMessage", {
      ...request, body: JSON.stringify({ chat_id: chat, ...data }),
    })
    expect((yield* send({ text: "free" })).status).toBe(200)
    yield* click("Confirm")
    const calls = fx.upstream.calls
    const valid = { template: "status", variables: { id: "test-7" }, message_thread_id: 7 }
    for (const input of [
      { text: "free", message_thread_id: 7 }, { ...valid, message_thread_id: 9 },
      { ...valid, variables: { id: "https://hidden.invalid" } },
    ]) expect((yield* send(input)).status).toBe(403)
    for (const extra of [
      { text: "override" }, { parse_mode: "HTML" }, { entities: [] }, { unexpected: true },
      { reply_parameters: { message_id: 1 } }, { link_preview_options: { url: "https://hidden.invalid" } },
    ]) expect((yield* send({ ...valid, ...extra })).status).toBe(400)
    const conflict = yield* fx.call("/bot" + virtual + "/sendMessage?text=override",
      { ...request, body: JSON.stringify({ chat_id: chat, ...valid }) })
    expect(conflict.status).toBe(400)
    expect(fx.upstream.calls).toBe(calls)
    const response = yield* send(valid)
    expect(response.status).toBe(200)
    expect(yield* Effect.promise(() => response.json())).toMatchObject({ result: { text: "Build test-7 complete" } })
    const form = new URLSearchParams({
      chat_id: chat, template: "status", variables: JSON.stringify(valid.variables), message_thread_id: "7",
    })
    const second = yield* fx.call("/bot" + virtual + "/sendMessage", { method: "POST", body: form })
    expect(second.status).toBe(200)
    expect(fx.upstream.calls).toBe(calls + 2)
    for (const input of ["Build test-7", "hidden.invalid", "Build {{id}}"]) {
      expect(JSON.stringify(fx.logs).includes(input)).toBe(false)
    }
  }))))

test("credential restrictions enforce upload bytes and nested markup over the actual HTTP gateway", () =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const fx = yield* fixture
    const { virtual } = yield* provision(fx)
    const snapshot = yield* fx.registry.snapshot()
    const bot = snapshot.bots.find((row) => row.mode === "managed")!
    const cred = snapshot.credentials.find((row) => row.kind === "virtual")!
    yield* fx.registry.admin(actor, {
      op: "credentialPolicy", target: target(cred), bots: [target(bot)], expiresAt: null,
      policy: { ...cred.policy, maxUploadBytes: 10, mediaTypes: ["document"], allowFormatting: false },
    })
    const upload = (size: number, caption = false) => {
      const body = new FormData()
      body.set("document", new File(["x".repeat(size)], "notes.txt"))
      body.set("chat_id", chat)
      if (caption) {
        body.set("caption", "sample")
        body.set("caption_entities", JSON.stringify([{ type: "bold", offset: 0, length: 2 }]))
      }
      return fx.call("/bot" + virtual + "/sendDocument", { method: "POST", body })
    }
    const before = fx.upstream.calls
    expect((yield* upload(11)).status).toBe(403)
    expect((yield* upload(10, true)).status).toBe(403)
    expect(fx.upstream.calls).toBe(before)
    expect((yield* upload(10)).status).toBe(200)
    expect(fx.upstream.calls).toBe(before + 1)
  }))))

test("token-only simulations recheck relay mode before reporting access", () =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const fx = yield* fixture
    yield* provision(fx)
    const bot = (yield* fx.registry.snapshot()).bots.find((row) => row.relayAuth === "token_only")!
    const list = yield* choose(fx, yield* screen(fx, home()), "Relay allowlist")
    const detail = yield* choose(fx, list, "@test_101_bot · active")
    const choices = yield* choose(fx, detail, "Simulate")
    const prompt = yield* choose(fx, choices, "sendMessage")
    const probe = screen(fx, prompt.input!(JSON.stringify({ chat_id: chat, text: "example" })))
    expect((yield* probe).text).toContain("Allowed by the current policy")
    yield* fx.registry.admin(actor, { op: "auth", target: target(bot), auth: "key_required" })
    expect((yield* probe).text).toContain("does not permit token-only access")
    expect(fx.upstream.calls).toBe(3)
  }))))

test("the simulator checks live grants, ownership and topic restrictions without dispatch, activity or quota changes", () =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const fx = yield* fixture
    const { virtual } = yield* provision(fx)
    const managed = Effect.map(fx.registry.snapshot(), (snapshot) => ({
      bot: snapshot.bots.find((row) => row.mode === "managed")!,
      cred: snapshot.credentials.find((row) => row.kind === "virtual")!,
    }))
    const { bot } = yield* managed
    yield* fx.registry.admin(actor, {
      op: "botPolicy", target: target(bot), policy: { ...bot.policy, methods, limit: 1, topics: [chat + ":9"] },
    })
    const current = yield* managed
    yield* fx.registry.admin(actor, {
      op: "credentialPolicy", target: target(current.cred), bots: [target(current.bot)], expiresAt: null,
      policy: { ...current.cred.policy, methods, allowUrls: false },
    })
    const { cred } = yield* managed
    const choices = yield* screen(fx, simulator(cred.id, home()))
    const sendPrompt = yield* choose(fx, choices, "sendMessage")
    const probe = (fields: object) => screen(fx, sendPrompt.input!(JSON.stringify({ chat_id: chat, ...fields })))
    const valid = { text: "sample", message_thread_id: 9 }
    const before = fx.upstream.calls
    expect((yield* probe(valid)).text).toContain("Allowed by the current policy")
    expect((yield* probe({ ...valid, message_thread_id: 8 })).text).toContain("outside the allowed topics")
    expect((yield* probe({ ...valid, text: "https://test.invalid" })).text).toContain("blocks links")
    expect((yield* probe({ ...valid, chat_id: -7 })).text).toContain("does not allow this destination")
    expect((yield* probe({ ...valid, extra: 1 })).text).toContain("Invalid request")
    const editPrompt = yield* choose(fx, choices, "editMessageText")
    const edit = screen(fx, editPrompt.input!(JSON.stringify({ chat_id: chat, message_id: 44, text: "test" })))
    expect((yield* edit).text).toContain("no current ownership")
    yield* MessageOwnership.use((ownership) => ownership.record({ botId: bot.id, credentialId: cred.id, tokenRevision: 1 },
      { chat: { id: Number(chat) }, message_id: 44, message_thread_id: 9 })).pipe(Effect.provideContext(fx.context))
    expect((yield* edit).text).toContain("Allowed by the current policy")
    expect(fx.upstream.calls).toBe(before)
    expect(yield* fx.registry.history({ limit: 10, offset: 0 })).toHaveLength(0)
    const body = JSON.stringify({ chat_id: chat, ...valid })
    expect((yield* fx.call("/bot" + virtual + "/sendMessage", { ...request, body })).status).toBe(200)
    yield* fx.registry.admin(actor, { op: "disable", target: target(cred) })
    expect((yield* probe(valid)).text).toContain("credential is disabled")
  }))))
