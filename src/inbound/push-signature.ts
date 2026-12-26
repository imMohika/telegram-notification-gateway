import { createHmac, timingSafeEqual } from "node:crypto"

// Consumers can copy this file as-is. It has no gateway or Effect dependencies.
export const pushHeaders = {
  id: "x-gateway-event-id",
  timestamp: "x-gateway-timestamp",
  signature: "x-gateway-signature",
} as const
export const pushBodyLimit = 64 * 1024
export const pushIdPattern = /^[A-Za-z0-9_-]{1,128}$/
export const pushKeyPattern = /^wh_[A-Za-z0-9_-]{43}$/

export function signPush(key: string, id: string, timestamp: string, body: Uint8Array): string {
  return "v1=" + createHmac("sha256", key).update(timestamp + "." + id + ".").update(body).digest("hex")
}

/**
 * Authenticate the gateway and return the event ID. Call this on the original
 * body bytes, before parsing JSON. Deduplicate the returned ID in durable storage.
 */
export function verifyPush(
  key: string, headers: Pick<Headers, "get">, body: Uint8Array, nowMs = Date.now(),
): string | undefined {
  const id = headers.get(pushHeaders.id)
  const timestamp = headers.get(pushHeaders.timestamp)
  const signature = headers.get(pushHeaders.signature)
  if (
    !pushKeyPattern.test(key) || !id || !pushIdPattern.test(id) ||
    !timestamp || !/^(?:0|[1-9]\d{0,11})$/.test(timestamp) ||
    !signature || !/^v1=[a-f0-9]{64}$/.test(signature) ||
    body.byteLength > pushBodyLimit || !Number.isSafeInteger(nowMs) ||
    Math.abs(Math.floor(nowMs / 1_000) - Number(timestamp)) > 300
  ) return undefined
  const expected = signPush(key, id, timestamp, body)
  return timingSafeEqual(Buffer.from(expected), Buffer.from(signature)) ? id : undefined
}
