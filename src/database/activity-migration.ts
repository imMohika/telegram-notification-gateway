import { Effect } from "effect"
import { SqlClient } from "effect/sql"

export const activityMigration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  yield* sql`CREATE TABLE activity (
    requestId TEXT PRIMARY KEY,
    at INTEGER NOT NULL,
    botId TEXT REFERENCES bots(id),
    credentialId TEXT REFERENCES credentials(id),
    method TEXT,
    outcome TEXT NOT NULL CHECK (outcome IN ('accepted', 'rejected', 'denied', 'unknown', 'failed')),
    status INTEGER NOT NULL CHECK (status BETWEEN 100 AND 599),
    durationMs REAL NOT NULL CHECK (durationMs >= 0),
    category TEXT
  ) STRICT`
  yield* sql`CREATE INDEX activity_by_time ON activity (at)`
  yield* sql`CREATE INDEX activity_by_bot ON activity (botId, at)`
  yield* sql`CREATE INDEX activity_by_credential ON activity (credentialId, at)`
  yield* sql`CREATE TABLE audit (
    id INTEGER PRIMARY KEY,
    at INTEGER NOT NULL,
    actor TEXT NOT NULL,
    action TEXT NOT NULL,
    target TEXT NOT NULL,
    changes TEXT CHECK (changes IS NULL OR json_valid(changes))
  ) STRICT`
  yield* sql`CREATE INDEX audit_by_time ON audit (at)`
})
