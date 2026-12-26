import { expect, test } from "bun:test"
import { Effect } from "effect"
import { Bot, GrammyError, InputFile } from "grammy"
import { clientModes, fixture, provision } from "./http.fixture.ts"

test("grammY can initialize, send, upload and receive errors with all credential transports", () =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const fx = yield* fixture
    const credentials = yield* provision(fx)
    for (const mode of clientModes(fx, credentials)) {
      const { token, apiRoot, bearer } = mode
      const bot = new Bot(token, {
        client: {
          apiRoot, timeoutSeconds: 5,
          ...(bearer ? {
            fetch: (url: string, options: RequestInit) => {
              const headers = new Headers(options.headers)
              headers.set("Authorization", "Bearer " + bearer)
              return fetch(url, { ...options, headers })
            },
          } : {}),
        },
      })
      yield* Effect.promise(async () => {
        await bot.init()
        expect(String(bot.botInfo.id)).toBe(token.split(":")[0]!)
        const sent = await bot.api.sendMessage(-10012345, "سلام", { disable_notification: true })
        expect(sent.message_id).toBe(12)
        expect(sent.text).toBe("سلام")
        const rich = await bot.api.sendRichMessage(-10012345, { markdown: "**Build**", is_rtl: true })
        expect(rich.message_id).toBe(12)
        expect(fx.upstream.lastMethod).toBe("sendRichMessage")
        const content = "fixture document " + mode.label
        await bot.api.sendDocument(-10012345, new InputFile(Buffer.from(content), "probe.txt"))
        expect(fx.upstream.upload).toBe(content)
        await expect(bot.api.sendMessage(-10012345, "throttle")).rejects.toMatchObject({
          error_code: 429, parameters: { retry_after: 9 },
        })
        const before = fx.upstream.calls
        const denied = await bot.api.sendMessage(-829, "denied").catch((error: unknown) => error)
        expect(denied).toBeInstanceOf(GrammyError)
        expect(denied).toMatchObject({ error_code: 403 })
        expect(fx.upstream.calls).toBe(before)
      })
    }
    expect(fx.upstream.calls).toBe(23)
    expect(fx.upstream.mismatch || fx.upstream.leakedHeader).toBe(false)
  }))), 20_000)
