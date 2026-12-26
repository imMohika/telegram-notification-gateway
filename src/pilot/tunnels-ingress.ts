import { createServer, type IncomingMessage, type ServerResponse } from "node:http"
import { BunStream } from "@effect/platform-bun"
import { Effect, FiberSet, Schema, type Scope, Stream } from "effect"
import { FetchHttpClient, HttpClient, type HttpClientError, HttpClientRequest } from "effect/http"
import { pushBodyLimit, pushHeaders, pushIdPattern } from "../inbound/push-signature.ts"
import { textLimit } from "../telegram/json.ts"

export type Destination = "gateway" | "receiver"

const telegramSecret = "x-telegram-bot-api-secret-token"
const decodeAnswer = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Struct({
  method: Schema.Literal("answerCallbackQuery"),
  callback_query_id: Schema.String.check(Schema.isPattern(/^[\x21-\x7e]{1,128}$/)),
})), { onExcessProperty: "error" })

// These are the only application headers that can cross each boundary. The
// gateway and receiver still authenticate them against their own secrets.
function headersFor(destination: Destination, request: IncomingMessage): Record<string, string> | undefined {
  const headers = request.headers
  if (destination === "gateway") {
    const secret = headers[telegramSecret]
    if (typeof secret !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(secret)) return
    return { [telegramSecret]: secret }
  }
  const id = headers[pushHeaders.id]
  const timestamp = headers[pushHeaders.timestamp]
  const signature = headers[pushHeaders.signature]
  if (
    typeof id !== "string" || !pushIdPattern.test(id) ||
    typeof timestamp !== "string" || !/^(?:0|[1-9]\d{0,11})$/.test(timestamp) ||
    typeof signature !== "string" || !/^v1=[a-f0-9]{64}$/.test(signature)
  ) return
  return { [pushHeaders.id]: id, [pushHeaders.timestamp]: timestamp, [pushHeaders.signature]: signature }
}

function bounded<E>(stream: Stream.Stream<Uint8Array, E>, limit: number, failure: number) {
  let size = 0
  return stream.pipe(
    Stream.tap((chunk) => (size += chunk.byteLength) > limit ? Effect.fail(failure) : Effect.void),
    Stream.mkArrayBuffer,
  )
}

const options: BunFetchRequestInit = {
  proxy: false, redirect: "manual", credentials: "omit", keepalive: false, decompress: false, verbose: false,
}

interface Reply {
  status: number
  answer?: string
}

const forward = Effect.fn("pilot.ingress.forward")(function* (
  client: HttpClient.HttpClient.With<HttpClientError.HttpClientError, Scope.Scope>,
  destination: Destination,
  target: () => number | undefined,
  request: IncomingMessage,
): Effect.fn.Return<Reply, number, Scope.Scope> {
  // Bun's Fetch Request.url normalizes dot segments. The node:http adapter
  // retains the original target, so aliases and traversal fail before parsing.
  const path = request.url
  if (request.method !== "POST" || !path || !(destination === "gateway"
    ? /^\/telegram\/[A-Za-z0-9_-]{43}$/.test(path)
    : path === "/clicks")) return yield* Effect.fail(404)
  const port = target()
  if (!port) return yield* Effect.fail(503)
  if (request.headers["content-encoding"] !== undefined ||
    request.headers["content-type"]?.split(";", 1)[0]?.trim().toLowerCase() !== "application/json") {
    return yield* Effect.fail(415)
  }
  const headers = headersFor(destination, request)
  if (!headers) return yield* Effect.fail(401)
  const limit = destination === "gateway" ? textLimit : pushBodyLimit
  if (Number(request.headers["content-length"]) > limit) return yield* Effect.fail(413)
  const body = yield* bounded(BunStream.fromReadable({
    evaluate: () => request, closeOnDone: false, onError: () => 400,
  }), limit, 413)
  if (!body.byteLength) return yield* Effect.fail(400)

  const outgoing = HttpClientRequest.post("http://127.0.0.1:" + port + path, { headers }).pipe(
    HttpClientRequest.bodyUint8Array(new Uint8Array(body), "application/json"),
  )
  const response = yield* client.execute(outgoing).pipe(
    Effect.provideService(FetchHttpClient.RequestInit, options),
    Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
    Effect.mapError(() => 502),
  )
  const { status } = response
  if (status < 200 || (status >= 300 && status < 400)) return yield* Effect.fail(502)
  if (destination !== "gateway" || status !== 200) return { status }
  // Telegram may execute a Bot API method returned inside the webhook reply.
  // Pass only the gateway's bounded acknowledgement. Never relay other bodies.
  const answer = yield* bounded(response.stream, 1024, 502).pipe(Effect.mapError(() => 502))
  if (!answer.byteLength) return { status }
  const parsed = decodeAnswer(new TextDecoder().decode(answer))
  if (parsed._tag === "None") return yield* Effect.fail(502)
  return { status, answer: JSON.stringify(parsed.value) }
})

function respond(response: ServerResponse, reply: Reply) {
  if (response.destroyed) return
  response.statusCode = reply.status
  response.setHeader("cache-control", "no-store")
  response.setHeader("connection", "close")
  if (reply.answer) response.setHeader("content-type", "application/json")
  response.end(reply.answer)
}

export const ingress = Effect.fn("pilot.ingress.listen")(function* (
  client: HttpClient.HttpClient,
  destination: Destination,
  target: () => number | undefined,
) {
  const run = yield* FiberSet.makeRuntime()
  const local = HttpClient.withScope(client)
  const server = createServer((request, response) => {
    run(forward(local, destination, target, request).pipe(
      Effect.scoped,
      Effect.timeoutOrElse({ duration: "8 seconds", orElse: () => Effect.fail(504) }),
      Effect.match({
        onSuccess: (reply) => respond(response, reply),
        onFailure: (status) => respond(response, { status }),
      }),
    ))
  })
  return yield* Effect.acquireRelease(
    Effect.callback<number, "Bind">((resume) => {
      server.once("error", () => resume(Effect.fail("Bind")))
      server.listen(0, "127.0.0.1", () => {
        const address = server.address()
        resume(address && typeof address !== "string" ? Effect.succeed(address.port) : Effect.fail("Bind"))
      })
    }),
    () => Effect.callback<void>((resume) => {
      server.close(() => resume(Effect.void))
      server.closeAllConnections()
    }),
  )
})
