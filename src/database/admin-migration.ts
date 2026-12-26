import { Effect } from "effect"
import { SqlClient } from "effect/sql"

export const adminMigration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  yield* sql`CREATE TABLE members (
    id TEXT PRIMARY KEY, role TEXT NOT NULL CHECK(role IN ('owner','operator','viewer')),
    botIds TEXT, status TEXT NOT NULL CHECK(status IN ('active','suspended','removed')),
    revision INTEGER NOT NULL CHECK(revision > 0),
    CHECK((role = 'operator') = (botIds IS NOT NULL))
  ) STRICT`
  yield* sql`CREATE TABLE networks (
    scope TEXT NOT NULL CHECK(scope IN ('bot','credential')), id TEXT NOT NULL,
    cidrs TEXT NOT NULL, PRIMARY KEY(scope,id)
  ) STRICT`
  yield* sql`CREATE TABLE incidents (
    id TEXT PRIMARY KEY, at INTEGER NOT NULL, kind TEXT NOT NULL, botId TEXT, credentialId TEXT
  ) STRICT`
  yield* sql`CREATE INDEX recent_incidents ON incidents(at)`
  yield* sql`ALTER TABLE subscriptions ADD COLUMN categories INTEGER NOT NULL DEFAULT 15`
  yield* sql`ALTER TABLE subscriptions ADD COLUMN severity INTEGER NOT NULL DEFAULT 0`
  yield* sql`ALTER TABLE subscriptions ADD COLUMN quietStart INTEGER NOT NULL DEFAULT 0`
  yield* sql`ALTER TABLE subscriptions ADD COLUMN quietEnd INTEGER NOT NULL DEFAULT 0`
  yield* sql`CREATE TABLE diagnostic_codes (
    fingerprint TEXT PRIMARY KEY, actor TEXT NOT NULL, intent TEXT NOT NULL, expiresAt INTEGER NOT NULL
  ) STRICT`
  yield* sql`CREATE TABLE diagnostic_results (
    id TEXT PRIMARY KEY, botId TEXT NOT NULL, credentialId TEXT, actor TEXT NOT NULL, at INTEGER NOT NULL,
    summary TEXT NOT NULL, channel TEXT, eventId TEXT, contextKey TEXT
  ) STRICT`
  yield* sql`CREATE INDEX diagnostic_context ON diagnostic_results(contextKey,at)`
})
