import { Context, Schema, type Effect, type Redacted } from "effect"
import type { CallbackAnswer, InlineMarkup, PollRequest } from "../telegram/schema.ts"
import { PolicyRules, type Inspection } from "./rules.ts"

export const defaultMethods = [
  "getMe", "sendMessage", "sendPhoto", "sendDocument", "sendMediaGroup", "sendRichMessage",
] as const
export const methods = [
  ...defaultMethods, "editMessageText", "editMessageReplyMarkup", "getUpdates", "answerCallbackQuery",
] as const
export const Method = Schema.Literals(methods)
export type Method = typeof Method.Type
export type Secret = Redacted.Redacted<string>
export type ExchangeProof = Secret | { exchangeId: string; actor: string }

export const failures = {
  BadRequest: 400, Unauthorized: 401, Forbidden: 403, NotFound: 404,
  MethodNotAllowed: 405, Conflict: 409, TooLarge: 413, UnsupportedMedia: 415, RateLimited: 429,
  Upstream: 502, Unavailable: 503, Timeout: 504,
} as const

export class GatewayError extends Schema.TaggedError<GatewayError>()("GatewayError", {
  kind: Schema.Literals(Object.keys(failures) as Array<keyof typeof failures>),
  retryAfter: Schema.optional(Schema.Number),
}) {}

export type Result<A> = Effect.Effect<A, GatewayError>

export class Settings extends Context.Service<Settings, {
  controllerToken: Secret
  admins: ReadonlySet<string>
  operators?: ReadonlySet<string>
  viewers?: ReadonlySet<string>
  publicOrigin: string
  host: string
  port: number
  databasePath: string
  trustedProxies?: readonly string[]
  metricsToken?: Secret
  backup?: {
    directory: string
    key: Secret
    intervalHours: number
    retention: number
  }
  encryptionKey: Secret
  hmacKey: Secret
}>()("gateway/Settings") {}

export class Vault extends Context.Service<Vault, {
  controllerId: string
  fingerprint: (purpose: "token" | "relay" | "code" | "delivery" | "ownership" | "intake-url" | "intake-secret" | "intake-code" | "callback", value: Secret) => string
  generate: (...args: ["code" | "relay"] | ["virtual", telegramId: string]) => Secret
  encrypt: (id: string, value: Secret) => Result<string>
  decrypt: (id: string, ciphertext: string) => Result<Secret>
}>()("gateway/Vault") {}

export interface Payload {
  markup?: InlineMarkup
  poll?: PollRequest
  answer?: CallbackAnswer
  threadId?: number
  messageId?: number
  inspection?: Inspection
  chatId: string | null
  units: number
  body: NonNullable<RequestInit["body"]> | null
}

export interface SentMessage {
  chat: { id: number }
  message_id: number
  message_thread_id?: number
}

export type TelegramResponse = Response & { readonly telegramOk?: boolean; readonly sentMessage?: SentMessage }

export class Telegram extends Context.Service<Telegram, {
  verify: (token: Secret) => Result<{ id: string; username: string }>
  send: (token: Secret, method: Method, payload: Payload) => Result<TelegramResponse>
}>()("gateway/Telegram") {}

export interface Auth {
  clientIp?: string
  token: Secret
  key: Secret | null
}

export interface QueuedIdentity {
  clientIp?: string
  botId: string
  credentialId: string
  fingerprint: string
}

export interface Access {
  botId: string
  credentialId: string | null
  token: Secret
  tokenRevision: number
  botLimit: number
  credentialLimit: number | null
  botPolicy: Policy
  credentialPolicy: Policy | null
}

export const CredentialLabel = Schema.String.check(
  Schema.isBetweenLength(1, 48),
  Schema.isTrimmed(),
  Schema.isPattern(/^[\p{L}\p{N} ._-]+$/u),
  Schema.makeFilter((value) => !/(?:rk_|ex_)[A-Za-z0-9_-]{43}/.test(value)),
)
export const ChatIds = Schema.Array(Schema.String.check(
  Schema.isPattern(/^-?[1-9]\d*$/),
  Schema.makeFilter((value) => Number.isSafeInteger(Number(value))),
)).check(Schema.isUnique(), Schema.isMaxLength(100))
export const Rate = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 100_000 }))
export const Policy = Schema.Struct({
  ...PolicyRules,
  methods: Schema.Array(Method).check(Schema.isUnique()),
  // Absence preserves legacy allowlists. With a deny list, unlisted methods follow the bot.
  deniedMethods: Schema.optionalKey(Schema.Array(Method).check(Schema.isUnique())),
  destinations: Schema.Literals(["any", "allowlist", "inherit"]),
  chats: ChatIds,
  limit: Schema.Union([Rate, Schema.Literal("inherit")]),
})
export type Policy = typeof Policy.Type
export const BotPolicy = Schema.Struct({ ...Policy.fields, limit: Rate }).check(
  Schema.makeFilter((policy) => policy.deniedMethods === undefined && policy.destinations !== "inherit"),
)
export type Mode = "relay" | "managed"
export type RelayAuth = "token_only" | "key_required"
export type CredentialKind = "relay" | "virtual"

export interface BotRecord {
  id: string
  telegramId: string
  username: string
  mode: Mode
  status: "pending" | "active" | "disabled" | "retired"
  relayAuth: RelayAuth
  policy: typeof BotPolicy.Type
  revision: number
  replaces: string | null
}

export interface CredentialRecord {
  id: string
  label: string
  kind: CredentialKind
  status: "active" | "disabled" | "revoked"
  botIds: readonly string[]
  policy: Policy
  revision: number
  expiresAt: number | null
  lastUsed: number | null
  previousUntil?: number | null
  currentUsed?: number | null
  previousUsed?: number | null
}

// All times use Unix milliseconds. IDs are opaque except for Telegram identities.
export interface Activity {
  requestId: string
  at: number
  botId: string | null
  credentialId: string | null
  method: Method | null
  outcome: "accepted" | "rejected" | "denied" | "unknown" | "failed" | "queued" | "replayed"
  status: number
  durationMs: number
  category: string | null
}

export interface Audit {
  actor: string
  action: string
  target: string
  at: number
}

export interface Snapshot {
  bots: readonly BotRecord[]
  credentials: readonly CredentialRecord[]
  today: number
  failed: number
  denied: number
  unknown: number
  failures: number
}

export interface Target { id: string; revision: number }
export type AdminCommand =
  | { op: "enroll"; mode: Mode; replace?: Target }
  | { op: "approve" | "deny" | "retire" | "suspend" | "activate"; target: Target }
  | { op: "auth"; target: Target; auth: RelayAuth }
  | { op: "botPolicy"; target: Target; policy: Policy }
  | { op: "issue"; kind: CredentialKind; label: string; bots: readonly Target[]; policy: Policy; expiresAt: number | null }
  | { op: "rotate"; target: Target; overlapMinutes?: number }
  | { op: "revoke" | "disable" | "enable"; target: Target }
  | { op: "credentialPolicy"; target: Target; policy: Policy; expiresAt: number | null; bots: readonly Target[] }

export interface HistoryQuery {
  outcome?: "attention" | "failures" | Activity["outcome"]
  offset: number
  limit: number
  botId?: string
  credentialId?: string
}

export type ControllerTool =
  | { purpose: "permissions"; target: Target & { kind: "bot" | "credential" } }
  | { purpose: "activity"; scope: Omit<HistoryQuery, "limit" | "offset"> }
  | { purpose: "simulator"; scope: { botId: string; credentialId?: string } }

export interface ToolSession {
  id: string
  expires: number
  role: import("./roles.ts").Role
  revision: number
  tool: ControllerTool
}

export class Registry extends Context.Service<Registry, {
  toolSessions: Map<string, ToolSession>
  lockdown: (actor: string, scope: "gateway" | "bot" | "credential", id: string,
    change?: { active: boolean; revision: number }) => Result<{ active: boolean; revision: number }>
  member: (actor: string) => Result<import("./members.ts").Member | undefined>
  authenticate: (auth: Auth, method: Method) => Result<Access>
  authorize: (auth: Auth, method: Method, chatId: string | null) => Result<Access>
  authorizeQueued: (identity: QueuedIdentity, chatId: string | null) => Result<Access>
  exchangeId: (code: Secret) => Result<string>
  enroll: (code: ExchangeProof, token: Secret) => Result<string>
  claim: (code: ExchangeProof) => Result<Secret>
  admin: (actor: string, command: AdminCommand) => Result<Secret | null>
  snapshot: () => Result<Snapshot>
  history: (query: HistoryQuery) => Result<readonly Activity[]>
  audits: (offset: number, limit: number) => Result<readonly Audit[]>
  record: (entry: Activity) => Result<void>
  prune: () => Result<void>
  ready: () => Result<void>
}>()("gateway/Registry") {}
