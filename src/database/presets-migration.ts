import { Effect } from "effect"
import { SqlClient } from "effect/sql"

export const presetsMigration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  yield* sql`CREATE TABLE permission_presets (
    name TEXT NOT NULL,
    revision INTEGER NOT NULL CHECK (revision > 0),
    actor TEXT NOT NULL,
    createdAt INTEGER NOT NULL,
    policy TEXT NOT NULL CHECK (json_valid(policy)),
    PRIMARY KEY (name, revision)
  ) STRICT`
})
