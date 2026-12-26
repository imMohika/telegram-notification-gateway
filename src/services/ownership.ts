import { Clock, Context, Effect, Layer, Redacted, Schema } from "effect"
import { SqlClient } from "effect/sql"
import { GatewayError, Vault, type Access, type Method, type Result, type SentMessage } from "./contracts.ts"
import { invalid, protect } from "./registry/schema.ts"

type Owner = Pick<Access, "botId" | "credentialId">
type Sender = Owner & Pick<Access, "tokenRevision">
const expiry = 30 * 86_400_000
const StoredThread = Schema.Array(Schema.Struct({ threadId: Schema.NullOr(Schema.Int) }))

export class MessageOwnership extends Context.Service<MessageOwnership, {
  record: (owner: Sender, message: SentMessage, method?: Method) => Result<void>
  check: (owner: Owner, chatId: string, messageId: number, method?: Method) => Result<number | null>
}>()("gateway/MessageOwnership") {}

export const MessageOwnershipLive = Layer.effect(MessageOwnership, Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  const vault = yield* Vault
  const chatKey = (botId: string, chatId: string) =>
    vault.fingerprint("ownership", Redacted.make(botId + "/" + chatId))

  const record = Effect.fn("MessageOwnership.record")(function* (
    owner: Sender, message: SentMessage, method: Method = "sendMessage",
  ) {
    if (method !== "sendMessage" && method !== "sendRichMessage" &&
        method !== "sendPhoto" && method !== "sendDocument") return yield* invalid()
    const at = yield* Clock.currentTimeMillis
    yield* sql`INSERT INTO message_owners (botId, chatKey, messageId, credentialId, tokenRevision, threadId, sentAt, method)
      VALUES (${owner.botId}, ${chatKey(owner.botId, String(message.chat.id))}, ${message.message_id},
        ${owner.credentialId}, ${owner.tokenRevision}, ${message.message_thread_id ?? null}, ${at}, ${method})
      ON CONFLICT (botId, chatKey, messageId) DO NOTHING`
  }, protect)

  const check = Effect.fn("MessageOwnership.check")(function* (
    owner: Owner, chatId: string, messageId: number, method: Method = "editMessageText",
  ) {
    const cutoff = (yield* Clock.currentTimeMillis) - expiry
    // A token-only relay has no stable caller ID. Bind these edits to the
    // exact approved token revision, including sends that finished mid-rotation.
    const [row] = yield* sql`SELECT threadId FROM message_owners
      WHERE botId = ${owner.botId} AND chatKey = ${chatKey(owner.botId, chatId)}
      AND messageId = ${messageId} AND credentialId IS ${owner.credentialId} AND sentAt > ${cutoff}
      AND (${method} = 'editMessageReplyMarkup' OR (${method} = 'editMessageText' AND method = 'sendMessage'))
      AND (credentialId IS NOT NULL OR tokenRevision = (SELECT tokenRevision FROM bots WHERE id = ${owner.botId}))`
      .pipe(Effect.flatMap(Schema.decodeUnknownEffect(StoredThread)))
    if (!row) return yield* new GatewayError({ kind: "Forbidden" })
    return row.threadId
  }, protect)

  return MessageOwnership.of({ record, check })
}))
