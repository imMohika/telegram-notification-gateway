import { Effect } from "effect"
import { SqlClient } from "effect/sql"

// Replace the channel on each change. Cascades make it impossible to forward a
// previous destination's backlog or buttons to a new one. Counters survive.
export const callbackMigration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  yield* sql`CREATE TABLE callback_channels (
    id TEXT PRIMARY KEY, botId TEXT NOT NULL REFERENCES bots(id), owner TEXT NOT NULL,
    mode TEXT NOT NULL CHECK (mode IN ('poll', 'webhook')),
    rules TEXT NOT NULL CHECK (json_valid(rules)), endpoint TEXT,
    CHECK ((mode = 'webhook') = (endpoint IS NOT NULL)),
    UNIQUE (botId, owner)
  ) STRICT`
  yield* sql`CREATE TABLE callback_codes (
    fingerprint TEXT PRIMARY KEY, botId TEXT NOT NULL REFERENCES bots(id), owner TEXT NOT NULL,
    intent TEXT NOT NULL, expiresAt INTEGER NOT NULL, UNIQUE (botId, owner)
  ) STRICT`
  yield* sql`CREATE TABLE callback_sequences (
    botId TEXT NOT NULL REFERENCES bots(id), owner TEXT NOT NULL,
    last INTEGER NOT NULL, PRIMARY KEY (botId, owner)
  ) STRICT`
  yield* sql`CREATE TABLE callback_buttons (
    handle TEXT PRIMARY KEY, channel TEXT NOT NULL REFERENCES callback_channels(id) ON DELETE CASCADE,
    chatKey TEXT NOT NULL, messageId INTEGER NOT NULL, threadId INTEGER, method TEXT NOT NULL, editLock TEXT,
    ciphertext TEXT NOT NULL, expiresAt INTEGER NOT NULL
  ) STRICT`
  yield* sql`CREATE INDEX buttons_by_message ON callback_buttons(channel, chatKey, messageId)`
  yield* sql`CREATE INDEX buttons_by_edit ON callback_buttons(editLock) WHERE editLock IS NOT NULL`
  yield* sql`CREATE INDEX buttons_by_expiry ON callback_buttons(expiresAt)`
  yield* sql`CREATE TABLE callback_events (
    id TEXT PRIMARY KEY, channel TEXT NOT NULL REFERENCES callback_channels(id) ON DELETE CASCADE,
    sequence INTEGER NOT NULL, method TEXT NOT NULL, threadId INTEGER,
    ciphertext TEXT NOT NULL, query TEXT, answerBy INTEGER NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('poll', 'ready', 'sending', 'delivered', 'dead')),
    attempts INTEGER NOT NULL DEFAULT 0, nextAt INTEGER NOT NULL, status INTEGER,
    expiresAt INTEGER NOT NULL, UNIQUE(channel, sequence)
  ) STRICT`
  yield* sql`CREATE INDEX callbacks_by_time ON callback_events(nextAt) WHERE state IN ('ready','sending')`
  yield* sql`CREATE INDEX callbacks_by_expiry ON callback_events(expiresAt)`
  yield* sql`CREATE TABLE callback_seen (
    updateKey TEXT PRIMARY KEY, queryKey TEXT NOT NULL UNIQUE, expiresAt INTEGER NOT NULL
  ) STRICT`
  yield* sql`CREATE INDEX seen_by_expiry ON callback_seen(expiresAt)`

  yield* sql`CREATE TRIGGER invalidate_callbacks AFTER UPDATE ON telegram_intake
    WHEN OLD.urlKey IS NOT NEW.urlKey OR (OLD.state = 'active' AND NEW.state <> 'active')
    BEGIN
      DELETE FROM callback_channels WHERE botId = OLD.botId;
      DELETE FROM callback_codes WHERE botId = OLD.botId;
    END`
  yield* sql`CREATE TRIGGER reset_bot_callbacks AFTER UPDATE ON bots
    WHEN OLD.tokenRevision <> NEW.tokenRevision OR OLD.relayAuth <> NEW.relayAuth OR NEW.status = 'retired'
    BEGIN
      DELETE FROM callback_channels WHERE botId = OLD.id;
      DELETE FROM callback_codes WHERE botId = OLD.id;
    END`
  yield* sql`CREATE TRIGGER revoke_callbacks AFTER UPDATE ON credentials
    WHEN NEW.status = 'revoked'
    BEGIN
      DELETE FROM callback_channels WHERE owner = OLD.id;
      DELETE FROM callback_codes WHERE owner = OLD.id;
    END`

  yield* sql`ALTER TABLE deliveries ADD COLUMN inactive INTEGER NOT NULL DEFAULT 0 CHECK (inactive IN (0, 1))`

  // Before callback support only sendMessage created an ownership record.
  yield* sql`ALTER TABLE message_owners ADD COLUMN method TEXT NOT NULL DEFAULT 'sendMessage'
    CHECK (method IN ('sendMessage', 'sendPhoto', 'sendDocument'))`
})
