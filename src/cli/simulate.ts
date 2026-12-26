import { randomBytes } from "node:crypto"
import { Clock, Effect, Redacted } from "effect"
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http"
import { pushHeaders, pushKeyPattern, signPush } from "../inbound/push-signature.ts"
import { PilotReceiver, pilotReceiverLive } from "../pilot/receiver.ts"
import type { Secret } from "../services/contracts.ts"
import { fail } from "./client.ts"

// Simulation has a fixed loopback target and contains no live event fields.
// The marker is part of the signed body as well as the headers and ID.
const simulate = Effect.fnUntraced(function* (external: { port: number; key: Secret } | undefined) {
  const local = external ? undefined : yield* PilotReceiver
  const key = external?.key ?? Redacted.make("wh_" + randomBytes(32).toString("base64url"))
  const port = external?.port ?? local!.port
  if (!Number.isInteger(port) || port < 1 || port > 65535 || !pushKeyPattern.test(Redacted.value(key))) {
    return yield* fail("Workflow")
  }
  const id = "sim_" + crypto.randomUUID()
  const timestamp = String(Math.floor((yield* Clock.currentTimeMillis) / 1000))
  const action = "synthetic:ack"
  if (local) {
    yield* local.configure(key)
    yield* local.arm({ userId: "718", chatId: "-10012345", messageId: 12, action, failFirst: true })
  }
  const bytes = new TextEncoder().encode(JSON.stringify({
    synthetic: true, update_id: 1,
    callback_query: {
      id, data: action, chat_instance: "synthetic",
      from: { id: 718, first_name: "Synthetic", is_bot: false },
      message: { date: 0, message_id: 12, chat: { id: -10012345, type: "supergroup" } },
    },
  }))
  const request = HttpClientRequest.post("http://127.0.0.1:" + port + "/clicks").pipe(
    HttpClientRequest.setHeaders({
      [pushHeaders.id]: id, [pushHeaders.timestamp]: timestamp,
      [pushHeaders.signature]: signPush(Redacted.value(key), id, timestamp, bytes),
      "x-gateway-synthetic": "1",
    }),
    HttpClientRequest.bodyUint8Array(bytes, "application/json"),
  )
  const client = HttpClient.withScope(yield* HttpClient.HttpClient)
  const send = client.execute(request).pipe(
    Effect.map((response) => response.status),
    Effect.timeout("5 seconds"), Effect.scoped,
  )
  if (!local) {
    const status = yield* send
    if (status < 200 || status >= 300) return yield* fail("Rejected")
    return
  }
  if ((yield* send) !== 503 || (yield* send) !== 204 || (yield* send) !== 204 ||
    !(yield* local.received())?.retried) return yield* fail("InvalidReply")
}, Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual", credentials: "omit" }))

export const simulateWebhook = (external?: { port: number; key: Secret }) => simulate(external).pipe(
  Effect.provide(pilotReceiverLive(":memory:", "synthetic")),
  Effect.provide(FetchHttpClient.layer),
  Effect.mapError(() => fail("Workflow")),
)
