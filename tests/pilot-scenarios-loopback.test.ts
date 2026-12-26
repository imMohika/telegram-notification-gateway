import { expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Effect, Layer, Logger } from "effect"
import { FetchHttpClient, HttpServer } from "effect/http"
import { Dns, NetAddress } from "effect/net"
import { TestClock } from "effect/testing"
import { ChannelsLive } from "../src/inbound/channels.ts"
import { PushFromNetwork, PushWorkerLive } from "../src/inbound/push.ts"
import { PairingLive } from "../src/pilot/pairing.ts"
import { provision } from "../src/pilot/provision.ts"
import { PilotReceiver, pilotReceiverLive } from "../src/pilot/receiver.ts"
import { runScenarios, ScenarioClientLive, type ScenarioEvent } from "../src/pilot/scenarios.ts"
import { HttpLive, ServicesLive } from "../src/runtime.ts"
import { Settings } from "../src/services/contracts.ts"
import { fixtureTokens, TelegramDouble } from "./http.fixture.ts"
import { actor, secret, syntheticSettings } from "./registry.fixture.ts"

const chatId = "-10012345"
const address = "93.184.216.34"
const receiverOrigin = "https://hooks.example.invalid"

// The DNS and fetch doubles are the external boundary. Real HTTP requests are
// allowed only between the test's ephemeral loopback listeners.
class PilotNetwork {
  readonly telegram = new TelegramDouble()
  readonly webhooks: number[] = []
  readonly clicks: Promise<"fallback" | "custom" | "failed">[] = []
  readonly steps: string[] = []
  gateway = ""
  receiverPort = 0
  private messageId = 200
  constructor(readonly rejectMedia: boolean) {}

  readonly fetch = Object.assign(async (input: unknown, init?: RequestInit) => {
    const url = new URL(String(input))
    if (url.hostname === "127.0.0.1" && url.origin === this.gateway) {
      return fetch(url, { ...init, redirect: "manual", proxy: false })
    }
    if (url.origin === "https://" + address && url.pathname === "/clicks" && init?.body instanceof Uint8Array) {
      const headers = new Headers(init.headers)
      headers.delete("host")
      const response = await fetch("http://127.0.0.1:" + this.receiverPort + "/clicks", {
        method: "POST", body: init.body, headers, redirect: "manual", proxy: false,
      })
      this.webhooks.push(response.status)
      return response
    }
    if (url.origin !== "https://api.telegram.org") throw new Error("Unrecognized pilot test destination")
    const response = await this.telegram.fetch(input, init)
    if (!response.ok) return response
    if (this.rejectMedia && url.pathname.endsWith("/sendDocument")) {
      return Response.json({ ok: false, error_code: 400, description: "Fixture failure" }, { status: 400 })
    }
    if (url.pathname.endsWith("/editMessageReplyMarkup") && init?.body instanceof Uint8Array) {
      const { message_id } = JSON.parse(new TextDecoder().decode(init.body)) as { message_id: number }
      const { result } = await response.json() as { result: object }
      return Response.json({ ok: true, result: { ...result, message_id } })
    }
    if (!/\/send(Message|Photo|Document|MediaGroup)$/.test(url.pathname)) return response
    // The shared double normally issues one fixed ID. Distinct IDs let the
    // real gateway bind multiple messages and the album without collisions.
    const decoded = await response.json() as { result: object | object[] }
    const number = (item: object) => ({ ...item, message_id: ++this.messageId })
    const result = Array.isArray(decoded.result) ? decoded.result.map(number) : number(decoded.result)
    return Response.json({ ok: true, result })
  }, { preconnect: fetch.preconnect })

  readonly progress = ({ phase, step }: ScenarioEvent) => Effect.sync(() => {
    if (phase !== "started") return
    this.steps.push(step)
    if (!step.endsWith("Click")) return
    const hook = this.telegram.hooks.get(step === "relayClick" ? "102" : "103")
    if (!hook || !this.telegram.lastHandle) throw new Error("No active pilot button")
    const path = new URL(hook.url).pathname
    const n = this.messageId
    // Answering a callback races the gateway's fallback response. Waiting
    // here for the intake request to finish would block the custom answer.
    this.clicks.push(fetch(this.gateway + path, {
      method: "POST", proxy: false, redirect: "manual", signal: AbortSignal.timeout(5000),
      headers: { "content-type": "application/json", "x-telegram-bot-api-secret-token": hook.secret_token },
      body: JSON.stringify({
        update_id: n,
        callback_query: {
          id: "query_" + n, chat_instance: "instance", data: this.telegram.lastHandle,
          from: { id: Number(actor), is_bot: false, first_name: "Tester" },
          message: { date: 1700000000, message_id: n, chat: { id: Number(chatId), type: "supergroup" } },
        },
      }),
    }).then(async (r) => {
      if (!r.ok) return "failed"
      const response = await r.text()
      if (response.length === 0) return "custom"
      const answer = JSON.parse(response) as { method?: string; callback_query_id?: string }
      return answer.method === "answerCallbackQuery" && answer.callback_query_id === "query_" + n
        ? "fallback" : "failed"
    }).catch(() => "failed" as const))
  })
}

async function run(rejectMedia: boolean) {
  const network = new PilotNetwork(rejectMedia)
  const connections: string[] = []
  const dns = Dns.make({ lookup: () => Effect.succeed([NetAddress.ipFromStringUnsafe(address)]) })
  const directory = await mkdtemp(join(tmpdir(), "pilot-loopback-"))
  const settings = syntheticSettings(join(directory, "gateway.sqlite"))
  const receiver = pilotReceiverLive(join(directory, "receiver.sqlite"))
  const testServices = Layer.mergeAll(
    Layer.succeed(Settings, settings), Layer.succeed(FetchHttpClient.Fetch, network.fetch),
    Layer.succeed(Dns.Dns, dns), Logger.layer([]), receiver,
  )
  const gateway = HttpLive.pipe(Layer.provideMerge(ServicesLive))
  const program = Effect.gen(function* () {
    network.gateway = yield* HttpServer.addressFormattedWith(Effect.succeed)
    network.receiverPort = (yield* PilotReceiver).port
    const pair = { userId: actor, chatId }
    const issued = yield* provision({
      controller: settings.controllerToken, managed: secret(fixtureTokens.managed), relay: secret(fixtureTokens.keyed),
    }, pair, receiverOrigin, (bot, status) => Effect.sync(() => { connections.push(bot + " " + status) }))
    expect(network.telegram.hooks.size).toBe(2)
    yield* runScenarios({
      ...pair, ...issued, port: Number(new URL(network.gateway).port), progress: network.progress,
    })
    expect(yield* Effect.promise(() => Promise.all(network.clicks))).toEqual(["custom", "fallback", "fallback", "custom"])
  }).pipe(
    // Provisioning must release both webhooks before its database closes.
    // Fresh layers keep the runtime's network dependencies out of these tests.
    Effect.scoped, Effect.provide([Layer.fresh(ChannelsLive), PairingLive, PushWorkerLive, ScenarioClientLive]),
    Effect.provide(Layer.fresh(PushFromNetwork)), Effect.provide(gateway), Effect.provide(testServices),
  )

  try {
    const result = await Effect.runPromise(Effect.gen(function* () {
      // Advance the paced sends and retry backoff while Bun serves real HTTP.
      yield* TestClock.setTime(Date.now())
      yield* TestClock.withLive(Effect.sleep(15)).pipe(
        Effect.andThen(TestClock.adjust(100)), Effect.forever, Effect.forkScoped,
      )
      return yield* program.pipe(Effect.catch((error) => Effect.succeed(error)))
    }).pipe(Effect.scoped, Effect.provide(TestClock.layer())))
    expect(network.telegram.mismatch || network.telegram.leakedHeader).toBe(false)
    expect(connections).toEqual(["managed installing", "relay installing", "relay disconnected", "managed disconnected"])
    expect(network.telegram.hooks.size).toBe(0)
    if (rejectMedia) {
      expect(result?._tag).toBe("ScenarioError")
      expect(network.steps.at(-1)).toBe("document")
      expect(network.clicks.length).toBe(0)
    } else {
      expect(result?._tag).toBeUndefined()
      expect(network.steps.at(-1)).toBe("relayClear")
      expect(network.webhooks).toEqual([204, 503, 204])
    }
  } finally {
    await rm(directory, { recursive: true, force: true, maxRetries: 3 })
  }
}

test("offline pilot provisions, routes four clicks, retries signed delivery and disconnects", () => run(false), 15_000)
test("offline pilot disconnects both webhooks after a scenario failure", () => run(true), 10_000)
