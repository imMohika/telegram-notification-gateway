import { Effect, Schema } from "effect"
import { GatewayError, Method, failures, methods } from "../contracts.ts"
import type { Policy } from "../contracts.ts"
import type { SqlError } from "effect/sql/SqlError"

export const invalid = () => new GatewayError({ kind: "BadRequest" })
export const unauthorized = () => new GatewayError({ kind: "Unauthorized" })

// Keep SQL diagnostics and schema input out of public errors and service spans.
export const protect = <A>(effect: Effect.Effect<A, GatewayError | SqlError | Schema.SchemaError>) =>
  Effect.mapError(effect, (error) =>
    error._tag === "GatewayError" ? error : new GatewayError({ kind: "Unavailable" }),
  )

const Positive = Schema.Int.check(Schema.isGreaterThan(0))
const Label = Schema.String.check(
  Schema.isBetweenLength(1, 48),
  Schema.isTrimmed(),
  Schema.isPattern(/^[\p{L}\p{N} ._-]+$/u),
  Schema.makeFilter((label) => !/(?:rk_|ex_)[A-Za-z0-9_-]{43}/.test(label)),
)
const ChatId = Schema.String.check(
  Schema.isPattern(/^-?[1-9]\d*$/),
  Schema.makeFilter((value) => Number.isSafeInteger(Number(value))),
)
const PolicySchema = Schema.Struct({
  methods: Schema.Array(Method).check(Schema.isUnique()),
  destinations: Schema.Literals(["any", "allowlist", "inherit"]),
  chats: Schema.Array(ChatId).check(Schema.isUnique(), Schema.isMaxLength(100)),
  limit: Positive.check(Schema.isLessThanOrEqualTo(100_000)),
})
export const PolicyJson = Schema.fromJsonString(PolicySchema)
export const initialPolicy: Policy = {
  methods: methods.filter((method) => method !== "editMessageText"),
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
const Grant = { bots: Targets, policy: PolicySchema, expiresAt: Schema.NullOr(Positive) }
const Enroll = Schema.Struct({
  op: Schema.Literal("enroll"),
  mode: Mode,
  replace: Schema.optionalKey(Target),
})
const Issue = Schema.Struct({
  op: Schema.Literal("issue"),
  label: Label,
  kind: Kind,
  ...Grant,
})
const Rotation = Schema.Struct({
  op: Schema.Literal("rotate"),
  target: Target,
  bots: Targets,
})
export const Intent = Schema.Union([Enroll, Issue, Rotation])
export type Intent = typeof Intent.Type
export const AdminRequest = Schema.Struct({
  actor: Actor,
  command: Schema.Union([
    Enroll,
    Issue,
    Schema.Struct({
      op: Schema.Literals(["approve", "deny", "retire", "suspend", "activate", "rotate", "revoke", "disable", "enable"]),
      target: Target,
    }),
    Schema.Struct({ op: Schema.Literal("auth"), target: Target, auth: RelayAuth }),
    Schema.Struct({ op: Schema.Literal("botPolicy"), target: Target, policy: PolicySchema }),
    Schema.Struct({ op: Schema.Literal("credentialPolicy"), target: Target, ...Grant }),
  ]),
})

const Pagination = {
  offset: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  limit: Positive.check(Schema.isLessThanOrEqualTo(100)),
}

export const Page = Schema.Struct(Pagination)
export const History = Schema.Struct({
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
  outcome: Schema.Literals(["accepted", "rejected", "denied", "unknown", "failed"]),
  status: Schema.Int.check(Schema.isBetween({ minimum: 100, maximum: 599 })),
  durationMs: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)),
  category: Schema.NullOr(Schema.Literals(Object.keys(failures))),
})
