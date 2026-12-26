import { randomBytes } from "node:crypto"
import { Clock, Context, Effect, Layer, Redacted, Schema } from "effect"
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http"
import { webhookAdmin } from "../inbound/intake-telegram.ts"
import { BotToken } from "../security/vault.ts"
import { Telegram, type Secret } from "../services/contracts.ts"

export class PilotError extends Schema.TaggedError<PilotError>()("PilotError", {
  kind: Schema.Literals([
    "Input", "Declined", "Credentials", "ExistingWebhook", "Telegram", "PairTimeout",
    "Group", "Tunnel", "Provision", "Cleanup", "Cancelled", "Expired", "Menu",
  ]),
}) {}
export const fail = (kind: PilotError["kind"]) => new PilotError({ kind })
export type Tokens = { controller: Secret; managed: Secret; relay: Secret }
export type Pair = { userId: string; chatId: string }
type Result<A> = Effect.Effect<A, PilotError>
export type Notify = (line: string) => Effect.Effect<void>
const validate = Schema.decodeUnknownEffect(Schema.Struct({ controller: BotToken, managed: BotToken, relay: BotToken }),
  { onExcessProperty: "error" })
export const parseTokens = Effect.fnUntraced(function* (input: unknown) {
  const values = yield* validate(input).pipe(Effect.mapError(() => fail("Input")))
  const ids = new Set(Object.values(values).map((value) => value.split(":")[0]))
  if (ids.size !== 3) return yield* fail("Credentials")
  return {
    controller: Redacted.make(values.controller), managed: Redacted.make(values.managed), relay: Redacted.make(values.relay),
  } satisfies Tokens
})

const userId = Schema.Int.check(Schema.isGreaterThan(0))
const groupId = Schema.Int.check(Schema.isLessThan(0))
const Group = Schema.Struct({
  id: groupId, type: Schema.Literals(["group", "supergroup"]),
  username: Schema.optionalKey(Schema.Never),
  active_usernames: Schema.optionalKey(Schema.Array(Schema.String).check(Schema.isMaxLength(0))),
})
const Member = Schema.Struct({
  user: Schema.Struct({ id: userId, is_bot: Schema.Literal(true) }),
  status: Schema.Literals(["administrator", "member"]),
})
const Message = Schema.Struct({
  text: Schema.String, from: Schema.Struct({ id: userId, is_bot: Schema.Literal(false) }),
  chat: Schema.Struct({ id: Schema.Int, type: Schema.String }),
  forward_origin: Schema.optionalKey(Schema.Never), sender_chat: Schema.optionalKey(Schema.Never),
  business_connection_id: Schema.optionalKey(Schema.Never), via_bot: Schema.optionalKey(Schema.Never),
})
// Retain only the verified private command for the controller. Pairing has
// already acknowledged it to Telegram, so polling cannot receive it again.
const Start = Schema.Struct({
  update_id: Schema.Natural,
  message: Schema.Struct({
    message_id: userId, date: Schema.Natural, text: Schema.String,
    from: Schema.Struct({ id: userId, first_name: Schema.String, is_bot: Schema.Literal(false) }),
    chat: Schema.Struct({ id: userId, first_name: Schema.String, type: Schema.Literal("private") }),
    entities: Schema.Array(Schema.Struct({
      type: Schema.Literal("bot_command"), offset: Schema.Literal(0), length: Schema.Literal(6),
    })).check(Schema.isBetweenLength(1, 1)),
  }),
})
export type PairedStart = { userId: string; start: Redacted.Redacted<typeof Start.Type> }

const updates = Schema.decodeUnknownEffect(Schema.Array(Schema.Struct({
  update_id: Schema.Natural, message: Schema.optionalKey(Schema.Unknown),
})))
const envelope = Schema.decodeUnknownEffect(Schema.Struct({ ok: Schema.Literal(true), result: Schema.Unknown }))
const message = Schema.decodeUnknownOption(Message)
const unavailable = () => fail("Telegram")
const nonce = () => randomBytes(12).toString("hex")

export class Pairing extends Context.Service<Pairing, {
  pair: (tokens: Tokens, notify: Notify) => Result<Pair & PairedStart>
  menu: (controller: Secret, notify: Notify) => Result<PairedStart>
  disconnected: (bot: Secret) => Result<boolean>
}>()("gateway/pilot/Pairing") {}

export const PairingLive = Layer.effect(Pairing, Effect.gen(function* () {
  const telegram = yield* Telegram
  const admin = yield* webhookAdmin
  const client = HttpClient.withScope(yield* HttpClient.HttpClient)
  const disconnected = (token: Secret) => admin.inspect(token).pipe(
    Effect.map((value) => Redacted.value(value) === ""), Effect.mapError(unavailable),
  )
  const call = Effect.fn("pilot.pair.request")(function* (
    token: Secret, method: "getUpdates" | "getChat" | "getChatMember", payload: object,
  ) {
    const request = HttpClientRequest.post("https://api.telegram.org/bot" + Redacted.value(token) + "/" + method)
      .pipe(HttpClientRequest.bodyJsonUnsafe(payload))
    const response = yield* client.execute(request)
    if (response.status !== 200) return yield* unavailable()
    return (yield* envelope(yield* response.json)).result
  }, Effect.mapError(unavailable),
    Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
    Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual", credentials: "omit" }),
    Effect.scoped, Effect.timeoutOrElse({ duration: "25 seconds", orElse: () => Effect.fail(unavailable()) }))

  const identify = Effect.fn("pilot.pair")(function* (tokens: Tokens | Pick<Tokens, "controller">, notify: Notify) {
    const all = "managed" in tokens ? [tokens.controller, tokens.managed, tokens.relay] : [tokens.controller]
    const bots = yield* Effect.forEach(all, Effect.fnUntraced(function* (token) {
      const identity = yield* telegram.verify(token).pipe(Effect.mapError(() => fail("Credentials")))
      if (!/^[a-zA-Z0-9_]{3,64}$/.test(identity.username)) return yield* fail("Credentials")
      if (!(yield* disconnected(token))) return yield* fail("ExistingWebhook")
      return { token, ...identity }
    }))
    const controller = bots[0]!
    const direct = "/start " + nonce()
    const group = "/pilot@" + controller.username + " " + nonce()
    yield* notify("Open @" + controller.username + " privately. Send " + direct)
    if (bots.length > 1) yield* notify("Then send this in the private test group from the same account. " + group)
    const end = (yield* Clock.currentTimeMillis) + 600_000
    let offset = 0
    let owner: PairedStart | undefined
    const acknowledge = () => call(tokens.controller, "getUpdates", {
      offset, limit: 1, timeout: 0, allowed_updates: ["message", "callback_query"],
    })
    while ((yield* Clock.currentTimeMillis) < end) {
      const batch = yield* updates(yield* call(tokens.controller, "getUpdates", {
        offset, limit: 20, timeout: 12, allowed_updates: ["message"],
      })).pipe(Effect.mapError(unavailable))
      for (const update of batch) {
        offset = update.update_id + 1
        const decoded = message(update.message)
        if (decoded._tag === "None") continue
        const { chat, text, from } = decoded.value
        if (!owner && chat.type === "private" && from.id === chat.id && text === direct) {
          const start = yield* Schema.decodeUnknownEffect(Start)(update).pipe(Effect.mapError(() => fail("Menu")))
          owner = { userId: String(from.id), start: Redacted.make(start) }
          if (bots.length === 1) {
            yield* acknowledge()
            return { ...owner, chatId: null }
          }
          yield* notify("Private account paired. Waiting for the group command.")
        }
        if (!owner || String(from.id) !== owner.userId || text !== group || !["group", "supergroup"].includes(chat.type)) continue
        const groupInfo = yield* Schema.decodeUnknownEffect(Group)(
          yield* call(tokens.controller, "getChat", { chat_id: chat.id }),
        ).pipe(Effect.mapError(() => fail("Group")))
        if (groupInfo.id !== chat.id) return yield* fail("Group")
        for (const bot of bots) {
          const membership = yield* Schema.decodeUnknownEffect(Member)(yield* call(bot.token, "getChatMember", {
            chat_id: chat.id, user_id: Number(bot.id),
          })).pipe(Effect.mapError(() => fail("Group")))
          if (String(membership.user.id) !== bot.id) return yield* fail("Group")
        }
        // Acknowledge the pairing commands before handing polling to grammY.
        yield* acknowledge()
        return { ...owner, chatId: String(chat.id) }
      }
    }
    return yield* fail("PairTimeout")
  })
  const pair = Effect.fnUntraced(function* (tokens: Tokens, notify: Notify) {
    const { chatId, ...owner } = yield* identify(tokens, notify)
    if (chatId === null) return yield* fail("Group")
    return { ...owner, chatId }
  })
  return Pairing.of({ pair, disconnected, menu: (controller, notify) => identify({ controller }, notify) })
}))
