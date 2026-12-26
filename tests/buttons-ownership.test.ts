import { expect, test } from "bun:test"
import { Effect, Layer } from "effect"
import { SqlClient } from "effect/sql"
import { TestClock } from "effect/testing"
import { VaultLive } from "../src/security/vault.ts"
import { Settings } from "../src/services/contracts.ts"
import { MessageOwnership, MessageOwnershipLive } from "../src/services/ownership.ts"
import { approve, issue, rejects, run, secret, syntheticSettings } from "./registry.fixture.ts"

const ownershipLayer = MessageOwnershipLive.pipe(
  Layer.provide(VaultLive),
  Layer.provide(Layer.succeed(Settings, syntheticSettings(":memory:"))),
)

test("media ownership permits keyboard edits by the sender and never authorizes a text edit", () =>
  run(Effect.gen(function* () {
    const bot = yield* approve("managed", secret("73:synthetic"))
    const { row } = yield* issue("virtual", [bot])
    const owner = { botId: bot.id, credentialId: row.id, tokenRevision: 1 }
    const other = { ...owner, credentialId: "another" }
    const ownership = yield* MessageOwnership
    for (const [method, message_id] of [["sendPhoto", 1], ["sendDocument", 2], ["sendRichMessage", 5]] as const) {
      const message = { chat: { id: -66 }, message_id, message_thread_id: 22 }
      yield* ownership.record(owner, message, method)
      // A second, conflicting record cannot turn a media message into text.
      yield* ownership.record(owner, message, "sendMessage")
      expect(yield* ownership.check(owner, "-66", message_id, "editMessageReplyMarkup")).toBe(22)
      yield* rejects(ownership.check(owner, "-66", message_id, "editMessageText"), "Forbidden")
      yield* rejects(ownership.check(owner, "-66", message_id), "Forbidden")
      yield* rejects(ownership.check(other, "-66", message_id, "editMessageReplyMarkup"), "Forbidden")
      yield* rejects(ownership.check(owner, "-67", message_id, "editMessageReplyMarkup"), "Forbidden")
    }
    const text = { chat: { id: -66 }, message_id: 3 }
    yield* rejects(ownership.record(owner, text, "editMessageReplyMarkup"), "BadRequest")
    yield* ownership.record(owner, text)
    expect(yield* ownership.check(owner, "-66", 3, "editMessageReplyMarkup")).toBeNull()
    expect(yield* ownership.check(owner, "-66", 3)).toBeNull()
    yield* rejects(ownership.check(owner, "-66", 3, "sendPhoto"), "Forbidden")
    const sql = yield* SqlClient.SqlClient
    // Existing rows from the text-only schema acquire the same default.
    yield* sql`INSERT INTO message_owners (botId, chatKey, messageId, credentialId, tokenRevision, threadId, sentAt)
      SELECT botId, chatKey, 4, credentialId, tokenRevision, threadId, sentAt FROM message_owners WHERE messageId = 3`
    expect(yield* ownership.check(owner, "-66", 4, "editMessageText")).toBeNull()
    yield* TestClock.adjust("30 days")
    yield* rejects(ownership.check(owner, "-66", 2, "editMessageReplyMarkup"), "Forbidden")
  }).pipe(Effect.provide(ownershipLayer))))
