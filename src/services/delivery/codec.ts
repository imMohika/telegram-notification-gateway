import { createHash } from "node:crypto"
import { Effect, Redacted, Schema } from "effect"
import { GatewayError, type Access, type Activity, type Auth, type Method, type Payload, type Vault } from "../contracts.ts"
import { mediaType } from "../../telegram/index.ts"

export interface Submission {
  request: Request
  auth: Auth
  access: Access
  method: Method
  payload: Payload
  entry: Activity
  channel: string | null
}

export type DeliveryId = {
  id: string
  lookup: string
  digest: string
  botId: string
  credentialId: string | null
}

export const unavailable = () => new GatewayError({ kind: "Unavailable" })
const bad = () => new GatewayError({ kind: "BadRequest" })
const validKey = Schema.is(Schema.String.check(Schema.isPattern(/^[A-Za-z0-9._~:-]{1,128}$/)))

const Album = Schema.fromJsonString(Schema.Array(Schema.Record(Schema.String, Schema.Unknown)))

// SDKs regenerate multipart boundaries and attach:// identifiers on retries.
// Replace only validated media slots with their file metadata and byte digest.
// A caption containing an attach:// literal remains ordinary user content.
const bodyHash = Effect.fnUntraced(function* (payload: Payload) {
  if (typeof payload.body === "string") return createHash("sha256").update(payload.body).digest("hex")
  if (!(payload.body instanceof FormData)) return yield* bad()
  const files = new Map<string, readonly [string, string, number, string]>()
  const fields = new Map<string, unknown>()
  const parts: Iterable<[string, string | File]> = payload.body.entries()
  for (const [name, part] of parts) {
    if (typeof part === "string") {
      fields.set(name, part)
      continue
    }
    const fileHash = yield* Effect.tryPromise({
      try: async (signal) => {
        const bytes = createHash("sha256")
        for await (const chunk of part.stream()) {
          signal.throwIfAborted()
          bytes.update(chunk)
        }
        return bytes.digest("hex")
      },
      catch: unavailable,
    })
    files.set(name, [part.name, part.type, part.size, fileHash])
  }
  const resolve = (ref: unknown) => {
    if (typeof ref !== "string" || !ref.startsWith("attach://")) return ref
    const id = ref.slice("attach://".length)
    const file = files.get(id)
    files.delete(id)
    return file
  }
  for (const slot of ["photo", "document", "thumbnail"]) {
    if (fields.has(slot)) fields.set(slot, resolve(fields.get(slot)))
  }
  if (fields.has("media")) {
    const album = yield* Schema.decodeUnknownEffect(Album)(fields.get("media")).pipe(Effect.mapError(bad))
    fields.set("media", album.map((item) => ({
      ...item, media: resolve(item.media), thumbnail: resolve(item.thumbnail),
    })))
  }
  if (fields.has("rich_message")) {
    // Only validated InputMedia slots may reference multipart files.
    const message = yield* Effect.try({
      try: () => JSON.parse(String(fields.get("rich_message")), (key, value: unknown) =>
        key === "media" || key === "thumbnail" ? resolve(value) : value),
      catch: bad,
    })
    fields.set("rich_message", message)
  }
  // SDKs may also send a file directly under the destination parameter.
  for (const [name, file] of files) fields.set(name, file)
  const ordered = [...fields].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
  return createHash("sha256").update(JSON.stringify(ordered)).digest("hex")
})

const aad = (purpose: "queued" | "response", row: DeliveryId) =>
  JSON.stringify(["delivery:v1", purpose, row.id, row.lookup, row.digest, row.botId, row.credentialId])

export const prepare = Effect.fnUntraced(function* (vault: Vault["Service"], input: Submission) {
  const { request, method, access, auth, payload, entry } = input
  const { botId, credentialId } = access
  const key = request.headers.get("idempotency-key")
  const prefer = request.headers.get("prefer")?.toLowerCase() ?? null
  const deliverAt = request.headers.get("x-deliver-at")
  if (deliverAt !== null && (!prefer || !/^[1-9][0-9]{0,11}$/.test(deliverAt))) return yield* bad()
  if (key === null && prefer === null) return null
  if (!validKey(key) || method === "getMe" || method === "answerCallbackQuery" || method === "getUpdates") return yield* bad()
  const async = prefer !== null
  const cancel = prefer === "cancel"
  const statusOnly = prefer === "status-only" || cancel
  if (async && ((prefer !== "respond-async" && !statusOnly) || method !== "sendMessage" ||
    request.method !== "POST" || mediaType(request) !== "application/json" ||
    !credentialId || auth.key || typeof payload.body !== "string")) return yield* bad()

  // The lookup is purpose separated and scoped to the caller's exact secret(s).
  // There is no reversible credential, raw key or unkeyed content hash in SQLite.
  const mac = (fields: readonly unknown[]) =>
    vault.fingerprint("delivery", Redacted.make(JSON.stringify(fields)))
  const fingerprint = vault.fingerprint("token", auth.token)
  const relay = auth.key === null ? null : vault.fingerprint("relay", auth.key)
  const lookup = mac(["key", botId, credentialId, fingerprint, relay, key])
  // Preserve existing idempotency records for immediate sends. Changing the
  // requested instant with an existing key must never reschedule the message.
  const digest = mac(["body", async, method, yield* bodyHash(payload), ...(deliverAt ? [deliverAt] : [])])
  const scheduledAt = deliverAt ? Number(deliverAt) * 1_000 : null
  const identity = { id: entry.requestId, lookup, digest, botId, credentialId, statusOnly, cancel, scheduledAt }
  if (!async || statusOnly) return { ...identity, ciphertext: null }
  const ciphertext = yield* vault.encrypt(aad("queued", identity), Redacted.make(JSON.stringify({
    fingerprint, body: payload.body, channel: input.channel, clientIp: auth.clientIp,
  })))
  return { ...identity, ciphertext }
})

const Job = Schema.fromJsonString(Schema.Struct({
  fingerprint: Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/)),
  body: Schema.String,
  channel: Schema.optionalKey(Schema.NullOr(Schema.String)),
  clientIp: Schema.optionalKey(Schema.String),
}))

export const decodeJob = Effect.fnUntraced(function* (
  vault: Vault["Service"], row: DeliveryId, ciphertext: string,
) {
  const secret = yield* vault.decrypt(aad("queued", row), ciphertext)
  return yield* Schema.decodeUnknownEffect(Job)(Redacted.value(secret)).pipe(Effect.mapError(unavailable))
})

const Cached = Schema.fromJsonString(Schema.Struct({
  body: Schema.String,
  status: Schema.Int.check(Schema.isBetween({ minimum: 200, maximum: 599 })),
  retryAfter: Schema.NullOr(Schema.String),
  inactive: Schema.optionalKey(Schema.Boolean),
}))

export const encodeResult = Effect.fnUntraced(function* (vault: Vault["Service"], row: DeliveryId, response: Response) {
  const bytes = yield* Effect.tryPromise({ try: () => response.clone().arrayBuffer(), catch: unavailable })
  return yield* vault.encrypt(aad("response", row), Redacted.make(JSON.stringify({
    body: Buffer.from(bytes).toString("base64"),
    status: response.status,
    retryAfter: response.headers.get("retry-after"),
    inactive: response.headers.get("x-gateway-callbacks") === "inactive",
  })))
})

export const decodeResult = Effect.fnUntraced(function* (
  vault: Vault["Service"], row: DeliveryId, ciphertext: string,
) {
  const secret = yield* vault.decrypt(aad("response", row), ciphertext)
  const { body, status, retryAfter, inactive } = yield* Schema.decodeUnknownEffect(Cached)(Redacted.value(secret)).pipe(
    Effect.mapError(unavailable),
  )
  return new Response(Buffer.from(body, "base64"), {
    status, headers: {
      ...(retryAfter && { "retry-after": retryAfter }),
      ...(inactive && { "X-Gateway-Callbacks": "inactive" }),
    },
  })
})

const Flood = Schema.Struct({
  ok: Schema.Literal(false),
  error_code: Schema.Literal(429),
  parameters: Schema.optionalKey(Schema.Struct({
    retry_after: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 86_400 }))),
  })),
})

// Only Telegram's explicit rejection is safe to retry. Honor both the HTTP
// header and the JSON delay, using the longer wait when they disagree.
export const floodDelay = Effect.fnUntraced(function* (response: Response, attempt: number) {
  if (response.status !== 429) return null
  const flood = yield* Effect.tryPromise({ try: () => response.clone().json(), catch: unavailable }).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(Flood)),
    Effect.orElseSucceed(() => null),
  )
  if (!flood) return null
  const delay = Math.max(Number(response.headers.get("retry-after")), flood.parameters?.retry_after ?? 0)
  return Number.isSafeInteger(delay) && delay >= 0 ? (delay || 2 ** attempt) : null
})
