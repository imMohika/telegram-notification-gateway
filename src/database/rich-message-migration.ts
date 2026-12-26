import { Effect } from "effect"
import { SqlClient } from "effect/sql"

// SQLite requires a table rebuild to expand the method constraint.
export const richMessageMigration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  yield* sql`CREATE TABLE new_message_owners (
    botId TEXT NOT NULL REFERENCES bots(id),
    chatKey TEXT NOT NULL,
    messageId INTEGER NOT NULL CHECK (messageId > 0),
    credentialId TEXT REFERENCES credentials(id),
    tokenRevision INTEGER NOT NULL,
    threadId INTEGER,
    sentAt INTEGER NOT NULL,
    method TEXT NOT NULL DEFAULT 'sendMessage'
      CHECK (method IN ('sendMessage', 'sendPhoto', 'sendDocument', 'sendRichMessage')),
    PRIMARY KEY (botId, chatKey, messageId)
  ) STRICT`
  yield* sql`INSERT INTO new_message_owners
    SELECT botId, chatKey, messageId, credentialId, tokenRevision, threadId, sentAt, method FROM message_owners`
  yield* sql`DROP TABLE message_owners`
  yield* sql`ALTER TABLE new_message_owners RENAME TO message_owners`
  yield* sql`CREATE INDEX messages_by_time ON message_owners (sentAt)`
})
