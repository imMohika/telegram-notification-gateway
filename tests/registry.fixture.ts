import { expect } from "bun:test"
import { SqliteClient } from "@effect/sql-sqlite-bun"
import { Clock, Effect, Layer, Redacted } from "effect"
import type { SqlClient } from "effect/sql"
import { TestClock } from "effect/testing"
import { MigrationLive } from "../src/database/migrations.ts"
import { VaultLive } from "../src/security/vault.ts"
import {
  GatewayError, Registry, Settings, Telegram, methods, type AdminCommand, type BotRecord, type CredentialKind,
  type Mode, type Policy, type Secret, type Target,
} from "../src/services/contracts.ts"
import { RegistryLive } from "../src/services/registry.ts"

export const actor = "99"
export const secret = (value: string) => Redacted.make(value)
export const syntheticSettings = (filename: string) => Settings.of({
  admins: new Set([actor]),
  controllerToken: secret("555:controller"),
  publicOrigin: "https://example.invalid",
  host: "127.0.0.1",
  port: 0,
  databasePath: filename,
  encryptionKey: secret(Buffer.alloc(32, 7).toString("base64")),
  hmacKey: secret(Buffer.alloc(32, 8).toString("base64")),
})

const stub = (recordVerify: () => void) => Layer.succeed(Telegram, Telegram.of({
  verify: (value) => Effect.sync(() => {
    recordVerify()
    const id = Redacted.value(value).split(":")[0]!
    return { id, username: "test_" + id }
  }),
  send: () => Effect.die("unexpected network request"),
}))

type Dependencies = Registry | SqlClient.SqlClient

export const run = <A, E>(
  program: Effect.Effect<A, E, Dependencies>,
  filename = ":memory:",
  onVerify: () => void = () => {},
  admins: ReadonlySet<string> = new Set([actor]),
) => {
  const db = MigrationLive.pipe(Layer.provideMerge(SqliteClient.layer({ filename, foreignKeys: true })))
  const settings = Layer.succeed(Settings, { ...syntheticSettings(filename), admins })
  const test = RegistryLive.pipe(
    Layer.provideMerge(Layer.mergeAll(db, VaultLive, stub(onVerify))),
    Layer.provide(settings),
  )
  return Effect.runPromise(program.pipe(Effect.provide(test), Effect.provide(TestClock.layer())))
}

export const rejects = Effect.fnUntraced(function* <A>(
  attempt: Effect.Effect<A, GatewayError>,
  kind: GatewayError["kind"] = "Unauthorized",
) {
  const error = yield* Effect.flip(attempt)
  expect(error.kind).toBe(kind)
})

export const policy: Policy = {
  limit: 30,
  destinations: "inherit",
  chats: [],
  methods: methods.filter((method) => method !== "editMessageText"),
}

export const target = ({ id, revision }: Target) => ({ id, revision })

export const request = Effect.fnUntraced(function* (command: AdminCommand) {
  const registry = yield* Registry
  const code = yield* registry.admin(actor, command)
  if (!code) return yield* Effect.die("expected an exchange code")
  return code
})

export const stage = Effect.fnUntraced(function* (mode: Mode, token: Secret, old?: BotRecord) {
  const registry = yield* Registry
  const code = yield* request(old ? { op: "enroll", mode, replace: target(old) } : { op: "enroll", mode })
  yield* registry.enroll(code, token)
  const candidate = (yield* registry.snapshot()).bots.find((bot) => bot.status === "pending")
  if (!candidate) return yield* Effect.die("missing candidate")
  return candidate
})

export const approve = Effect.fnUntraced(function* (mode: Mode, token: Secret, old?: BotRecord) {
  const registry = yield* Registry
  const candidate = yield* stage(mode, token, old)
  yield* registry.admin(actor, { op: "approve", target: target(candidate) })
  const result = (yield* registry.snapshot()).bots.find((bot) => bot.id === (old?.id ?? candidate.id))
  if (!result) return yield* Effect.die("missing approved bot")
  return result
})

export const issue = Effect.fnUntraced(function* (
  kind: CredentialKind, bots: readonly BotRecord[], ttlMs?: number,
) {
  const registry = yield* Registry
  const code = yield* request({
    op: "issue", kind, label: "Example", bots: bots.map(target), policy,
    expiresAt: ttlMs === undefined ? null : (yield* Clock.currentTimeMillis) + ttlMs,
  })
  const value = yield* registry.claim(code)
  const row = (yield* registry.snapshot()).credentials[0]!
  return { value, row }
})
