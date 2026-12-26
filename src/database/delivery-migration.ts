import { Effect } from "effect"
import { SqlClient } from "effect/sql"

export const deliveryMigration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  yield* sql`CREATE TABLE deliveries (
    id TEXT PRIMARY KEY,
    lookup TEXT NOT NULL UNIQUE,
    digest TEXT NOT NULL,
    botId TEXT NOT NULL REFERENCES bots(id),
    credentialId TEXT REFERENCES credentials(id),
    async INTEGER NOT NULL CHECK (async IN (0, 1)),
    state TEXT NOT NULL CHECK (state IN ('queued', 'sending', 'delivered', 'rejected', 'failed', 'unknown')),
    attempts INTEGER NOT NULL DEFAULT 0,
    nextAt INTEGER NOT NULL,
    deadline INTEGER NOT NULL,
    expiresAt INTEGER NOT NULL,
    status INTEGER,
    ciphertext TEXT,
    reserved INTEGER NOT NULL CHECK (reserved >= 0),
    CHECK (async = 0 OR credentialId IS NOT NULL),
    CHECK (state <> 'queued' OR (async = 1 AND ciphertext IS NOT NULL))
  ) STRICT`
  yield* sql`CREATE INDEX delivery_due ON deliveries(nextAt) WHERE state = 'queued'`
  yield* sql`CREATE INDEX delivery_capacity ON deliveries(reserved)`
  yield* sql`CREATE INDEX delivery_pending ON deliveries(credentialId)
    WHERE async = 1 AND state IN ('queued', 'sending')`
  yield* sql`CREATE INDEX delivery_expiry ON deliveries(expiresAt)`
})
