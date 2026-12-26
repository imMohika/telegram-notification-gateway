import { BunDns } from "@effect/platform-bun"
import { Clock, Context, Effect, Layer, Redacted, Schema } from "effect"
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http"
import { Dns, IpNetwork, NetAddress } from "effect/net"
import { GatewayError, type Result, type Secret } from "../services/contracts.ts"
import { decodeEndpoint } from "./push-endpoint.ts"
import { pushBodyLimit, pushHeaders, pushIdPattern, pushKeyPattern, signPush } from "./push-signature.ts"

export interface PushJob {
  id: string
  url: Secret
  key: Secret
  body: Secret
  attempts: number
  expiresAt: number
  reauthorize: () => Result<void>
}

export interface PushResponse {
  status: number
  retryAfter?: number
}

export class Push extends Context.Service<Push, {
  validate: (url: Secret) => Result<void>
  send: (job: PushJob) => Result<PushResponse>
}>()("gateway/inbound/Push") {}

const badRequest = () => new GatewayError({ kind: "BadRequest" })
const upstream = () => new GatewayError({ kind: "Upstream" })
const forbidden = () => new GatewayError({ kind: "Forbidden" })
const deadline = Effect.timeoutOrElse({
  duration: "10 seconds",
  orElse: () => Effect.fail(new GatewayError({ kind: "Timeout" })),
})

const validId = Schema.is(Schema.String.check(Schema.isPattern(pushIdPattern)))
const validKey = Schema.is(Schema.String.check(Schema.isPattern(pushKeyPattern)))
const validAttempt = Schema.is(Schema.Int.check(Schema.isGreaterThan(0)))

// Permit only global unicast. Reject local, mapped, transition, documentation,
// benchmarking, protocol-assignment and cloud platform addresses.
const ipv6Unicast = IpNetwork.fromStringUnsafe("2000::/3")
const blocked = [
  "0.0.0.0/8", "10.0.0.0/8", "100.64.0.0/10", "127.0.0.0/8", "168.63.129.16/32",
  "169.254.0.0/16", "172.16.0.0/12", "192.0.0.0/24", "192.0.2.0/24", "192.88.99.0/24",
  "192.168.0.0/16", "198.18.0.0/15", "198.51.100.0/24", "203.0.113.0/24", "224.0.0.0/3",
  "2001::/23", "2001:db8::/32", "2002::/16", "3fff::/20",
].map(IpNetwork.fromStringUnsafe)

const publicAddress = (address: NetAddress.IpAddress) =>
  (NetAddress.isIpv4Address(address) || IpNetwork.contains(ipv6Unicast, address)) &&
  !blocked.some(IpNetwork.contains(address))

export const PushFromNetwork = Layer.effect(Push, Effect.gen(function* () {
  const dns = yield* Dns.Dns
  const client = HttpClient.withScope(yield* HttpClient.HttpClient)

  const resolve = Effect.fnUntraced(function* (secret: Secret) {
    const url = yield* decodeEndpoint(Redacted.value(secret))
    // The trailing dot prevents resolver search domains from changing the host.
    const addresses = yield* dns.lookup(url.hostname + ".").pipe(Effect.mapError(upstream))
    if (!addresses.every(publicAddress)) return yield* forbidden()
    return { url, addresses }
  })

  const validate = Effect.fn("Push.validate")((secret: Secret) => resolve(secret).pipe(Effect.asVoid, deadline))

  const send = Effect.fn("Push.send")(function* (job: PushJob) {
    const key = Redacted.value(job.key)
    if (!validId(job.id) || !validKey(key) || !validAttempt(job.attempts)) return yield* badRequest()
    const body = Redacted.value(job.body)
    if (Buffer.byteLength(body) > pushBodyLimit) return yield* new GatewayError({ kind: "TooLarge" })
    const { url, addresses } = yield* resolve(job.url)
    // Dial one checked IP. Bun uses serverName for both SNI and certificate
    // verification. No ambient proxy or redirect may choose another address.
    const address = addresses[(job.attempts - 1) % addresses.length]!
    const target = "https://" + NetAddress.formatUrlHost(address) + url.pathname + url.search
    const options: BunFetchRequestInit = {
      proxy: false, redirect: "manual", credentials: "omit", keepalive: false,
      decompress: false, verbose: false, tls: { serverName: url.hostname, rejectUnauthorized: true },
    }

    yield* job.reauthorize()
    const now = yield* Clock.currentTimeMillis
    if (now >= job.expiresAt) return yield* forbidden()
    const timestamp = String(Math.floor(now / 1_000))
    const bytes = Buffer.from(body)
    const request = HttpClientRequest.post(target, {
      headers: {
        host: url.hostname,
        [pushHeaders.id]: job.id,
        [pushHeaders.timestamp]: timestamp,
        [pushHeaders.signature]: signPush(key, job.id, timestamp, bytes),
      },
    }).pipe(HttpClientRequest.bodyUint8Array(bytes, "application/json"))

    // Read only the status and a bounded retry delay. Closing the scope
    // immediately aborts the response stream without buffering its body.
    return yield* client.execute(request).pipe(
      Effect.mapError(upstream),
      Effect.map(({ status, headers }): PushResponse => {
        const retry = headers["retry-after"]
        return retry && /^\d{1,9}$/.test(retry) ? { status, retryAfter: Number(retry) } : { status }
      }),
      Effect.provideService(FetchHttpClient.RequestInit, options),
      Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
      Effect.scoped,
    )
  }, deadline)

  return Push.of({ validate, send })
}))

export const PushLive = PushFromNetwork.pipe(Layer.provide([BunDns.layer, FetchHttpClient.layer]))
