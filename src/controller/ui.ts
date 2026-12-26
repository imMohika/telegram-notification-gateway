import { Context, DateTime, Effect, Schema } from "effect"
import { ChatIds, CredentialLabel, Rate } from "../services/contracts.ts"
import { describeRules, intersectRules, methodState } from "../services/policy.ts"
import type {
  BotRecord, ControllerTool, CredentialRecord, GatewayError, Policy, Registry, Secret, Settings, Target,
} from "../services/contracts.ts"

export class Operator extends Context.Service<Operator, string>()("controller/Operator") {}

type Dependencies = Registry | Settings | Operator
export type Step = Effect.Effect<Page, GatewayError, Dependencies>
export type Render = Effect.fn.Return<Page, GatewayError, Dependencies>

export interface Button {
  text: string
  next: Step
  openWidget?: boolean
}

// Only navigation and draft actions belong here. Telegram also delivers
// background requests as widget queries, without proof of a human tap.
export interface Widget {
  title: string
  detail?: string
  metrics?: readonly [string, string | number][]
  chart?: { values: readonly number[]; first: string; last: string }
  rows: readonly (readonly Button[])[]
}

export type Picker =
  | { kind: "user"; cancel: Step; add: (userId: string) => Step }
  | { kind: "chat"; cancel: Step; add: (chatId: string, title?: string) => Step }
  | { kind: "users"; cancel: Step; add: (users: string[], names: ReadonlyMap<string, string>) => Step }
  | { kind: "bot"; cancel: Step; review: (id: string) => Step }

export interface Page {
  text: string
  rows: readonly (readonly Button[])[]
  widget?: Widget
  widgetButton?: string
  sensitive?: boolean
  code?: Secret
  miniApp?: { text: string; url: string }
  tool?: ControllerTool
  command?: string
  example?: string
  picker?: Picker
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

export const pickChat = (cancel: Step, add: (chatId: string, title?: string) => Step): Step => Effect.succeed({
  text: "Choose a group or channel to add to this draft. The sending bot still needs permission to post there.",
  rows: [],
  picker: { kind: "chat", cancel, add },
})

export const createBot = (cancel: Step, review: (id: string) => Step): Step => Effect.succeed({
  text: "Tap Create bot below. Choose a name and username in Telegram. You have 5 minutes. If you cancel after creation, the bot stays in Telegram.",
  rows: [],
  picker: { kind: "bot", cancel, review },
})

export const validLabel = Schema.is(CredentialLabel)
export const validRate = Schema.is(Rate)
export const validDays = Schema.is(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 3650 })))
export const validNumber = Schema.is(Schema.String.check(Schema.isPattern(/^[1-9]\d*$/)))
export const validChats = Schema.is(ChatIds)

export function describe(policy: Policy) {
  const chats = policy.destinations === "inherit" ? "Inherit bot destinations"
    : policy.destinations === "any" ? "Any chat"
    : policy.chats.length === 0 ? "No destinations"
    : policy.chats.join(", ")
  return [
    ...(policy.deniedMethods === undefined ? ["Methods · " + (policy.methods.join(", ") || "None")] : [
      "Methods · Inherit from each bot",
      ...(policy.methods.length ? ["Allow within bot policy · " + policy.methods.join(", ")] : []),
      ...(policy.deniedMethods.length ? ["Deny · " + policy.deniedMethods.join(", ")] : []),
    ]),
    `Destinations · ${chats}`,
    policy.limit === "inherit" ? "Limit · Inherit from each bot" : `Limit · ${policy.limit} units/min`,
    ...describeRules(policy),
  ].join("\n")
}

export function effectivePolicy(bot: BotRecord, credential: Policy): Policy {
  const allowed = bot.policy
  const anyBot = allowed.destinations === "any"
  const narrowed = credential.destinations === "allowlist"
  return {
    methods: allowed.methods.filter((method) => methodState(credential, method) !== "deny"),
    destinations: anyBot && !narrowed ? "any" : "allowlist",
    chats: !narrowed ? allowed.chats : credential.chats.filter((id) => anyBot || allowed.chats.includes(id)),
    limit: credential.limit === "inherit" ? allowed.limit : Math.min(allowed.limit, credential.limit),
    ...intersectRules(allowed, credential),
  }
}

export function status(credential: CredentialRecord, now: number) {
  if (credential.status === "active" && credential.expiresAt !== null && credential.expiresAt <= now) {
    return "expired"
  }
  return credential.status
}
