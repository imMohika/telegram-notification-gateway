import { richMessageMigration } from "./rich-message-migration.ts"
import { presetsMigration } from "./presets-migration.ts"
import { adminMigration } from "./admin-migration.ts"
import { SqliteMigrator } from "@effect/sql-sqlite-bun"
import { Effect, Layer } from "effect"
import { SqlClient } from "effect/sql"
import { registryMigration } from "./registry-migration.ts"
import { activityMigration } from "./activity-migration.ts"
import { deliveryMigration } from "./delivery-migration.ts"
import { operationsMigration } from "./operations-migration.ts"
import { intakeMigration } from "./intake-migration.ts"
import { callbackMigration } from "./callback-migration.ts"
import { reliabilityMigration } from "./reliability-migration.ts"

export const MigrationLive = Layer.effectDiscard(
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    // SQLite ignores this pragma inside the migrator's transaction.
    yield* sql`PRAGMA foreign_keys = ON`
    yield* SqliteMigrator.run({
      loader: SqliteMigrator.fromRecord({
        "0001_registry": registryMigration,
        "0002_activity": activityMigration,
        "0003_delivery": deliveryMigration,
        "0004_operations": operationsMigration,
        "0005_intake": intakeMigration,
        "0006_callbacks": callbackMigration,
        "0007_administration": adminMigration,
        "0008_presets": presetsMigration,
        "0009_reliability": reliabilityMigration,
        "0010_rich_messages": richMessageMigration,
      }),
    })
  }),
)
