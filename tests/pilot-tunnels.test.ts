import { expect, test } from "bun:test"
import { existsSync, readFileSync } from "node:fs"
import { connect } from "node:net"
import { BunFileSystem, BunServices } from "@effect/platform-bun"
import { Effect, Fiber, Layer } from "effect"
import { FetchHttpClient } from "effect/http"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { TestClock } from "effect/testing"
import { pushBodyLimit, pushHeaders, signPush } from "../src/inbound/push-signature.ts"
import { Tunnels, TunnelsFromProcess } from "../src/pilot/tunnels.ts"

// Run tiny Bun doubles through the actual scoped process implementation. No
// cloudflared installation, external network or Telegram credentials required.
function fixture(mode: "ready" | "earlyExit" | "duplicate" | "unregistered" = "ready") {
  const children: ChildProcessSpawner.ChildProcessHandle[] = []
  const ports: number[] = []
  const configs: string[] = []
  const processes = Layer.effect(ChildProcessSpawner.ChildProcessSpawner, Effect.gen(function* () {
    const real = yield* ChildProcessSpawner.ChildProcessSpawner
    return ChildProcessSpawner.make(Effect.fnUntraced(function* (command) {
      if (command._tag !== "StandardCommand") throw new Error("Unexpected process pipeline")
      const args = command.args.map(String)
      const argument = (name: string) => args[args.indexOf(name) + 1]!
      expect(args.slice(0, 2)).toEqual(["tunnel", "--no-autoupdate"])
      expect(argument("--metrics")).toBe("127.0.0.1:0")
      expect(argument("--url")).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/)
      expect(command.options.extendEnv).toBe(false)
      expect(command.options.shell).toBe(false)
      expect(command.options.windowsHide).toBe(true)
      expect(command.options.env?.USERPROFILE).toBe(command.options.cwd)
      expect(readFileSync(argument("--config"), "utf8").trim()).toBe("{}")
      configs.push(argument("--config"))
      ports.push(Number(new URL(argument("--url")).port))
      const suffix = mode === "duplicate" ? 1 : ports.length
      const script = mode === "earlyExit" && ports.length === 2
        ? 'console.error("sensitive child failure"); process.exit(1)'
        : [
          'console.error("https://attacker.trycloudflare.com.evil.invalid")',
          'console.error("https://attacker.trycloudflare.com/other")',
          'console.error("|  https://fixture-' + suffix + '.trycloudflare.com  |")',
          mode === "unregistered" ? "" : 'console.error("INF Registered tunnel connection")',
          'setInterval(() => {}, 1000)',
        ].join(";")
      const child = yield* real.spawn(ChildProcess.make(process.execPath, ["-e", script], command.options))
      children.push(child)
      return child
    }))
  })).pipe(Layer.provide(BunServices.layer))
  const layer = TunnelsFromProcess.pipe(Layer.provide([processes, BunFileSystem.layer, FetchHttpClient.layer]))
  return { children, ports, configs, layer }
}

const secret = "x-telegram-bot-api-secret-token"
const telegramPath = "/telegram/" + "p".repeat(43)
const telegramHeaders = { [secret]: "s".repeat(43) }
const body = ' { "test" : "☃" }\n'
const signed = {
  [pushHeaders.id]: "event-id",
  [pushHeaders.timestamp]: "123456",
  [pushHeaders.signature]: signPush("wh_" + "x".repeat(43), "event-id", "123456", Buffer.from(body)),
}
const untrusted = {
  "authorization": "Bearer sensitive", "cookie": "session=sensitive", "x-forwarded-for": "1.2.3.4",
  "cf-connecting-ip": "1.2.3.4", "x-untrusted": "sensitive",
}
const post = (port: number, path: string, headers: Record<string, string>, content = body) =>
  fetch("http://127.0.0.1:" + port + path, {
    method: "POST", headers: { "content-type": "application/json", ...headers }, body: content,
    signal: AbortSignal.timeout(2_000), redirect: "manual", proxy: false, keepalive: false,
  })

// Send unnormalized targets. A Fetch client would remove dot segments first.
function raw(port: number, target: string) {
  return new Promise<number>((resolve, reject) => {
    const socket = connect(port, "127.0.0.1", () => {
      socket.write("POST " + target + " HTTP/1.1\r\nHost: origin.invalid\r\nContent-Type: application/json\r\n" +
        "Content-Length: 2\r\nConnection: close\r\n\r\n{}")
    })
    socket.setTimeout(2_000, () => socket.destroy(new Error("No ingress response")))
    socket.on("error", reject)
    socket.once("data", (chunk) => {
      resolve(Number(chunk.toString().split(" ")[1]))
      socket.destroy()
    })
  })
}

test("route-specific ingress preserves signed bytes, filters both directions and closes both tunnels", async () => {
  const { children, ports, configs, layer } = fixture()
  const seen: { path: string, headers: Headers, body: string }[] = []
  const answer = { method: "answerCallbackQuery", callback_query_id: "1234" }
  let reply = () => Response.json(answer, { headers: { "set-cookie": "hidden=1", "x-internal": "hidden" } })
  const capture = async (request: Request) => {
    seen.push({ path: new URL(request.url).pathname, headers: request.headers, body: await request.text() })
  }
  const gateway = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    await capture(request)
    return reply()
  } })
  const receiver = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    await capture(request)
    return new Response("hidden", { status: 202, headers: { "x-internal": "hidden" } })
  } })
  try {
    await Effect.runPromise(Effect.gen(function* () {
      const session = yield* (yield* Tunnels).open({ executable: "fake-cloudflared" })
      expect(session.gatewayOrigin).toBe("https://fixture-1.trycloudflare.com")
      expect(session.receiverOrigin).toBe("https://fixture-2.trycloudflare.com")
      expect(ports.length).toBe(2)
      const gatewayIngress = ports[0]!
      const receiverIngress = ports[1]!
      const targets = { gatewayPort: gateway.port!, receiverPort: receiver.port! }
      yield* Effect.promise(async () => {
        expect((await post(gatewayIngress, telegramPath, telegramHeaders)).status).toBe(503)
        expect((await post(receiverIngress, "/clicks", signed)).status).toBe(503)
      })
      for (const invalid of [0, 65536, 200.1, gatewayIngress, receiverIngress, targets.receiverPort]) {
        expect((yield* Effect.flip(session.attach({ ...targets, gatewayPort: invalid }))).reason).toBe("InvalidPorts")
      }
      yield* session.attach(targets)
      expect((yield* Effect.flip(session.attach(targets))).reason).toBe("AlreadyAttached")
      yield* Effect.promise(async () => {
        for (const path of ["/", "/health", "/exchange/intake", "/clicks", telegramPath + "?a", telegramPath + "/"]) {
          expect((await post(gatewayIngress, path, telegramHeaders)).status).toBe(404)
        }
        for (const path of ["/../clicks", "/api/%2e%2e/clicks", "//clicks", "/clicks?", "/clicks#ignored", telegramPath]) {
          expect(await raw(receiverIngress, path)).toBe(404)
        }
        expect((await fetch("http://127.0.0.1:" + receiverIngress + "/clicks", { proxy: false })).status).toBe(404)
        expect((await post(gatewayIngress, telegramPath, signed)).status).toBe(401)
        expect((await post(receiverIngress, "/clicks", telegramHeaders)).status).toBe(401)
        expect((await post(receiverIngress, "/clicks", { ...signed, "content-encoding": "gzip" })).status).toBe(415)
        expect((await post(receiverIngress, "/clicks", signed, "x".repeat(pushBodyLimit + 1))).status).toBe(413)
        const chunked = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new Uint8Array(pushBodyLimit))
            controller.enqueue(new Uint8Array(1))
            controller.close()
          },
        })
        const rejected = await fetch("http://127.0.0.1:" + receiverIngress + "/clicks", {
          method: "POST", headers: { "content-type": "application/json", ...signed },
          body: chunked, signal: AbortSignal.timeout(2_000), proxy: false,
        })
        expect(rejected.status).toBe(413)
        expect(seen.length).toBe(0)

        const headers = { ...untrusted, ...signed, ...telegramHeaders }
        const ack = await post(gatewayIngress, telegramPath, headers)
        expect(ack.status).toBe(200)
        expect(ack.headers.has("set-cookie")).toBe(false)
        expect(ack.headers.has("x-internal")).toBe(false)
        expect(await ack.json()).toEqual(answer)
        const result = await post(receiverIngress, "/clicks", headers)
        expect(result.status).toBe(202)
        expect(result.headers.has("x-internal")).toBe(false)
        expect(await result.text()).toBe("")
        expect(seen.map((entry) => entry.path)).toEqual([telegramPath, "/clicks"])
        for (const entry of seen) {
          expect(entry.body).toBe(body)
          for (const name of Object.keys(untrusted)) expect(entry.headers.has(name)).toBe(false)
        }
        expect(seen[0]!.headers.get(secret)).toBe(telegramHeaders[secret])
        expect(seen[1]!.headers.has(secret)).toBe(false)
        for (const [name, value] of Object.entries(signed)) {
          expect(seen[0]!.headers.has(name)).toBe(false)
          expect(seen[1]!.headers.get(name)).toBe(value)
        }
        reply = () => Response.redirect("http://127.0.0.1:" + receiver.port + "/other")
        expect((await post(gatewayIngress, telegramPath, telegramHeaders)).status).toBe(502)
        expect(seen.length).toBe(3)
        reply = () => Response.json({ method: "sendMessage", text: "hidden" })
        expect((await post(gatewayIngress, telegramPath, telegramHeaders)).status).toBe(502)
        reply = () => new Response(null)
        expect((await post(gatewayIngress, telegramPath, telegramHeaders)).status).toBe(200)
        reply = () => new Response("sensitive", { status: 403 })
        const denied = await post(gatewayIngress, telegramPath, telegramHeaders)
        expect(denied.status).toBe(403)
        expect(await denied.text()).toBe("")
      })
      yield* children[0]!.kill()
      expect((yield* Effect.flip(session.awaitFailure)).reason).toBe("Exited")
    }).pipe(Effect.scoped, Effect.provide(layer), Effect.timeout("8 seconds")))
    for (const child of children) expect(await Effect.runPromise(child.isRunning)).toBe(false)
    for (const config of configs) expect(existsSync(config)).toBe(false)
    for (const port of ports) await expect(post(port, "/clicks", signed)).rejects.toThrow()
  } finally {
    await gateway.stop(true)
    await receiver.stop(true)
  }
}, 12_000)

for (const mode of ["earlyExit", "duplicate"] as const) {
  test("partial tunnel startup cleans up immediately on " + mode, () => {
    const { children, configs, layer } = fixture(mode)
    return Effect.runPromise(Effect.gen(function* () {
      const error = yield* Effect.flip((yield* Tunnels).open({ executable: "fake-cloudflared" }))
      expect(error.reason).toBe(mode === "earlyExit" ? "Exited" : "Origins")
      expect(JSON.stringify(error)).not.toContain("sensitive")
      expect(children.length).toBe(2)
      for (const child of children) expect(yield* child.isRunning).toBe(false)
      for (const config of configs) expect(existsSync(config)).toBe(false)
    }).pipe(Effect.scoped, Effect.provide(layer), Effect.timeout("8 seconds")))
  }, 12_000)
}

test("a hostname alone is not ready and the startup deadline releases both children", () => {
  const { layer, children } = fixture("unregistered")
  return Effect.runPromise(Effect.gen(function* () {
    const clock = yield* TestClock.testClockWith(Effect.succeed)
    const opening = yield* (yield* Tunnels).open({ executable: "fake-cloudflared" }).pipe(Effect.flip, Effect.forkScoped)
    while (!clock.stateUnsafe().sleeps.length) yield* TestClock.withLive(Effect.sleep("1 millis"))
    yield* clock.adjust("45 seconds")
    expect((yield* Fiber.join(opening)).reason).toBe("Timeout")
    expect(children.length).toBe(2)
    for (const child of children) expect(yield* child.isRunning).toBe(false)
  }).pipe(Effect.scoped, Effect.provide(layer), Effect.provide(TestClock.layer()), Effect.timeout("8 seconds")))
}, 12_000)
