import { dirname, resolve } from "node:path"
import { BunHttpServer, BunServices } from "@effect/platform-bun"
import { SqliteClient } from "@effect/sql-sqlite-bun"
import { Effect, FileSystem, Layer, Schedule } from "effect"
import { FetchHttpClient } from "effect/http"
import { BackupLive } from "./backup/archive.ts"
import { SettingsLive } from "./config.ts"
import { ControllerLive } from "./controller/index.ts"
import { MigrationLive } from "./database/migrations.ts"
import { GatewayLive } from "./gateway/http.ts"
import { ChannelsLive } from "./inbound/channels.ts"
import { Inbox, InboxLive } from "./inbound/inbox.ts"
import { IntakeLive } from "./inbound/intake.ts"
import { PushLive, PushWorkerLive } from "./inbound/push.ts"
import { SafeTracingLive } from "./security/tracing.ts"
import { VaultLive } from "./security/vault.ts"
import { Registry, Settings } from "./services/contracts.ts"
import { DeliveryLive, DeliveryWorkerLive } from "./services/delivery.ts"
import { DiagnosticsLive } from "./services/diagnostics.ts"
import { LimitsLive } from "./services/limits.ts"
import { MessageOwnershipLive } from "./services/ownership.ts"
import { ReportsLive } from "./services/reports.ts"
import { NoticesLive } from "./services/notices.ts"
import { RegistryLive } from "./services/registry.ts"
import { clearAbandonedUploads, TelegramLive, UploadDirectory } from "./telegram/index.ts"

const StorageLive = Layer.unwrap(Effect.gen(function* () {
  const settings = yield* Settings
  const fs = yield* FileSystem.FileSystem
  const filename = resolve(settings.databasePath)
  const directory = dirname(filename)
  yield* fs.makeDirectory(directory, { recursive: true, mode: 0o700 })
  const sql = SqliteClient.layer({ filename, foreignKeys: true, busyTimeout: "1 second" })
  return Layer.merge(
    MigrationLive.pipe(Layer.provideMerge(sql)),
    Layer.succeed(UploadDirectory, resolve(directory, "uploads")),
  )
}))

const MaintenanceLive = Layer.effectDiscard(Effect.gen(function* () {
  const registry = yield* Registry
  yield* registry.ready()
  yield* clearAbandonedUploads
  const cleanup = Effect.andThen(registry.prune(), (yield* Inbox).prune)
  yield* cleanup
  yield* cleanup.pipe(
    Effect.catch(() => Effect.logError("Scheduled gateway cleanup failed")),
    Effect.schedule(Schedule.spaced("15 minutes")),
    Effect.forkScoped,
  )
}))

// Build the database, outbound adapter and rate windows once for both interfaces.
export const ServicesLive = MaintenanceLive.pipe(
  Layer.provideMerge(DiagnosticsLive),
  Layer.provideMerge([InboxLive, ChannelsLive, IntakeLive]),
  Layer.provideMerge([PushLive, RegistryLive, DeliveryLive, MessageOwnershipLive, ReportsLive, LimitsLive]),
  Layer.provideMerge([StorageLive, VaultLive, TelegramLive]),
  Layer.provideMerge([BunServices.layer, FetchHttpClient.layer]),
)

const ListenerLive = Layer.unwrap(Effect.gen(function* () {
  const settings = yield* Settings
  return BunHttpServer.layerServer({
    hostname: settings.host,
    port: settings.port,
    development: false,
    idleTimeout: 120,
    maxRequestBodySize: 65 * 1024 * 1024,
    gracefulShutdownTimeout: "30 seconds",
  })
}))

export const HttpLive = GatewayLive.pipe(Layer.provideMerge(ListenerLive))

export const ApplicationLive = Layer.mergeAll(
  HttpLive, ControllerLive, DeliveryWorkerLive, PushWorkerLive, NoticesLive, BackupLive,
).pipe(
  Layer.provide(ServicesLive),
  Layer.provide(SettingsLive),
  Layer.provide(SafeTracingLive),
)
