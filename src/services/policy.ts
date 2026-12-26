import { Effect, Schema } from "effect"
import { GatewayError, methods, type Method, type Payload, type Policy } from "./contracts.ts"
import { namesIn, placeholder } from "./rules.ts"

export const inheritedPolicy: Policy = {
  methods: [], deniedMethods: [], destinations: "inherit", chats: [], limit: "inherit",
}

export function methodState(policy: Pick<Policy, "methods" | "deniedMethods">, method: Method) {
  if (policy.deniedMethods?.includes(method)) return "deny"
  if (policy.methods.includes(method)) return "allow"
  return policy.deniedMethods === undefined ? "deny" : "inherit"
}

export function setMethod(policy: Policy, method: Method, state: ReturnType<typeof methodState>): Policy {
  const next = (entry: Method) => entry === method ? state : methodState(policy, entry)
  const allowed = methods.filter((entry) => next(entry) === "allow")
  if (!policy.deniedMethods && state !== "inherit") return { ...policy, methods: allowed }
  return {
    ...policy,
    methods: allowed,
    deniedMethods: methods.filter((entry) => next(entry) === "deny"),
  }
}

export function credentialLimit(policy: Policy | null) {
  return typeof policy?.limit === "number" ? policy.limit : null
}

const allows = (policy: Policy, chatId: string) => policy.destinations === "any" ||
  (policy.destinations === "allowlist" && policy.chats.includes(chatId))

// The first authentication pass has no destination yet. The second pass and
// the simulator always provide either a normalized chat ID or null.
export function scopeDenial(bot: Policy, credential: Policy | null, method: Method, chatId?: string | null) {
  if (!bot.methods.includes(method)) return "The bot blocks this method."
  if (credential && methodState(credential, method) === "deny") return "The credential blocks this method."
  if (method === "getMe" || method === "getUpdates" || chatId === undefined) return null
  if (!chatId || !allows(bot, chatId)) return "The bot does not allow this destination."
  if (credential && credential.destinations !== "inherit" && !allows(credential, chatId)) {
    return "The credential does not allow this destination."
  }
  return null
}

function intersection<A>(a?: readonly A[], b?: readonly A[]) {
  return a && b ? a.filter((entry) => b.includes(entry)) : a ?? b
}

export function intersectRules(bot: Policy, credential: Policy): Partial<Policy> {
  const topics = intersection(bot.topics, credential.topics)
  const mediaTypes = intersection(bot.mediaTypes, credential.mediaTypes)
  const templateNames = intersection(bot.templateNames, credential.templateNames)
    ?.filter((name) => bot.templates?.some((definition) => definition.name === name))
  const maxUploadBytes = Math.min(bot.maxUploadBytes ?? Infinity, credential.maxUploadBytes ?? Infinity)
  return {
    ...(topics && { topics }),
    ...(mediaTypes && { mediaTypes }),
    ...(templateNames && { templateNames }),
    ...(bot.templates && { templates: bot.templates }),
    ...(Number.isFinite(maxUploadBytes) && { maxUploadBytes }),
    ...(bot.allowFormatting === false || credential.allowFormatting === false ? { allowFormatting: false } : {}),
  }
}

export function formattingRestriction(policy: Policy) {
  if (policy.allowFormatting !== false) return
  return methodState(policy, "sendRichMessage") !== "deny" ? "Plain text only · sendRichMessage blocked" : "Plain text only"
}

export function describeRules(policy: Policy) {
  const lines: string[] = []
  if (policy.topics) lines.push("Topics · " + (policy.topics.join(", ") || "None"))
  if (policy.mediaTypes) lines.push("Attachments · " + (policy.mediaTypes.join(", ") || "None"))
  if (policy.maxUploadBytes) lines.push("Uploads only · " + policy.maxUploadBytes + " bytes total")
  const formatting = formattingRestriction(policy)
  if (formatting) lines.push(formatting)
  if (policy.templates?.length) lines.push("Defined templates · " + policy.templates.map((t) => t.name).join(", "))
  if (policy.templateNames) lines.push("Templates only · " + (policy.templateNames.join(", ") || "None"))
  return lines
}

class PolicyDenial extends Schema.TaggedError<PolicyDenial>()("PolicyDenial", {
  kind: Schema.Literals(["BadRequest", "Forbidden"]),
  reason: Schema.String,
}) {}

const deny = (reason: string, kind: PolicyDenial["kind"] = "Forbidden") => new PolicyDenial({ kind, reason })
const validText = Schema.is(Schema.NonEmptyString.check(Schema.isMaxCodePoints(4096)))

// Keep diagnostic reasons within the authorized controller. The gateway only
// exposes the generic status. Neither path logs the input or rendered text.
export const evaluatePolicy = Effect.fnUntraced(function* (
  bot: Policy, credential: Policy | null, method: Method, payload: Payload,
): Effect.fn.Return<Payload, PolicyDenial> {
  const scope = scopeDenial(bot, credential, method, payload.chatId)
  if (scope) return yield* deny(scope)
  if (method === "getMe" || method === "getUpdates") return payload
  const details = payload.inspection
  if (!details) return yield* deny("Missing validated request details.", "BadRequest")

  const policy = credential ? intersectRules(bot, credential) : bot
  if (policy.topics) {
    if (!payload.threadId || !policy.topics.includes(payload.chatId + ":" + payload.threadId)) {
      return yield* deny("This chat and topic pair is outside the allowed topics. A topic ID is required.")
    }
    if (details.reply) return yield* deny("Topic restrictions do not allow reply targets.")
  }
  // Telegram parses HTML and Markdown media URLs independently of the media list.
  if (details.richMarkup && (policy.mediaTypes || policy.maxUploadBytes !== undefined)) {
    return yield* deny("Use explicit rich blocks so attachment restrictions can be verified.")
  }
  const allowedMedia = policy.mediaTypes
  if (allowedMedia && details.media.some((type) => !allowedMedia.includes(type))) {
    return yield* deny("An attachment type is blocked.")
  }
  if (policy.maxUploadBytes !== undefined) {
    if (details.uploadBytes === null) return yield* deny("File IDs and remote URLs have no verifiable byte count.")
    if (details.uploadBytes > policy.maxUploadBytes) return yield* deny("The combined upload exceeds the byte limit.")
  }
  if (policy.allowFormatting === false && details.formatting) return yield* deny("Only plain text is allowed.")

  // A template-only grant must not smuggle arbitrary visible text in button labels.
  if (policy.templateNames && payload.markup?.inline_keyboard.length) {
    return yield* deny("Template-only grants do not permit custom button labels.")
  }
  const template = details.template
  if (policy.templateNames && (!template || !policy.templateNames.includes(template.name))) {
    return yield* deny("This grant requires an approved sendMessage template.")
  }
  if (!template) return payload
  const definition = bot.templates?.find((entry) => entry.name === template.name)
  if (method !== "sendMessage" || !definition) return yield* deny("The bot has no such template.")
  const variables = template.variables
  const names = namesIn(definition.text)
  if (Object.keys(variables).length !== names.size || [...names].some((name) => !Object.hasOwn(variables, name))) {
    return yield* deny("Supply exactly the named variables in the template.", "BadRequest")
  }
  // A function replacement treats user data literally and never expands it twice.
  const text = definition.text.replace(placeholder, (_, name: string) => variables[name]!)
  if (!validText(text)) return yield* deny("The rendered text must be 1 to 4096 characters.", "BadRequest")
  return {
    ...payload,
    body: JSON.stringify({
      chat_id: payload.chatId,
      message_thread_id: payload.threadId,
      disable_notification: template.disableNotification,
      protect_content: template.protectContent,
      text,
      reply_markup: payload.markup,
    }),
  }
})

export const applyPolicy = Effect.fn("Policy.apply")(function* (
  bot: Policy, credential: Policy | null, method: Method, payload: Payload,
) {
  return yield* evaluatePolicy(bot, credential, method, payload)
}, Effect.mapError(({ kind }) => new GatewayError({ kind })))
