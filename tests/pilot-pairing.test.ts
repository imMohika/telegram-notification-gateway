import { expect, test } from "bun:test"
import { Effect, Layer, Redacted } from "effect"
import { FetchHttpClient } from "effect/http"
import { Pairing, PairingLive, parseTokens } from "../src/pilot/pairing.ts"
import { TelegramLive } from "../src/telegram/index.ts"

const card = { controller: "101:control-canary", managed: "102:sender-canary", relay: "103:relay-canary" }
test("pilot cards require three distinct bot identities and never render their values", async () => {
  await Effect.runPromise(Effect.gen(function* () {
    const success = yield* parseTokens(card)
    expect(JSON.stringify(success)).not.toContain("canary")
    expect(Redacted.value(success.managed) === card.managed).toBe(true)
    for (const invalid of [null, { ...card, extra: "" }, { ...card, relay: "" }, { ...card, managed: "101:second" }]) {
      const error = yield* Effect.flip(parseTokens(invalid))
      expect(JSON.stringify(error)).not.toContain("canary")
      expect(["Input", "Credentials"]).toContain(error.kind)
    }
  }))
})

class BotDouble {
  readonly calls: string[] = []
  readonly commands: string[] = []
  webhookBot = 0
  publicGroup = false
  missingBot = false
  readonly layer = PairingLive.pipe(
    Layer.provide(TelegramLive),
    Layer.provide(FetchHttpClient.layer),
    Layer.provide(Layer.succeed(FetchHttpClient.Fetch, Object.assign(
      async (url: unknown, init?: RequestInit) => {
        const endpoint = new URL(String(url))
        const [, id, method] = /^\/bot(\d+):[^/]+\/(\w+)$/.exec(endpoint.pathname) ?? []
        this.calls.push(String(method))
        expect(endpoint.origin === "https://api.telegram.org").toBe(true)
        expect(init?.redirect).toBe("manual")
        expect(new Headers(init?.headers).has("traceparent")).toBe(false)
        const user = { id: Number(id), is_bot: true, username: "pilot" + id + "_bot" }
        const answer = (result: unknown) => Response.json({ ok: true, result })
        if (method === "getMe") return answer(user)
        if (method === "getWebhookInfo") return answer({ url: this.webhookBot === user.id ? "https://owner.invalid/hook" : "" })
        if (method === "getChat") return answer({ id: -88, type: "supergroup", ...(this.publicGroup && { username: "public" }) })
        if (method === "getChatMember") return answer({ status: this.missingBot ? "left" : "member", user })
        if (method === "getUpdates" && this.calls.filter((m) => m === "getUpdates").length === 1) {
          const from = { id: 7, first_name: "Owner", is_bot: false }
          const direct = {
            message_id: 42, date: 1234, chat: { id: 7, type: "private", first_name: "Owner" },
            text: this.commands[0], from, entities: [{ type: "bot_command", offset: 0, length: 6 }],
          }
          const group = { chat: { id: -88, type: "supergroup" }, text: this.commands[1], from }
          return answer([
            { update_id: 1, message: { ...direct, forward_origin: {} } },
            { update_id: 2, message: { ...group, chat: { ...group.chat, id: -99 } } },
            { update_id: 3, message: direct },
            { update_id: 4, message: { ...group, from: { id: 8, is_bot: false }, chat: { ...group.chat, id: -77 } } },
            { update_id: 5, message: { ...group, via_bot: {}, chat: { ...group.chat, id: -66 } } },
            { update_id: 6, message: group },
          ])
        }
        if (method === "getUpdates" && this.calls.filter((m) => m === "getUpdates").length === 2) return answer([])
        return new Response(null, { status: 409 })
      }, { preconnect: fetch.preconnect },
    ))),
  )
  readonly notify = (line: string) => Effect.sync(() => {
    expect(line).not.toContain("canary")
    const command = /\/(?:start|pilot@pilot101_bot) [0-9a-f]{24}$/.exec(line)?.[0]
    if (command) this.commands.push(command)
  })
  pair() {
    const notify = this.notify
    return Effect.gen(function* () {
      return yield* (yield* Pairing).pair(yield* parseTokens(card), notify)
    }).pipe(Effect.provide(this.layer))
  }
}

test("only matching private and group commands from the same account pair the three bots", async () => {
  const bots = new BotDouble()
  const paired = await Effect.runPromise(bots.pair())
  expect(paired).toMatchObject({ userId: "7", chatId: "-88" })
  expect(Redacted.value(paired.start).update_id).toBe(3)
  expect(JSON.stringify(paired)).not.toContain("Owner")
  expect(bots.commands).toHaveLength(2)
  expect(bots.calls.filter((m) => m === "getChatMember")).toHaveLength(3)
  expect(bots.calls.at(-1)).toBe("getUpdates")
})

test("an existing webhook on any bot aborts before polling or mutation", async () => {
  for (const id of [101, 102, 103]) {
    const bots = new BotDouble()
    bots.webhookBot = id
    expect((await Effect.runPromise(Effect.flip(bots.pair()))).kind).toBe("ExistingWebhook")
    expect(bots.commands).toHaveLength(0)
    expect(bots.calls.every((m) => ["getMe", "getWebhookInfo"].includes(m))).toBe(true)
  }
})

test("pairing rejects public groups and absent bots", async () => {
  for (const field of ["publicGroup", "missingBot"] as const) {
    const bots = new BotDouble()
    bots[field] = true
    expect((await Effect.runPromise(Effect.flip(bots.pair()))).kind).toBe("Group")
  }
})

test("the controller-only check uses just the private update and never touches group membership or webhooks", async () => {
  const bots = new BotDouble()
  const owner = await Effect.runPromise(Effect.gen(function* () {
    return yield* (yield* Pairing).menu(Redacted.make(card.controller), bots.notify)
  }).pipe(Effect.provide(bots.layer)))
  expect(owner.userId).toBe("7")
  expect(Redacted.value(owner.start).update_id).toBe(3)
  expect(bots.commands).toHaveLength(1)
  expect(bots.calls).toEqual(["getMe", "getWebhookInfo", "getUpdates", "getUpdates"])
})
