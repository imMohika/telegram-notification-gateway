import { createHmac } from "node:crypto"
import { SqliteClient } from "@effect/sql-sqlite-bun"
import { Clock, Context, Effect, FiberSet, Layer, Redacted, Schema, Semaphore } from "effect"
import { Reactivity } from "effect/reactivity"
import { pushBodyLimit, pushKeyPattern, verifyPush } from "../inbound/push-signature.ts"
import { GatewayError, failures, type Result, type Secret } from "../services/contracts.ts"
import { invalid, protect } from "../services/registry/schema.ts"
import { mediaType, strictJson } from "../telegram/json.ts"

const positive = Schema.Int.check(Schema.isGreaterThan(0))
const action = Schema.NonEmptyString.check(Schema.makeFilter((s) => s.isWellFormed() && Buffer.byteLength(s) <= 64))
const decimal = Schema.String.check(Schema.makeFilter((s) => Number.isSafeInteger(Number(s))))
const Expected = Schema.Struct({
  userId: decimal.check(Schema.isPattern(/^[1-9]\d*$/)),
  chatId: decimal.check(Schema.isPattern(/^-?[1-9]\d*$/)),
  messageId: positive,
  action,
  failFirst: Schema.optionalKey(Schema.Boolean),
})
export type ExpectedClick = typeof Expected.Type
export interface PilotReceipt {
  readonly id: string
  readonly at: number
  readonly retried: boolean
}

export class PilotReceiver extends Context.Service<PilotReceiver, {
  readonly port: number
  configure: (key: Secret) => Result<void>
  arm: (expected: ExpectedClick) => Result<void>
  received: () => Result<PilotReceipt | null>
}>()("gateway/pilot/Receiver") {}

const decodeExpected = Schema.decodeUnknownEffect(Expected, { onExcessProperty: "error" })
const decodeClick = Schema.decodeUnknownEffect(Schema.Struct({
  synthetic: Schema.optionalKey(Schema.Boolean),
  update_id: positive,
  callback_query: Schema.Struct({
    id: Schema.String,
    data: action,
    from: Schema.Struct({ id: positive, is_bot: Schema.Literal(false) }),
    message: Schema.Struct({ message_id: positive, date: Schema.Literal(0), chat: Schema.Struct({ id: Schema.Int }) }),
  }),
}))
const unavailable = () => new GatewayError({ kind: "Unavailable" })
const reply = (status: number) => new Response(null, { status, headers: { "cache-control": "no-store" } })

const fingerprint = (key: Secret, purpose: string, value: string | Uint8Array) =>
  createHmac("sha256", Redacted.value(key)).update("pilot:" + purpose + "\0").update(value).digest("hex")

function slot(key: Secret, { userId, chatId, messageId, action }: ExpectedClick) {
  return fingerprint(key, "slot", JSON.stringify([userId, chatId, messageId, action]))
}

const makeReceiver = Effect.fnUntraced(function* (databasePath: string, synthetic: boolean) {
  const sql = yield* SqliteClient.make({ filename: databasePath, busyTimeout: "1 second" })
  // Each run has a private database. Store only keyed fingerprints, never raw
  // event IDs, personal information, button data, signed bodies or signing keys.
  yield* sql`CREATE TABLE IF NOT EXISTS pilot_receipts (
    eventKey TEXT PRIMARY KEY, bodyKey TEXT NOT NULL, slot TEXT UNIQUE NOT NULL,
    accepted INTEGER NOT NULL CHECK (accepted IN (0,1))
  ) STRICT`

  const exclusive = Semaphore.withPermit(yield* Semaphore.make(1))
  let key: Secret | undefined
  let armed: { slot: string; failFirst: boolean } | undefined
  let receipt: PilotReceipt | null = null

  const configure = Effect.fn("PilotReceiver.configure")(function* (next: Secret) {
    key = undefined
    armed = undefined
    receipt = null
    if (!pushKeyPattern.test(Redacted.value(next))) return yield* invalid()
    key = next
  }, exclusive)

  const arm = Effect.fn("PilotReceiver.arm")(function* (expected: ExpectedClick) {
    armed = undefined
    receipt = null
    if (!key) return yield* new GatewayError({ kind: "Conflict" })
    const input = yield* decodeExpected(expected).pipe(Effect.mapError(invalid))
    armed = { slot: slot(key, input), failFirst: input.failFirst === true }
  }, exclusive)

  // A duplicate of a committed event always gets a 204. A second event for
  // the same single-use action must not satisfy a later test, even on restart.
  const record = Effect.fnUntraced(function* (eventKey: string, bodyKey: string, target: string) {
    const [prior] = yield* sql<{ eventKey: string; bodyKey: string; accepted: number }>`SELECT eventKey, bodyKey,
      accepted FROM pilot_receipts WHERE eventKey = ${eventKey} OR slot = ${target}`
    if (prior) {
      if (prior.eventKey !== eventKey || prior.bodyKey !== bodyKey) return "conflict"
      if (prior.accepted) return "duplicate"
    }
    if (armed?.slot !== target) return "denied"
    if (prior) {
      yield* sql`UPDATE pilot_receipts SET accepted = 1 WHERE eventKey = ${eventKey}`
      return "retry"
    }
    yield* sql`INSERT INTO pilot_receipts (eventKey, bodyKey, slot, accepted)
      VALUES (${eventKey}, ${bodyKey}, ${target}, ${armed.failFirst ? 0 : 1})`
    return armed.failFirst ? "unavailable" : "accepted"
  }, sql.withTransaction, protect)

  const accept = Effect.fn("PilotReceiver.receive")(function* (headers: Headers, bytes: Uint8Array) {
    const at = yield* Clock.currentTimeMillis
    if (!key) return 401
    const id = verifyPush(Redacted.value(key), headers, bytes, at)
    if (!id) return 401
    const text = yield* Effect.try({ try: () => new TextDecoder("utf-8", { fatal: true }).decode(bytes), catch: invalid })
    const update = yield* strictJson(text).pipe(Effect.flatMap(decodeClick), Effect.mapError(invalid))
    if (synthetic !== (update.synthetic === true) || synthetic !== id.startsWith("sim_") ||
      synthetic !== (headers.get("x-gateway-synthetic") === "1")) return 403
    const click = update.callback_query
    if (id !== click.id) return 403
    const target = slot(key, {
      userId: String(click.from.id), chatId: String(click.message.chat.id),
      messageId: click.message.message_id, action: click.data,
    })
    const outcome = yield* record(fingerprint(key, "id", id), fingerprint(key, "body", bytes), target)
    if (outcome === "conflict") return 409
    if (outcome === "denied") return 403
    if (outcome === "unavailable") return 503
    if (outcome !== "duplicate") receipt = { id, at, retried: outcome === "retry" }
    return 204
  }, exclusive)

  const run = yield* FiberSet.makeRuntimePromise()
  const server = yield* Effect.acquireRelease(
    Effect.try({
      try: () => Bun.serve({
        hostname: "127.0.0.1", port: 0, development: false, idleTimeout: 10,
        maxRequestBodySize: pushBodyLimit,
        async fetch(request) {
          if (request.method !== "POST" || new URL(request.url).pathname !== "/clicks" ||
            request.url.includes("?") || request.url.includes("#")) return reply(404)
          if (mediaType(request) !== "application/json" || request.headers.has("content-encoding")) return reply(415)
          const bytes = new Uint8Array(await request.arrayBuffer())
          if (bytes.byteLength > pushBodyLimit) return reply(413)
          const status = await run(accept(request.headers, bytes).pipe(
            Effect.catch((error) => Effect.succeed(failures[error.kind])),
          ))
          return reply(status)
        },
        error: () => reply(503),
      }),
      catch: unavailable,
    }),
    (instance) => Effect.promise(() => instance.stop(true)),
  )
  if (!server.port) return yield* unavailable()
  return PilotReceiver.of({
    port: server.port, configure, arm,
    received: () => Effect.sync(() => receipt),
  })
}, Effect.mapError(unavailable))

export const pilotReceiverLive = (databasePath: string, mode: "live" | "synthetic" = "live") =>
  Layer.effect(PilotReceiver, makeReceiver(databasePath, mode === "synthetic")).pipe(Layer.provide(Reactivity.layer))
