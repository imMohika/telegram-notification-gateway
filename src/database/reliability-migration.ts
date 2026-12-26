import { Effect } from "effect"
import { SqlClient } from "effect/sql"

export const reliabilityMigration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  yield* sql`CREATE TABLE rate_events (
    bucket TEXT NOT NULL,
    at INTEGER NOT NULL,
    units INTEGER NOT NULL CHECK (units > 0),
    PRIMARY KEY (bucket, at)
  ) STRICT`
  yield* sql`CREATE INDEX rates_by_time ON rate_events(at)`
  // Both versions resolve through the same status, policy, bindings and quota.
  yield* sql`ALTER TABLE credentials ADD COLUMN previousFingerprint TEXT`
  yield* sql`ALTER TABLE credentials ADD COLUMN previousUntil INTEGER`
  yield* sql`ALTER TABLE credentials ADD COLUMN previousUsed INTEGER`
  yield* sql`ALTER TABLE credentials ADD COLUMN currentUsed INTEGER`
  yield* sql`UPDATE credentials SET currentUsed = lastUsed`
  yield* sql`CREATE UNIQUE INDEX previous_secret ON credentials(previousFingerprint)
    WHERE previousFingerprint IS NOT NULL`
  yield* sql`CREATE TABLE lockdowns (
    scope TEXT NOT NULL CHECK (scope IN ('gateway', 'bot', 'credential')),
    target TEXT NOT NULL,
    revision INTEGER NOT NULL CHECK (revision > 0),
    active INTEGER NOT NULL CHECK (active IN (0, 1)),
    PRIMARY KEY (scope, target),
    CHECK ((scope = 'gateway') = (target = ''))
  ) STRICT`
})
