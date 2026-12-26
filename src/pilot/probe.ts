import { randomBytes } from "node:crypto"
import { Effect, Schedule } from "effect"
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http"
import { fail } from "./pairing.ts"
import type { TunnelSession } from "./tunnels.ts"

const options: BunFetchRequestInit = {
  proxy: false, redirect: "manual", credentials: "omit", keepalive: false, verbose: false,
}

// Only these negative probes go over the public network. No real path, body,
// Telegram secret header or signed delivery is ever used for readiness.
export const probe = Effect.fn("pilot.probe")(function* (
  session: TunnelSession, attached: boolean,
) {
  const client = HttpClient.withScope(yield* HttpClient.HttpClient)
  const check = (url: string, expected: number) => Effect.gen(function* () {
    const response = yield* client.execute(HttpClientRequest.post(url).pipe(HttpClientRequest.bodyJsonUnsafe({})))
    if (response.status !== expected) return yield* fail("Tunnel")
  }).pipe(
    Effect.scoped,
    Effect.timeout("6 seconds"),
    Effect.retry({ times: 13, schedule: Schedule.spaced("3 seconds") }),
    Effect.mapError(() => fail("Tunnel")),
  )
  const path = "/telegram/" + randomBytes(32).toString("base64url")
  yield* Effect.all([
    check(session.gatewayOrigin + path, attached ? 401 : 503),
    check(session.receiverOrigin + "/clicks", attached ? 401 : 503),
    check(session.gatewayOrigin + "/health", 404),
    check(session.receiverOrigin + path, 404),
  ], { concurrency: "unbounded" })
}, Effect.provideService(FetchHttpClient.RequestInit, options),
  Effect.provideService(HttpClient.TracerDisabledWhen, () => true), Effect.timeoutOrElse({
    duration: "75 seconds", orElse: () => Effect.fail(fail("Tunnel")),
  }))
