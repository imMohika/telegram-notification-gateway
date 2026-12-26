import { timingSafeEqual } from "node:crypto"
import { Effect, Redacted } from "effect"
import { GatewayError, Settings, type Activity } from "./contracts.ts"

// This process has a single listener. Only fixed result classes and bounds
// are exported. No user-controlled string can become a metric or label.
const outcomes = { accepted: 0, rejected: 0, denied: 0, unknown: 0, failed: 0, queued: 0, replayed: 0 }
const buckets = [0.01, 0.05, 0.25, 1, 5, 15, 60, 120].map((le) => ({ le, count: 0 }))
let count = 0
let seconds = 0

export function recordMetric({ outcome, durationMs }: Activity) {
  outcomes[outcome]++
  count++
  seconds += durationMs / 1000
  for (const bucket of buckets) if (durationMs <= bucket.le * 1000) bucket.count++
}

export const metricsResponse = Effect.fnUntraced(function* (request: Request) {
  const { metricsToken } = yield* Settings
  if (!metricsToken) return yield* new GatewayError({ kind: "NotFound" })
  const expected = Buffer.from("Bearer " + Redacted.value(metricsToken))
  const supplied = Buffer.from(request.headers.get("authorization") ?? "")
  if (expected.length !== supplied.length || !timingSafeEqual(expected, supplied)) {
    return yield* new GatewayError({ kind: "Unauthorized" })
  }
  if (request.method !== "GET") return yield* new GatewayError({ kind: "MethodNotAllowed" })
  const body = [
    "# HELP tng_requests_total Gateway client requests since startup by outcome.",
    "# TYPE tng_requests_total counter",
    ...Object.entries(outcomes).map(([outcome, value]) => `tng_requests_total{outcome="${outcome}"} ${value}`),
    "# HELP tng_request_duration_seconds Gateway client request duration including uploads and polling.",
    "# TYPE tng_request_duration_seconds histogram",
    ...buckets.map(({ le, count }) => `tng_request_duration_seconds_bucket{le="${le}"} ${count}`),
    `tng_request_duration_seconds_bucket{le="+Inf"} ${count}`,
    `tng_request_duration_seconds_sum ${seconds}`,
    `tng_request_duration_seconds_count ${count}`,
    "",
  ].join("\n")
  return new Response(body, {
    headers: { "content-type": "text/plain; version=0.0.4; charset=utf-8", "cache-control": "no-store" },
  })
})
