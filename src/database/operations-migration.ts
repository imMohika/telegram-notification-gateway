import { Effect } from "effect"
import { SqlClient } from "effect/sql"

export const operationsMigration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  // SQLite requires a rebuild to widen the CHECK on the existing activity table.
  yield* sql`ALTER TABLE activity RENAME TO previous_activity`
  yield* sql`CREATE TABLE activity (
    requestId TEXT PRIMARY KEY,
    at INTEGER NOT NULL,
    botId TEXT REFERENCES bots(id),
    credentialId TEXT REFERENCES credentials(id),
    method TEXT,
    outcome TEXT NOT NULL CHECK (outcome IN ('accepted', 'rejected', 'denied', 'unknown', 'failed', 'queued', 'replayed')),
    status INTEGER NOT NULL CHECK (status BETWEEN 100 AND 599),
    durationMs REAL NOT NULL CHECK (durationMs >= 0),
    category TEXT
  ) STRICT`
  yield* sql`INSERT INTO activity SELECT * FROM previous_activity ORDER BY rowid`
  yield* sql`DROP TABLE previous_activity`
  yield* sql`CREATE INDEX activity_by_time ON activity (at)`
  yield* sql`CREATE INDEX activity_by_bot ON activity (botId, at)`
  yield* sql`CREATE INDEX activity_by_credential ON activity (credentialId, at)`

  yield* sql`CREATE TABLE message_owners (
    botId TEXT NOT NULL REFERENCES bots(id),
    chatKey TEXT NOT NULL,
    messageId INTEGER NOT NULL CHECK (messageId > 0),
    credentialId TEXT REFERENCES credentials(id),
    tokenRevision INTEGER NOT NULL,
    threadId INTEGER,
    sentAt INTEGER NOT NULL,
    PRIMARY KEY (botId, chatKey, messageId)
  ) STRICT`
  yield* sql`CREATE INDEX messages_by_time ON message_owners (sentAt)`

  yield* sql`CREATE TABLE subscriptions (
    actor TEXT PRIMARY KEY,
    alerts INTEGER NOT NULL DEFAULT 0 CHECK (alerts IN (0, 1)),
    daily INTEGER NOT NULL DEFAULT 0 CHECK (daily IN (0, 1)),
    weekly INTEGER NOT NULL DEFAULT 0 CHECK (weekly IN (0, 1)),
    revision INTEGER NOT NULL DEFAULT 0
  ) STRICT`
  yield* sql`CREATE TABLE notice_history (
    actor TEXT NOT NULL REFERENCES subscriptions(actor) ON DELETE CASCADE,
    kind TEXT NOT NULL,
    slot INTEGER NOT NULL,
    PRIMARY KEY (actor, kind)
  ) STRICT`
})
