import { Effect } from "effect"
import { SqlClient } from "effect/sql"

export const registryMigration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  yield* sql`CREATE TABLE bots (
    id TEXT PRIMARY KEY,
    telegramId TEXT NOT NULL,
    username TEXT NOT NULL,
    mode TEXT NOT NULL CHECK (mode IN ('relay', 'managed')),
    relayAuth TEXT NOT NULL CHECK (relayAuth IN ('key_required', 'token_only')),
    status TEXT NOT NULL CHECK (status IN ('active', 'disabled', 'retired')),
    fingerprint TEXT UNIQUE,
    ciphertext TEXT,
    revision INTEGER NOT NULL DEFAULT 1 CHECK (revision > 0),
    tokenRevision INTEGER NOT NULL DEFAULT 1 CHECK (tokenRevision > 0),
    policy TEXT NOT NULL CHECK (json_valid(policy)),
    createdAt INTEGER NOT NULL,
    updatedAt INTEGER NOT NULL,
    CHECK ((status = 'retired') = (fingerprint IS NULL)),
    CHECK ((mode = 'managed' AND status <> 'retired') = (ciphertext IS NOT NULL))
  ) STRICT`
  yield* sql`CREATE UNIQUE INDEX registered_identity ON bots (telegramId) WHERE status <> 'retired'`

  yield* sql`CREATE TABLE credentials (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL CHECK (kind IN ('relay', 'virtual')),
    label TEXT NOT NULL,
    fingerprint TEXT NOT NULL UNIQUE,
    status TEXT NOT NULL CHECK (status IN ('active', 'disabled', 'revoked')),
    policy TEXT NOT NULL CHECK (json_valid(policy)),
    revision INTEGER NOT NULL DEFAULT 1 CHECK (revision > 0),
    createdAt INTEGER NOT NULL,
    updatedAt INTEGER NOT NULL,
    expiresAt INTEGER,
    lastUsed INTEGER
  ) STRICT`
  yield* sql`CREATE TABLE bindings (
    credentialId TEXT NOT NULL REFERENCES credentials(id),
    botId TEXT NOT NULL REFERENCES bots(id),
    tokenRevision INTEGER,
    PRIMARY KEY (credentialId, botId)
  ) STRICT`
  yield* sql`CREATE INDEX bindings_by_bot ON bindings (botId)`

  // Virtual credentials follow the managed identity. Relay grants pin an approved token revision.
  yield* sql`CREATE TRIGGER validate_binding BEFORE INSERT ON bindings
    WHEN NOT EXISTS (
      SELECT 1 FROM credentials c JOIN bots b ON b.id = NEW.botId
      WHERE c.id = NEW.credentialId AND b.status = 'active' AND c.status <> 'revoked'
      AND (
        (c.kind = 'relay' AND b.mode = 'relay' AND NEW.tokenRevision = b.tokenRevision)
        OR (c.kind = 'virtual' AND b.mode = 'managed' AND NEW.tokenRevision IS NULL
          AND NOT EXISTS (SELECT 1 FROM bindings WHERE credentialId = c.id))
      )
    )
    BEGIN SELECT RAISE(ABORT, 'invalid credential binding'); END`
  yield* sql`CREATE TRIGGER immutable_binding BEFORE UPDATE ON bindings
    BEGIN SELECT RAISE(ABORT, 'replace bindings atomically'); END`

  yield* sql`CREATE TABLE exchanges (
    id TEXT PRIMARY KEY,
    fingerprint TEXT UNIQUE NOT NULL,
    purpose TEXT NOT NULL CHECK (purpose IN ('enroll', 'claim')),
    actor TEXT NOT NULL,
    intent TEXT NOT NULL CHECK (json_valid(intent)),
    expiresAt INTEGER NOT NULL
  ) STRICT`
  yield* sql`CREATE INDEX exchanges_by_expiry ON exchanges (expiresAt)`

  yield* sql`CREATE TABLE candidates (
    id TEXT PRIMARY KEY,
    telegramId TEXT NOT NULL,
    username TEXT NOT NULL,
    mode TEXT NOT NULL CHECK (mode IN ('relay', 'managed')),
    relayAuth TEXT NOT NULL CHECK (relayAuth IN ('key_required', 'token_only')),
    fingerprint TEXT NOT NULL UNIQUE,
    ciphertext TEXT,
    replaceId TEXT REFERENCES bots(id),
    replaceRevision INTEGER,
    expiresAt INTEGER NOT NULL,
    CHECK ((mode = 'managed') = (ciphertext IS NOT NULL)),
    CHECK ((replaceId IS NULL) = (replaceRevision IS NULL))
  ) STRICT`
  yield* sql`CREATE INDEX candidates_by_expiry ON candidates (expiresAt)`
})
