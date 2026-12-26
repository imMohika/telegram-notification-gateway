import { failures, type GatewayError } from "../services/contracts.ts"

const descriptions: Record<keyof typeof failures, string> = {
  BadRequest: "Bad Request: invalid or ambiguous parameters",
  Unauthorized: "Unauthorized",
  Forbidden: "Forbidden: operation not permitted",
  NotFound: "Not Found",
  MethodNotAllowed: "Method Not Allowed",
  Conflict: "Conflict: idempotency key cannot be reused for this request",
  TooLarge: "Request Entity Too Large",
  UnsupportedMedia: "Unsupported Media Type",
  RateLimited: "Too Many Requests",
  Upstream: "Bad Gateway: no valid Telegram response",
  Unavailable: "Service Unavailable",
  Timeout: "Gateway Timeout: delivery unknown",
}

export function localFailure(error: GatewayError) {
  const status = failures[error.kind]
  const retry = error.retryAfter
  return Response.json({
    ok: false,
    error_code: status,
    description: descriptions[error.kind] + (retry ? ": retry after " + retry : ""),
    ...(retry ? { parameters: { retry_after: retry } } : {}),
  }, {
    status,
    headers: retry ? { "Retry-After": String(retry) } : {},
  })
}

// Allowlist response metadata. Upstream cookies and transport headers stay private.
export function protectResponse(response: Response, requestId: string) {
  const headers = new Headers({
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "X-Request-Id": requestId,
  })
  const retry = response.headers.get("retry-after")
  if (retry && /^\d+$/.test(retry)) headers.set("Retry-After", retry)
  return new Response(response.body, { status: response.status, headers })
}
