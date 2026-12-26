import { expect, test } from "bun:test"
import { Effect } from "effect"
import { clientModes, fixture, provision } from "./http.fixture.ts"

test("Bun Fetch supports all credential transports without an SDK", () =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const fx = yield* fixture
    const clients = clientModes(fx, yield* provision(fx))
    for (const { apiRoot, token, bearer, label } of clients) {
      const call = (method: string, body?: URLSearchParams | FormData) => Effect.tryPromise({
        try: async (signal) => {
          const response = await fetch(apiRoot + "/bot" + token + "/" + method, {
            ...(body ? { method: "POST", body } : {}),
            headers: bearer ? { Authorization: "Bearer " + bearer } : {},
            signal, redirect: "error",
          })
          return { status: response.status, json: await response.json() }
        },
        catch: () => new Error("Fetch compatibility check failed for " + label),
      })
      expect((yield* call("getMe")).json).toMatchObject({
        ok: true, result: { id: Number(token.split(":")[0]) },
      })
      const send = (text: string, chatId = "-10012345") =>
        call("sendMessage", new URLSearchParams({ text, chat_id: chatId }))
      expect((yield* send("Fetch ✓")).json).toMatchObject({
        ok: true, result: { message_id: 12, text: "Fetch ✓" },
      })
      const data = new FormData()
      data.set("document", new Blob(["fetch-" + label]), "test.txt")
      data.set("chat_id", "-10012345")
      expect((yield* call("sendDocument", data)).status).toBe(200)
      expect(fx.upstream.upload).toBe("fetch-" + label)
      expect(yield* send("throttle")).toMatchObject({
        status: 429, json: { ok: false, parameters: { retry_after: 9 } },
      })
      const before = fx.upstream.calls
      expect((yield* send("blocked", "-112")).status).toBe(403)
      expect(fx.upstream.calls).toBe(before)
    }
    expect(fx.upstream.mismatch || fx.upstream.leakedHeader).toBe(false)
  }))), 20_000)
