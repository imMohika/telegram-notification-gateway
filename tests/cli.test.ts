import { expect, test } from "bun:test"
import { join } from "node:path"
import { BunServices } from "@effect/platform-bun"
import { ConfigProvider, Console, Effect, FileSystem, Layer, Redacted } from "effect"
import { Command } from "effect/cli"
import { FetchHttpClient } from "effect/http"
import { GatewayClient, GatewayClientLive } from "../src/cli/client.ts"
import { claimToFile, tng } from "../src/cli/commands.ts"
import { fixture, fixtureTokens } from "./http.fixture.ts"
import { actor, policy, request, secret } from "./registry.fixture.ts"

const base = "https://gateway.example.invalid"
const clientLayer = (send: typeof fetch) => GatewayClientLive.pipe(
  Layer.provide(FetchHttpClient.layer),
  Layer.provide(Layer.succeed(FetchHttpClient.Fetch, send)),
  Layer.provideMerge(BunServices.layer),
)
const code = secret("ex_" + "t".repeat(43))

test("CLI enrolls, claims exactly once to a new file and authenticates both credential types over the HTTP gateway", () =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const fx = yield* fixture
    let calls = 0
    const transport = Object.assign(async (input: unknown, init?: RequestInit) => {
      const url = new URL(String(input))
      if (url.origin !== base || init?.redirect !== "manual") throw new Error("Unexpected CLI transport")
      calls++
      return fetch(fx.origin + url.pathname, init)
    }, { preconnect: fetch.preconnect })
    const ctx = yield* Layer.build(clientLayer(transport))
    const gateway = yield* Effect.service(GatewayClient).pipe(Effect.provideContext(ctx))
    const fs = yield* Effect.service(FileSystem.FileSystem).pipe(Effect.provideContext(ctx))
    const output: string[] = []
    const capture = (...args: unknown[]) => { output.push(String(args)) }
    const terminal = { ...(yield* Console.Console), log: capture, error: capture }
    const run = (options: string[], env: Record<string, string>) =>
      Command.runWith(tng, { version: "test", renderErrors: false })([...options, "--origin", base]).pipe(
        Effect.provideService(Console.Console, terminal),
        Effect.provide(ConfigProvider.layer(ConfigProvider.fromUnknown(env))),
        Effect.provideContext(ctx),
      )
    for (const mode of ["managed", "relay"] as const) {
      const real = mode === "managed" ? fixtureTokens.managed : fixtureTokens.keyed
      const enrollment = yield* request({ op: "enroll", mode }).pipe(Effect.provideContext(fx.context))
      yield* run(["enroll"], { TNG_CODE: Redacted.value(enrollment), TNG_BOT_TOKEN: real })
      const pending = (yield* fx.registry.snapshot()).bots.find((bot) => bot.status === "pending")!
      yield* fx.registry.admin(actor, { op: "approve", target: pending })
      const bot = (yield* fx.registry.snapshot()).bots.find((item) => item.id === pending.id)!
      const claim = yield* request({
        op: "issue", bots: [bot], label: "cli", policy, kind: mode === "managed" ? "virtual" : "relay", expiresAt: null,
      }).pipe(Effect.provideContext(fx.context))
      const target = join(fx.directory, ".env." + mode)
      const save = (value: ReturnType<typeof secret>) =>
        claimToFile(base, value, target).pipe(Effect.provideContext(ctx))
      const before = calls
      expect((yield* Effect.flip(save(secret("malformed")))).kind).toBe("Code")
      expect(calls).toBe(before)
      expect((yield* Effect.flip(save(code))).kind).toBe("Rejected")
      expect(yield* fs.exists(target)).toBeFalse()
      yield* fs.writeFileString(target, "keep")
      expect((yield* Effect.flip(save(claim))).kind).toBe("Output")
      expect(yield* fs.readFileString(target)).toBe("keep")
      expect(calls).toBe(before + 1)
      yield* fs.remove(target)
      yield* run(["claim", "--output", target], { TNG_CODE: Redacted.value(claim) })
      const saved = yield* fs.readFileString(target)
      expect(saved.includes("TELEGRAM_API_ROOT=" + base)).toBeTrue()
      expect(saved.includes(real) || saved.includes(Redacted.value(claim))).toBeFalse()
      if (process.platform !== "win32") expect((yield* fs.stat(target)).mode & 0o777).toBe(0o600)
      const fields = Object.fromEntries(saved.trim().split("\n").map((line) => line.split("=")))
      if (mode === "managed") {
        expect(Boolean(fields.TELEGRAM_TOKEN)).toBeTrue()
        yield* run(["check"], fields)
      } else {
        expect(Boolean(fields.TELEGRAM_RELAY_KEY)).toBeTrue()
        yield* run(["check", "--keyed"], { ...fields, TELEGRAM_TOKEN: real })
      }
      expect((yield* Effect.flip(gateway.claim(base, claim))).kind).toBe("Rejected")
      const transcript = output.join("\n")
      for (const value of [real, Redacted.value(enrollment), Redacted.value(claim), fields.TELEGRAM_TOKEN,
        fields.TELEGRAM_RELAY_KEY]) {
        if (value) expect(transcript.includes(value)).toBeFalse()
      }
      expect(transcript).toContain("No notification was sent.")
    }
    expect(fx.upstream.calls).toBe(4)
    expect(fx.upstream.leakedHeader).toBeFalse()
  }))), 15_000)

test("CLI refuses unsafe origins, redirects, malformed replies and connection errors without exposing secrets", () => {
  let calls = 0
  const transport = Object.assign(async () => {
    calls++
    if (calls === 1) return Response.redirect("https://outside.invalid", 307)
    if (calls === 2) return Response.json({ ok: true, result: { token: "123:token\nOTHER_KEY=oops" } })
    throw new Error("Secret failure marker")
  }, { preconnect: fetch.preconnect })
  return Effect.runPromise(Effect.gen(function* () {
    const client = yield* GatewayClient
    for (const bad of ["http://insecure.example", base + "/leak", base + "?query", "https://bad@example.org"]) {
      expect((yield* Effect.flip(client.claim(bad, code))).kind).toBe("Origin")
    }
    expect(calls).toBe(0)
    for (const kind of ["Transport", "InvalidReply", "Transport"] as const) {
      const error = yield* Effect.flip(client.claim(base, code))
      expect(error.kind).toBe(kind)
      expect(JSON.stringify(error).includes("Secret failure marker")).toBeFalse()
      expect(JSON.stringify(error).includes(Redacted.value(code))).toBeFalse()
    }
    expect(calls).toBe(3)
  }).pipe(Effect.provide(clientLayer(transport))))
})
