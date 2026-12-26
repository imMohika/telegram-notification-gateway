import { expect, test } from "bun:test"
import { join } from "node:path"
import { BunServices } from "@effect/platform-bun"
import { ConfigProvider, Console, Context, Effect, FileSystem, Layer, Redacted } from "effect"
import { Command } from "effect/cli"
import { FetchHttpClient } from "effect/http"
import { GatewayClient, GatewayClientLive } from "../src/cli/client.ts"
import { claimToFile, tng, webhookToFile } from "../src/cli/commands.ts"
import { handleRequest } from "../src/gateway/http.ts"
import { Channels, ChannelsLive } from "../src/inbound/channels.ts"
import { Intake } from "../src/inbound/intake.ts"
import { Push } from "../src/inbound/push.ts"
import { fixture, fixtureTokens, provision } from "./http.fixture.ts"
import { actor, policy, request, secret, target } from "./registry.fixture.ts"

const base = "https://gateway.example.invalid"
const clientLayer = (send: typeof fetch) => GatewayClientLive.pipe(
  Layer.provide(FetchHttpClient.layer),
  Layer.provide(Layer.succeed(FetchHttpClient.Fetch, send)),
  Layer.provideMerge(BunServices.layer),
)
const code = secret("ex_" + "t".repeat(43))

const testCli = Effect.fnUntraced(function* (transport: typeof fetch) {
  const ctx = yield* Layer.build(clientLayer(transport))
  const gateway = Context.get(ctx, GatewayClient)
  const fs = Context.get(ctx, FileSystem.FileSystem)
  const output: string[] = []
  const capture = (...args: unknown[]) => { output.push(String(args)) }
  const terminal = { ...(yield* Console.Console), log: capture, error: capture }
  const run = (options: string[], env: Record<string, string>) =>
    Command.runWith(tng, { version: "test", renderErrors: false })([...options, "--origin", base]).pipe(
      Effect.provideService(Console.Console, terminal),
      Effect.provide(ConfigProvider.layer(ConfigProvider.fromUnknown(env))),
      Effect.provideContext(ctx),
    )
  return { ctx, gateway, fs, output, run }
})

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
    const { ctx, gateway, fs, output, run } = yield* testCli(transport)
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

test("CLI connects and disconnects relay intake and registers a webhook without disclosing secrets", () =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const fx = yield* fixture
    yield* provision(fx)
    const token = fixtureTokens.plain
    const endpoint = "https://hooks.example.invalid/private-path"
    const bot = (yield* fx.registry.snapshot()).bots.find((row) => row.telegramId === token.split(":")[0])!
    const intake = Context.get(fx.context, Intake)
    const recipient = { botId: bot.id, credentialId: null }
    // Use the real exchange handler and database. Substitute only the external
    // endpoint check so registration cannot resolve or contact the public DNS.
    const local = yield* Layer.build(Layer.fresh(ChannelsLive).pipe(Layer.provide(Layer.mock(Push, {
      validate: (url) => Effect.sync(() => { expect(Redacted.value(url) === endpoint).toBeTrue() }),
    })))).pipe(Effect.provideContext(fx.context))
    const channels = Context.get(local, Channels)
    const context = Context.add(fx.context, Channels, channels)
    const paths: string[] = []
    const transport = Object.assign(async (input: unknown, init?: RequestInit) => {
      const req = new Request(String(input), init)
      const url = new URL(req.url)
      if (url.origin !== base || url.search || req.method !== "POST" ||
        init?.redirect !== "manual" || init.credentials !== "omit") throw new Error("Unexpected CLI request")
      paths.push(url.pathname)
      return Effect.runPromise(handleRequest(req).pipe(Effect.provideContext(context)))
    }, { preconnect: fetch.preconnect })
    const { ctx, gateway, fs, output, run } = yield* testCli(transport)
    const apply = Effect.fnUntraced(function* (enable: boolean) {
      const state = yield* intake.status(bot.id)
      const oneTime = yield* intake.configure(actor, target(bot), enable, state.revision)
      if (!oneTime) return yield* Effect.die("Missing relay code")
      yield* run(["intake"], { TNG_CODE: Redacted.value(oneTime), TNG_BOT_TOKEN: token })
      expect((yield* intake.status(bot.id)).enabled).toBe(enable)
      expect((yield* Effect.flip(gateway.intake(base, oneTime, secret(token)))).kind).toBe("Rejected")
      return Redacted.value(oneTime)
    })
    const connect = yield* apply(true)
    const singleUse = yield* channels.configure(actor, (yield* channels.status(recipient)).target, "webhook", {
      users: null, singleUse: true, ttl: 3600,
    })
    if (!singleUse) return yield* Effect.die("Missing webhook code")
    const destination = join(fx.directory, ".env.webhook")
    const write = webhookToFile(base, singleUse, secret(endpoint), destination).pipe(Effect.provideContext(ctx))
    yield* fs.writeFileString(destination, "existing")
    expect((yield* Effect.flip(write)).kind).toBe("Output")
    expect(yield* fs.readFileString(destination)).toBe("existing")
    expect(paths).toEqual(["/exchange/intake", "/exchange/intake"])
    yield* fs.remove(destination)
    const env = { TNG_CODE: Redacted.value(singleUse), TNG_WEBHOOK_URL: endpoint }
    yield* run(["webhook", "--output", destination], env)
    const saved = yield* fs.readFileString(destination)
    expect(/^GATEWAY_SIGNING_KEY=wh_[a-zA-Z0-9_-]{43}\n$/.test(saved)).toBeTrue()
    if (process.platform !== "win32") expect((yield* fs.stat(destination)).mode & 0o777).toBe(0o600)
    expect((yield* channels.status(recipient)).mode).toBe("webhook")
    expect((yield* Effect.flip(gateway.webhook(base, singleUse, secret(endpoint)))).kind).toBe("Rejected")
    const disconnect = yield* apply(false)
    expect(paths.slice(2)).toEqual(["/exchange/webhooks", "/exchange/webhooks", "/exchange/intake", "/exchange/intake"])
    const transcript = output.join("\n")
    expect(transcript).toContain("intake enabled")
    expect(transcript).toContain("intake disabled")
    expect(transcript).toContain("signing key saved")
    for (const secret of [connect, disconnect, token, endpoint, env.TNG_CODE, saved.trim().slice("GATEWAY_SIGNING_KEY=".length)]) {
      expect(transcript.includes(secret)).toBeFalse()
    }
  }))))

test("CLI rejects secret flags, invalid callback inputs and unsafe exchange replies without leaving files", () =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    let calls = 0
    const key = "wh_" + "s".repeat(43)
    const endpoint = "https://hooks.example.invalid/private-path"
    const transport = Object.assign(async () => {
      calls++
      if (calls === 1) return Response.json({ ok: true, result: { enabled: "false" } })
      if (calls === 2) return Response.redirect("https://outside.invalid", 307)
      if (calls === 3) return Response.json({ ok: true, result: { signing_key: key + "\nINJECT=value" } })
      if (calls === 4) return Response.json({ ok: true, result: { token: key } })
      throw new Error("private webhook URL " + endpoint)
    }, { preconnect: fetch.preconnect })
    const { ctx, gateway, fs, run, output } = yield* testCli(transport)
    const directory = yield* fs.makeTempDirectoryScoped()
    const path = join(directory, "webhook.env")
    const env = { TNG_CODE: Redacted.value(code), TNG_WEBHOOK_URL: endpoint, TNG_BOT_TOKEN: fixtureTokens.plain }
    for (const args of [["webhook", "--url", endpoint], ["intake", "--token", env.TNG_BOT_TOKEN], ["intake", "--code", env.TNG_CODE]]) {
      yield* Effect.flip(run(args, env))
    }
    expect((yield* Effect.flip(gateway.intake(base, code, secret("wrong")))).kind).toBe("Token")
    expect((yield* Effect.flip(gateway.webhook(base, secret("wrong"), secret(endpoint)))).kind).toBe("Code")
    for (const url of ["http://example.invalid", "https://user@example.invalid", "https://127.0.0.1", endpoint + "#x"]) {
      expect((yield* Effect.flip(gateway.webhook(base, code, secret(url)))).kind).toBe("Webhook")
    }
    expect(calls).toBe(0)
    expect((yield* Effect.flip(gateway.intake(base, code, secret(env.TNG_BOT_TOKEN)))).kind).toBe("InvalidReply")
    const save = webhookToFile(base, code, secret(endpoint), path).pipe(Effect.provideContext(ctx))
    for (const kind of ["Transport", "InvalidReply", "InvalidReply", "Transport"] as const) {
      const error = yield* Effect.flip(save)
      expect(error.kind).toBe(kind)
      expect(yield* fs.exists(path)).toBeFalse()
      const transcript = JSON.stringify([error, error.explanation, output])
      for (const value of [env.TNG_CODE, endpoint, key, env.TNG_BOT_TOKEN]) expect(transcript.includes(value)).toBeFalse()
    }
    expect(calls).toBe(5)
  }))))
