import { Context, DateTime, Effect, Schema } from "effect"
import type {
  BotRecord, CredentialRecord, GatewayError, Policy, Registry, Secret, Settings, Target,
} from "../services/contracts.ts"

export class Operator extends Context.Service<Operator, string>()("controller/Operator") {}

type Dependencies = Registry | Settings | Operator
export type Step = Effect.Effect<Page, GatewayError, Dependencies>
export type Render = Effect.fn.Return<Page, GatewayError, Dependencies>

export interface Button {
  text: string
  next: Step
}

export interface Page {
  text: string
  rows: readonly (readonly Button[])[]
  code?: Secret
  input?: (value: string) => Step
}

export const button = (text: string, next: Step): Button => ({ text, next })
export const back = (next: Step) => button("‹ Back", next)
export const target = ({ id, revision }: Target): Target => ({ id, revision })
export const timestamp = (time: number | null) => time === null ? "Never"
  : DateTime.formatIso(DateTime.makeUnsafe(time)).slice(0, 16).replace("T", " ") + " UTC"

export function pagination(index: number, more: boolean, page: (index: number) => Step): Button[][] {
  const row: Button[] = []
  if (index > 0) row.push(button("‹ Previous", page(index - 1)))
  if (more) row.push(button("Next ›", page(index + 1)))
  return row.length === 0 ? [] : [row]
}

export const pageSize = 6

export function confirm(text: string, action: Step, cancel: Step): Step {
  return Effect.succeed({
    text,
    rows: [[button("Confirm", action), button("Cancel", cancel)]],
  })
}

export const prompt = (
  text: string,
  cancel: Step,
  input: (value: string) => Step,
): Step => Effect.succeed({ text, rows: [[button("Cancel", cancel)]], input })

export const validLabel = Schema.is(Schema.String.check(
  Schema.isMaxLength(48), Schema.isPattern(/^[\p{L}\p{N}._ -]+$/u),
  Schema.makeFilter((value) => !/(?:rk_|ex_)[A-Za-z0-9_-]{43}/.test(value)),
))

export const validRate = Schema.is(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 100_000 })))
export const validDays = Schema.is(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 3650 })))
export const validNumber = Schema.is(Schema.String.check(Schema.isPattern(/^[1-9]\d*$/)))
export const validChats = Schema.is(Schema.Array(
  Schema.String.check(
    Schema.isPattern(/^-?[1-9]\d*$/),
    Schema.makeFilter((value) => Number.isSafeInteger(Number(value))),
  ),
).check(Schema.isUnique(), Schema.isMaxLength(100)))

export function describe(policy: Policy) {
  const chats = policy.destinations === "inherit" ? "Inherit bot destinations"
    : policy.destinations === "any" ? "Any chat"
    : policy.chats.length === 0 ? "No destinations"
    : policy.chats.join(", ")
  return [
    `Methods · ${policy.methods.join(", ") || "None"}`,
    `Destinations · ${chats}`,
    `Limit · ${policy.limit} requests/min`,
  ].join("\n")
}

export function effectivePolicy(bot: BotRecord, credential: Policy): Policy {
  const allowed = bot.policy
  const anyBot = allowed.destinations === "any"
  const narrowed = credential.destinations === "allowlist"
  return {
    methods: allowed.methods.filter((method) => credential.methods.includes(method)),
    destinations: anyBot && !narrowed ? "any" : "allowlist",
    chats: !narrowed ? allowed.chats : credential.chats.filter((id) => anyBot || allowed.chats.includes(id)),
    limit: Math.min(allowed.limit, credential.limit),
  }
}

export function status(credential: CredentialRecord, now: number) {
  if (credential.status === "active" && credential.expiresAt !== null && credential.expiresAt <= now) {
    return "expired"
  }
  return credential.status
}
