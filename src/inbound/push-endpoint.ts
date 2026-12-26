import { Effect, Schema } from "effect"
import { Host } from "effect/net"
import { GatewayError } from "../services/contracts.ts"

// Check syntax before URL normalization can discard controls or empty userinfo.
// Registration and dispatch additionally verify every resolved address.
const endpoint = Schema.String.check(
  Schema.isMaxLength(2048),
  Schema.isPattern(/^https:\/\/[a-z0-9.-]+(?::443)?(?:[/?][^\s\\#\x00-\x1f\x7f]*)?$/i),
).pipe(Schema.decodeTo(Schema.URLFromString)).check(
  Schema.makeFilter(({ hostname }) =>
    Host.isDomainName(hostname) && hostname.includes(".") && !hostname.endsWith(".") &&
    !/\.(?:local|localhost|localdomain|internal|lan|home|arpa|onion)$/.test(hostname)),
)

const parse = Schema.decodeUnknownEffect(endpoint)
export const decodeEndpoint = (input: string) =>
  parse(input).pipe(Effect.mapError(() => new GatewayError({ kind: "BadRequest" })))
