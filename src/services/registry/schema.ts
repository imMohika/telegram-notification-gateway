import { Effect, Schema } from "effect"
import { BotPolicy, CredentialLabel, GatewayError, Method, Policy, failures, defaultMethods } from "../contracts.ts"
import type { SqlError } from "effect/sql/SqlError"

export const invalid = () => new GatewayError({ kind: "BadRequest" })
export const unauthorized = () => new GatewayError({ kind: "Unauthorized" })

// Keep SQL diagnostics and schema input out of public errors and service spans.
export const protect = <A>(effect: Effect.Effect<A, GatewayError | SqlError | Schema.SchemaError>) =>
  Effect.mapError(effect, (error) =>
    error._tag === "GatewayError" ? error : new GatewayError({ kind: "Unavailable" }),
  )

const Positive = Schema.Int.check(Schema.isGreaterThan(0))
export const PolicyJson = Schema.fromJsonString(Policy)
export const BotPolicyJson = Schema.fromJsonString(BotPolicy)
export const initialPolicy: typeof BotPolicy.Type = {
  methods: defaultMethods,
  destinations: "allowlist",
  chats: [],
  limit: 120,
}

export const Mode = Schema.Literals(["managed", "relay"])
export const RelayAuth = Schema.Literals(["token_only", "key_required"])
export const Kind = Schema.Literals(["virtual", "relay"])
export const Actor = Schema.String.check(Schema.isPattern(/^[1-9]\d{0,18}$/))
const Target = Schema.Struct({ id: Schema.NonEmptyString, revision: Positive })
const Targets = Schema.Array(Target).check(
  Schema.isBetweenLength(1, 50),
  Schema.makeFilter((targets) => new Set(targets.map((target) => target.id)).size === targets.length),
)
const Grant = {
  bots: Targets,
  policy: Policy.check(Schema.makeFilter((policy) => policy.templates === undefined &&
    !policy.deniedMethods?.some((method) => policy.methods.includes(method)))),
  expiresAt: Schema.NullOr(Positive),
}
const Enroll = Schema.Struct({
  op: Schema.Literal("enroll"),
  mode: Mode,
  replace: Schema.optionalKey(Target),
})
const Issue = Schema.Struct({
  op: Schema.Literal("issue"),
  label: CredentialLabel,
  kind: Kind,
  ...Grant,
})
const RotationRequest = {
  op: Schema.Literal("rotate"),
  target: Target,
  overlapMinutes: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 10_080 }))),
}
const Rotation = Schema.Struct({
  ...RotationRequest,
  bots: Targets,
})
export const Intent = Schema.Union([Enroll, Issue, Rotation])
export type Intent = typeof Intent.Type
export const AdminRequest = Schema.Struct({
  actor: Actor,
  command: Schema.Union([
    Enroll,
    Issue,
    Schema.Struct(RotationRequest),
    Schema.Struct({
      op: Schema.Literals(["approve", "deny", "retire", "suspend", "activate", "revoke", "disable", "enable"]),
      target: Target,
    }),
    Schema.Struct({ op: Schema.Literal("auth"), target: Target, auth: RelayAuth }),
    Schema.Struct({ op: Schema.Literal("botPolicy"), target: Target, policy: BotPolicy }),
    Schema.Struct({ op: Schema.Literal("credentialPolicy"), target: Target, ...Grant }),
  ]),
})

const Pagination = {
  offset: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  limit: Positive.check(Schema.isLessThanOrEqualTo(100)),
}

export const Page = Schema.Struct(Pagination)
export const History = Schema.Struct({
  outcome: Schema.optionalKey(Schema.Literals(["attention", "denied", "unknown", "failures", "accepted", "queued", "replayed", "failed", "rejected"])),
  ...Pagination,
  botId: Schema.optionalKey(Schema.NonEmptyString),
  credentialId: Schema.optionalKey(Schema.NonEmptyString),
})
export const Entry = Schema.Struct({
  requestId: Schema.String.check(Schema.isPattern(/^[a-zA-Z0-9_-]{1,128}$/)),
  at: Schema.Int,
  botId: Schema.NullOr(Schema.NonEmptyString),
  credentialId: Schema.NullOr(Schema.NonEmptyString),
  method: Schema.NullOr(Method),
  outcome: Schema.Literals(["accepted", "rejected", "denied", "unknown", "failed", "queued", "replayed"]),
  status: Schema.Int.check(Schema.isBetween({ minimum: 100, maximum: 599 })),
  durationMs: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)),
  category: Schema.NullOr(Schema.Literals(Object.keys(failures))),
})
