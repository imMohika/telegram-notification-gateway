import { Cause, Effect, Exit, Layer, Tracer } from "effect"

// Keep latency and correlations, never the successful value or failure cause.
// Effect spans can otherwise retain request bodies, SQL rows and bot credentials.
const attributes = new Set([
  "requestId", "updateId", "action", "method", "botId", "credentialId", "status",
  "outcome", "durationMs", "category", "telegram.method", "telegram.status",
])

function sanitizedSpan(span: Tracer.Span): Tracer.Span {
  return {
    _tag: "Span",
    name: span.name,
    kind: span.kind,
    parent: span.parent,
    annotations: span.annotations,
    sampled: span.sampled,
    get traceId() { return span.traceId },
    get spanId() { return span.spanId },
    get status() { return span.status },
    get attributes() { return span.attributes },
    get links() { return span.links },
    attribute(key, value) {
      if (attributes.has(key)) span.attribute(key, value)
    },
    // Library events and link attributes can include uncontrolled diagnostic text.
    event() {},
    addLinks(links) { span.addLinks(links.map(({ span }) => ({ span, attributes: {} }))) },
    end(endTime, exit) {
      const outcome = Exit.isSuccess(exit) ? Exit.void
        : Cause.hasInterruptsOnly(exit.cause) ? Exit.interrupt()
        : Exit.fail("operation failed")
      span.end(endTime, outcome)
    },
  }
}

export const SafeTracingLive = Layer.effect(Tracer.Tracer, Effect.map(Tracer.Tracer, (base) =>
  Tracer.make({
    context: base.context?.bind(base),
    span: (options) => sanitizedSpan(base.span({ ...options, links: [] })),
  })))
