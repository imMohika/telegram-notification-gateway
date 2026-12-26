import { records } from "../src/database/records.ts"
import { membership } from "../src/services/members.ts"
import { expect, test } from "bun:test"
import { mkdtempSync, readFileSync, rmSync, rmdirSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { SqliteClient, SqliteMigrator } from "@effect/sql-sqlite-bun"
import { Effect, Exit, Redacted } from "effect"
import { SqlClient } from "effect/sql"
import { activityMigration } from "../src/database/activity-migration.ts"
import { MigrationLive } from "../src/database/migrations.ts"
import { registryMigration } from "../src/database/registry-migration.ts"
import { Registry } from "../src/services/contracts.ts"
import { actor, approve, issue, rejects, request, run, secret, syntheticSettings, target } from "./registry.fixture.ts"

const withFiles = async (body: (filename: string, copy: string) => Promise<void>) => {
  const dir = mkdtempSync(join(tmpdir(), "gateway-registry-"))
  const filename = join(dir, "live.sqlite")
  const copy = join(dir, "backup.sqlite")
  try {
    await body(filename, copy)
  } finally {
    for (const file of [filename, copy]) {
      for (const suffix of ["", "-wal", "-shm"]) rmSync(file + suffix, { force: true })
    }
    rmdirSync(dir)
  }
}

test("migrations upgrade a previous schema, preserve its rows and run once per version", () =>
  withFiles(async (file) => {
    await Effect.runPromise(Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      yield* SqliteMigrator.run({ loader: SqliteMigrator.fromRecord({
        "0001_registry": registryMigration, "0002_activity": activityMigration,
      }) })
      yield* sql`INSERT INTO activity (requestId, at, outcome, status, durationMs)
        VALUES ('retained', 101, 'denied', 401, 2)`
      yield* sql`INSERT INTO exchanges (id, fingerprint, purpose, actor, intent, expiresAt)
        VALUES ('fixture', 'unused', 'enroll', '99', '{}', 55)`
    }).pipe(Effect.provide(SqliteClient.layer({ filename: file, foreignKeys: true }))))
    for (let startup = 0; startup < 2; startup++) {
      await run(Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient
        yield* (yield* Registry).ready()
        expect(yield* sql`PRAGMA foreign_keys`).toEqual([{ foreign_keys: 1 }])
        expect(yield* sql`PRAGMA journal_mode`).toEqual([{ journal_mode: "wal" }])
        expect(yield* sql`SELECT requestId FROM activity`).toEqual([{ requestId: "retained" }])
        expect(yield* sql`SELECT id FROM exchanges`).toEqual([{ id: "fixture" }])
        expect(yield* sql`SELECT migration_id FROM effect_sql_migrations ORDER BY migration_id`)
          .toEqual([{ migration_id: 1 }, { migration_id: 2 }, { migration_id: 3 }, { migration_id: 4 }, { migration_id: 5 }, { migration_id: 6 }, { migration_id: 7 }, { migration_id: 8 }, { migration_id: 9 }, { migration_id: 10 }])
      }), file)
    }
  }))

test("snapshot and restore protect secrets, preserve pending rotation and enforce persisted revocation", () =>
  withFiles(async (file, copy) => {
    const original = secret("881:managed_canary")
    const relay = secret("882:relay_canary")
    const { virtual, key, code } = await run(Effect.gen(function* () {
      const db = yield* SqlClient.SqlClient
      const bot = yield* approve("managed", original)
      const relayBot = yield* approve("relay", relay)
      const virtual = yield* issue("virtual", [bot])
      const key = yield* issue("relay", [relayBot])
      const code = yield* request({ op: "rotate", target: target(virtual.row) })
      yield* db`VACUUM INTO ${copy}`
      return { virtual, key, code }
    }), file)
    for (const db of [file, copy]) {
      const snapshot = readFileSync(db)
      for (const canary of [original, relay, virtual.value, key.value, code]) {
        expect(snapshot.includes(Redacted.value(canary))).toBe(false)
      }
    }
    const rotated = await run(Effect.gen(function* () {
      const reg = yield* Registry
      const access = yield* reg.authenticate({ token: virtual.value, key: null }, "getMe")
      expect(Redacted.value(access.token) === Redacted.value(original)).toBe(true)
      const rotated = yield* reg.claim(code)
      yield* reg.admin(actor, { op: "revoke", target: target(key.row) })
      return rotated
    }), copy)
    await run(Effect.gen(function* () {
      const reg = yield* Registry
      yield* rejects(reg.authenticate({ token: relay, key: key.value }, "getMe"))
      yield* rejects(reg.authenticate({ token: virtual.value, key: null }, "getMe"))
      yield* rejects(reg.claim(code))
      yield* reg.authenticate({ token: rotated, key: null }, "getMe")
    }), copy)
  }))

test("foreign keys, binding type and virtual credential cardinality hold at the database boundary", () =>
  run(Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    const one = yield* approve("managed", secret("201:first"))
    const two = yield* approve("managed", secret("202:second"))
    const relay = yield* approve("relay", secret("203:relay"))
    const virtual = yield* issue("virtual", [one])
    const key = yield* issue("relay", [relay])
    for (const [id, botId] of [[virtual.row.id, two.id], [key.row.id, one.id], [key.row.id, "missing"]] as const) {
      const result = yield* Effect.exit(sql`INSERT INTO bindings (credentialId, botId) VALUES (${id}, ${botId})`)
      expect(Exit.isFailure(result)).toBe(true)
    }
    expect(yield* sql`SELECT count(*) AS count FROM bindings`).toEqual([{ count: 2 }])
  })))

test("removing an administrator on restart invalidates their pending enrollment and claim", () =>
  withFiles(async (file) => {
    const { enrollment, claim } = await run(Effect.gen(function* () {
      const bot = yield* approve("managed", secret("777:unchanged"))
      const enrollment = yield* request({ op: "enroll", mode: "relay" })
      const claim = yield* request({
        op: "issue", label: "revoked issuer", kind: "virtual", policy: bot.policy,
        expiresAt: null, bots: [target(bot)],
      })
      return { enrollment, claim }
    }), file)
    let verifications = 0
    await run(Effect.gen(function* () {
      const reg = yield* Registry
      yield* rejects(reg.claim(claim))
      yield* rejects(reg.enroll(enrollment, secret("778:new")))
      yield* rejects(reg.admin(actor, { op: "enroll", mode: "relay" }), "Forbidden")
      expect((yield* reg.snapshot()).credentials).toHaveLength(0)
    }), file, () => { verifications++ }, new Set(["12345"]))
    expect(verifications).toBe(0)
  }))


test("a failed migration rolls back schema changes and does not mark any version complete", () =>
  Effect.runPromise(Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    // An unexpected pre-existing table conflicts with the second migration.
    yield* sql`CREATE TABLE activity (sentinel INTEGER)`
    const result = yield* Effect.exit(Effect.void.pipe(Effect.provide(MigrationLive)))
    expect(Exit.isFailure(result)).toBe(true)
    expect(yield* sql`SELECT migration_id FROM effect_sql_migrations`).toBeEmpty()
    expect(yield* sql`SELECT name FROM sqlite_schema WHERE name = 'bots'`).toBeEmpty()
    yield* sql`DROP TABLE activity`
    yield* Effect.void.pipe(Effect.provide(MigrationLive))
    expect(yield* sql`SELECT migration_id FROM effect_sql_migrations`).toHaveLength(10)
  }).pipe(Effect.provide(SqliteClient.layer({ filename: ":memory:", foreignKeys: true })))))

test("editable members survive restart until a deployment override permanently retires the grant", () =>
  withFiles(async (file) => {
    await run(Effect.gen(function* () {
      const members = membership(yield* records, syntheticSettings(file))
      yield* members.change(actor, { id: "72", revision: 0, botIds: null, role: "owner", status: "active" })
    }), file)
    await run(Effect.gen(function* () {
      const registry = yield* Registry
      expect((yield* registry.member("72"))?.revision).toBe(1)
      yield* registry.admin("72", { op: "enroll", mode: "relay" })
    }), file)
    await run(Effect.gen(function* () {
      const registry = yield* Registry
      expect((yield* registry.member("72"))?.revision).toBe(0)
      expect((yield* registry.audits(0, 1))[0]?.actor).toBe("system")
    }), file, () => {}, new Set([actor, "72"]))
    await run(Effect.gen(function* () {
      const registry = yield* Registry
      expect(yield* registry.member("72")).toBeUndefined()
      expect((yield* registry.member(actor))?.role).toBe("owner")
      const sql = yield* SqlClient.SqlClient
      expect(yield* sql`SELECT id FROM exchanges`).toBeEmpty()
    }), file)
  }))
