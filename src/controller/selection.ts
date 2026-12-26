import { randomInt } from "node:crypto"
import { Effect, Redacted, Schema } from "effect"
import { Keyboard, type Context } from "grammy"
import { validToken } from "../security/vault.ts"
import { GatewayError, Registry } from "../services/contracts.ts"
import { confirm, Operator, type Picker, type Render, type Step } from "./ui.ts"

export const cancelSelection = "Cancel selection"

export function selection(picker: Picker) {
  // Telegram echoes the signed 32-bit ID for chat shares. Use disjoint IDs
  // for groups and channels in the same one-time keyboard.
  const id = randomInt(1, 2 ** 31 - 1)
  const keyboard = new Keyboard().oneTime().resized()
  if (picker.kind === "chat") {
    keyboard.requestChat("Group", id, { request_title: true, chat_is_channel: false })
      .requestChat("Channel", -id, { request_title: true, chat_is_channel: true })
  } else if (picker.kind === "users") {
    keyboard.requestUsers("Choose people", id, { user_is_bot: false, request_name: true, max_quantity: 10 })
  } else {
    if (picker.kind === "user") keyboard.requestUsers("Select member", id, { user_is_bot: false, max_quantity: 1 })
    else keyboard.requestManagedBot("Create bot", id)
  }
  keyboard.row().text(cancelSelection)
  return { id, picker, keyboard }
}

const created = Schema.is(Schema.Struct({
  id: Schema.Int.check(Schema.isGreaterThan(0)),
  is_bot: Schema.Literal(true),
}))
const shared = Schema.is(Schema.Struct({
  request_id: Schema.Int,
  chat_id: Schema.Int.check(Schema.isLessThan(0)),
}))
const sharedUsers = Schema.is(Schema.Struct({
  request_id: Schema.Int,
  users: Schema.Array(Schema.Struct({ user_id: Schema.Int.check(Schema.isGreaterThan(0)) }))
    .check(Schema.isBetweenLength(1, 10)),
}))

// Fetch the secret only after the current owner has confirmed the bot ID.
// The registry's normal enrollment path verifies the identity with getMe
// and leaves the bot inactive until a separate approval.
const register = Effect.fn("controller.createManagedBot")(function* (
  userId: number, getToken: () => Promise<string>, review: (id: string) => Step,
): Render {
  const actor = yield* Operator
  if ((yield* (yield* Registry).member(actor))?.role !== "owner") return yield* new GatewayError({ kind: "Forbidden" })
  const token = yield* Effect.tryPromise({
    try: async () => Redacted.make(await getToken()),
    catch: () => new GatewayError({ kind: "Upstream" }),
  })
  if (!validToken(Redacted.value(token)) || !Redacted.value(token).startsWith(userId + ":")) {
    return yield* new GatewayError({ kind: "Upstream" })
  }
  const registry = yield* Registry
  const code = yield* registry.admin(actor, { op: "enroll", mode: "managed" })
  if (!code) return yield* new GatewayError({ kind: "Unavailable" })
  const submission = yield* registry.enroll(code, token)
  return yield* review(submission)
})

export function resolveSelection(
  ctx: Context,
  request: ReturnType<typeof selection>,
  promptId: number,
): Step | undefined {
  const message = ctx.message
  if (!message || !promptId || message.message_id <= promptId ||
    (message.reply_to_message && message.reply_to_message.message_id !== promptId)) return

  const { picker, id } = request
  if (message.text === cancelSelection) return picker.cancel
  if (picker.kind === "user") {
    const users = message.users_shared
    if (users?.request_id !== id || users.users.length !== 1 || !users.users[0]) return
    return picker.add(String(users.users[0].user_id))
  }
  if (picker.kind === "chat") {
    const chat = message.chat_shared
    if (!shared(chat) || Math.abs(chat.request_id) !== id) return
    return picker.add(String(chat.chat_id), chat.title)
  }
  if (picker.kind === "users") {
    const people = message.users_shared
    if (!sharedUsers(people) || people.request_id !== id) return
    const ids = people.users.map((person) => String(person.user_id))
    if (new Set(ids).size !== ids.length) return
    const names = new Map<string, string>()
    for (const person of people.users) {
      if (person.first_name) names.set(String(person.user_id), [person.first_name, person.last_name].filter(Boolean).join(" "))
    }
    return picker.add(ids, names)
  }

  // ManagedBotCreated has no request_id. Bind the next service message to
  // the owner and prompt, then require an explicit, single-use confirmation.
  const bot = message.managed_bot_created?.bot
  if (!created(bot) || bot.id === ctx.me.id) return
  const userId = bot.id
  return confirm(
    `Telegram created bot ${userId}. Fetch its token privately and verify it? You’ll review the bot before approval. Cancelling leaves it in Telegram.`,
    register(userId, () => ctx.api.getManagedBotToken(userId), picker.review),
    picker.cancel,
  )
}
