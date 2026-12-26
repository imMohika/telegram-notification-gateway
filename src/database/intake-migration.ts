import { Effect } from "effect"
import { SqlClient } from "effect/sql"

export const intakeMigration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  // A lost Telegram response can leave either URL installed. Keep only their
  // fingerprints so the next explicit owner action can recognize either one.
  yield* sql`CREATE TABLE telegram_intake (
    botId TEXT PRIMARY KEY REFERENCES bots(id),
    tokenRevision INTEGER NOT NULL CHECK (tokenRevision > 0),
    revision INTEGER NOT NULL CHECK (revision > 0),
    state TEXT NOT NULL CHECK (state IN ('active', 'pending', 'disabled')),
    urlKey TEXT UNIQUE CHECK (length(urlKey) = 64),
    secretKey TEXT CHECK (length(secretKey) = 64),
    previousUrlKey TEXT CHECK (length(previousUrlKey) = 64),
    CHECK ((urlKey IS NULL) = (secretKey IS NULL)),
    CHECK (state <> 'active' OR urlKey IS NOT NULL),
    CHECK (state <> 'disabled' OR urlKey IS NULL),
    CHECK (state = 'pending' OR previousUrlKey IS NULL)
  ) STRICT`
  yield* sql`CREATE TABLE telegram_intake_codes (
    botId TEXT PRIMARY KEY REFERENCES bots(id),
    botRevision INTEGER NOT NULL CHECK (botRevision > 0),
    intakeRevision INTEGER NOT NULL CHECK (intakeRevision > 0),
    actor TEXT NOT NULL,
    enable INTEGER NOT NULL CHECK (enable IN (0, 1)),
    fingerprint TEXT UNIQUE NOT NULL,
    expiresAt INTEGER NOT NULL
  ) STRICT`
  yield* sql`CREATE INDEX intake_code_expiry ON telegram_intake_codes (expiresAt)`
})
