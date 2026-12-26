import { randomUUID } from "node:crypto"
import { readFileSync } from "node:fs"
import { Clock, Effect, Schema } from "effect"
import { describe, effectivePolicy, status, target, timestamp } from "../controller/ui.ts"
import { GatewayError, methods, Policy, Registry, type AdminCommand, type ControllerTool, type ToolSession } from "../services/contracts.ts"
import { describeRules } from "../services/policy.ts"
import { invalid } from "../services/registry/schema.ts"

export const permissionsPage = readFileSync(new URL("./permissions.html", import.meta.url), "utf8")
export type PermissionTarget = Extract<ControllerTool, { purpose: "permissions" }>["target"]

const fields = Policy.fields
const editable = {
  methods: fields.methods, destinations: fields.destinations, chats: fields.chats, limit: fields.limit,
}
const decode = Schema.decodeUnknownEffect(Schema.Union([
  Schema.Struct({ action: Schema.Literal("load") }),
  Schema.Struct({ action: Schema.Literal("review"), ...editable }),
  Schema.Struct({ action: Schema.Literal("save"), reviewId: Schema.String.check(Schema.isUUID(4)) }),
]), { onExcessProperty: "error" })
const stale = () => new GatewayError({ kind: "Conflict" })
const result = (value: object) => Response.json({ ok: true, result: value })
type Change = Extract<AdminCommand, { op: "botPolicy" | "credentialPolicy" }>
// The controller discards this session on navigation, expiry and role changes.
// Each session retains only its most recent review, once, until confirmation.
// The registry checks the target and every binding again in the write transaction.
const reviews = new WeakMap<ToolSession, { reviewId: string; command: Change }>()

const destinations = (policy: Policy) => policy.destinations === "allowlist"
  ? policy.chats.join(", ") || "No destinations"
  : policy.destinations === "inherit" ? "Inherit from each bot" : "Any chat"

function changes(before: Policy, after: Policy) {
  const added = after.methods.filter((method) => !before.methods.includes(method))
  const removed = before.methods.filter((method) => !after.methods.includes(method))
  const lines: string[] = []
  if (added.length) lines.push("Allow · " + added.join(", "))
  if (removed.length) lines.push("Block · " + removed.join(", "))
  if (destinations(before) !== destinations(after)) {
    lines.push("Destinations · " + destinations(before) + " → " + destinations(after))
  }
  if (before.limit !== after.limit) lines.push(`Units per minute · ${before.limit} → ${after.limit}`)
  return lines
}

function access(name: string, policy: Policy, extra?: string) {
  return {
    name,
    details: [
      describe(policy), extra,
      policy.destinations === "allowlist" && !policy.chats.length && "No sends are possible without a destination.",
      policy.templateNames?.length === 0 && "No usable templates. All sends are blocked.",
    ].filter(Boolean).join("\n"),
  }
}

export const permissions = Effect.fnUntraced(function* (
  actor: string, ref: PermissionTarget, body: unknown, launchId: string,
) {
  const registry = yield* Registry
  const member = yield* registry.member(actor)
  if (member?.role !== "owner") return yield* new GatewayError({ kind: "Forbidden" })
  const input = yield* decode(body).pipe(Effect.mapError(invalid))
  const now = yield* Clock.currentTimeMillis
  const session = registry.toolSessions.get(actor)
  if (!session || session.id !== launchId || session.expires <= now || session.revision !== member.revision ||
    session.role !== "owner" || session.tool.purpose !== "permissions" || session.tool.target !== ref) return yield* stale()

  if (input.action === "save") {
    const review = reviews.get(session)
    if (!review || input.reviewId !== review.reviewId) return yield* stale()
    reviews.delete(session)
    yield* registry.admin(actor, review.command).pipe(Effect.mapError((e) => e.kind === "BadRequest" ? stale() : e))
    return result({ saved: true })
  }

  const { bots, credentials } = yield* registry.snapshot()
  const bot = ref.kind === "bot" ? bots.find((item) => item.id === ref.id) : undefined
  const credential = ref.kind === "credential" ? credentials.find((item) => item.id === ref.id) : undefined
  const current = bot ?? credential
  if (!current || current.revision !== ref.revision || bot?.status === "pending" || bot?.status === "retired" ||
    credential?.status === "revoked") return yield* stale()
  const previous = current.policy
  if (input.action === "load") {
    const { methods: granted, destinations, chats, limit } = previous
    return result({
      name: bot ? "@" + bot.username : credential!.label, kind: ref.kind, availableMethods: methods,
      policy: { methods: granted, destinations, chats, limit }, restrictions: describeRules(previous),
    })
  }
  if ((bot && input.destinations === "inherit") ||
    (input.destinations !== "allowlist" && input.chats.length)) return yield* invalid()
  const policy = {
    ...previous, methods: input.methods, destinations: input.destinations, chats: input.chats, limit: input.limit,
  }
  const diff = changes(previous, policy)
  if (!diff.length) return yield* invalid()
  const warnings: string[] = []
  const effective: ReturnType<typeof access>[] = []
  let command: Change
  if (credential) {
    const bindings = bots.filter((item) => credential.botIds.includes(item.id))
    if (bindings.length !== credential.botIds.length || !bindings.length || status(credential, now) === "expired" ||
      bindings.some((item) => item.status !== "active" ||
        (item.mode === "relay" && item.relayAuth !== "key_required"))) return yield* stale()
    command = {
      op: "credentialPolicy", target: target(credential), policy,
      expiresAt: credential.expiresAt, bots: bindings.map(target),
    }
    for (const item of bindings) {
      effective.push(access("@" + item.username, effectivePolicy(item, policy),
        `Bot limit · ${item.policy.limit} units/min\nCredential limit · ${policy.limit} units/min`))
    }
    warnings.push("Expiry unchanged · " + timestamp(credential.expiresAt))
    if (policy.destinations !== "allowlist") warnings.push("Destination access follows each bot, including future changes.")
  } else {
    command = { op: "botPolicy", target: target(ref), policy }
    const count = credentials.filter((entry) => entry.botIds.includes(ref.id) && entry.status !== "revoked").length
    warnings.push(`This bot policy can affect ${count} bound credential(s).`)
    effective.push(access("@" + bot!.username, policy))
    if (policy.destinations === "any") warnings.push("Any chat the bot can reach will be allowed.")
  }
  if (current.status === "disabled") warnings.push("This change will take effect when the record is enabled again.")
  if (policy.methods.some((m) => m.startsWith("edit"))) warnings.push("Edits require a recent owned message and a numeric chat ID.")
  if (policy.methods.includes("getUpdates") || policy.methods.includes("answerCallbackQuery")) {
    warnings.push("Callbacks also require intake, delivery and authorized clickers.")
  }
  const reviewId = randomUUID()
  reviews.set(session, { command, reviewId })
  return result({ reviewId, changes: diff, warnings, effective })
})
