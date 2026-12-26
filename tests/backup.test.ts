import { expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { ConfigProvider, Effect, Layer, Redacted } from "effect"
import { SqlClient } from "effect/sql"
import { TestClock } from "effect/testing"
import { backupIfDue, scheduledBackup } from "../src/backup/archive.ts"
import { restoreSnapshot } from "../src/backup/restore.ts"
import { SettingsLive } from "../src/config.ts"
import { Registry, Settings } from "../src/services/contracts.ts"
import { actor, approve, issue, request, run, secret, syntheticSettings, target } from "./registry.fixture.ts"

const key = (n: number) => secret(Buffer.alloc(32, n).toString("base64"))
const hour = 3_600_000

test("automatic snapshots authenticate, retain only complete archives and restore safely in isolation", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gateway-rehearsal-"))
  try {
    const db = join(dir, "gateway.sqlite")
    const directory = join(dir, "archives")
    const restored = join(dir, "restored.sqlite")
    const backup = { key: key(19), directory, retention: 2, intervalHours: 1 }
    await run(Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      const bot = yield* approve("managed", secret("919:canary_bot"))
      const grant = yield* issue("virtual", [bot])
      const rotation = yield* request({ op: "rotate", target: target(grant.row), overlapMinutes: 1440 })
      yield* (yield* Registry).claim(rotation)
      yield* request({ op: "enroll", mode: "relay" })
      yield* sql`INSERT INTO networks VALUES ('bot', ${bot.id}, '["192.0.2.0/24"]')`
      yield* sql`INSERT INTO members VALUES ('334', 'owner', NULL, 'active', 1)`
      yield* sql`INSERT INTO subscriptions (actor, alerts) VALUES (${actor}, 1)`
      yield* sql`INSERT INTO diagnostic_codes VALUES ('synthetic','99','{}',8888888888888)`
      yield* sql`INSERT INTO diagnostic_results (id,botId,actor,at,summary) VALUES ('result',${bot.id},'99',1,'pending')`
      yield* sql`INSERT INTO telegram_intake (botId, tokenRevision, revision, state, urlKey, secretKey)
        VALUES (${bot.id}, 1, 1, 'active', ${"a".repeat(64)}, ${"b".repeat(64)})`
      yield* sql`INSERT INTO callback_channels VALUES ('ch', ${bot.id}, ${grant.row.id}, 'poll', '{}', NULL)`
      for (const state of ["queued", "sending"]) {
        yield* sql`INSERT INTO deliveries (id, lookup, digest, botId, credentialId, async, state, nextAt,
          deadline, expiresAt, ciphertext, reserved) VALUES (${state}, ${state}, 'digest', ${bot.id},
          ${grant.row.id}, 1, ${state}, 0, 100000000, 100000000, 'encrypted', 10)`
      }
      const save = backupIfDue(db, backup)
      expect(yield* save).toBeTrue()
      const abandoned = mkdtempSync(join(dir, ".tng-snapshot-" + createHash("sha256").update(db).digest("hex").slice(0, 16) + "-"))
      writeFileSync(join(abandoned, "snapshot.sqlite"), "")
      const partial = "." + readdirSync(directory)[0]! + ".partial"
      writeFileSync(join(directory, partial), "")
      expect(yield* save).toBeFalse()
      expect(readdirSync(directory)).not.toContain(partial)
      writeFileSync(join(directory, "unrelated.tng"), "")
      for (let n = 0; n < 2; n++) {
        yield* TestClock.adjust(hour)
        expect(yield* save).toBeTrue()
      }
      expect(yield* sql`SELECT 1 FROM callback_channels`).toHaveLength(1)
    }), db)
    const files = readdirSync(directory).sort()
    expect(files).toHaveLength(3)
    expect(files[2]).toBe("unrelated.tng")
    expect(files[0]!.startsWith("tng-0000000003600000-")).toBeTrue()
    const source = join(directory, files[1]!)
    const archive = readFileSync(source)
    expect(statSync(source).mode & 0o777).toBe(0o600)
    for (const canary of ["canary_bot", "SQLite format 3", "192.0.2.0", "test_919", Redacted.value(backup.key)]) {
      expect(archive.includes(canary)).toBeFalse()
    }
    const tampered = join(directory, "broken")
    archive[archive.length - 1] = archive[archive.length - 1]! ^ 1
    writeFileSync(tampered, archive)
    for (const [file, value] of [[tampered, backup.key], [source, key(43)]] as const) {
      expect(await restoreSnapshot(file, restored, value).then(() => true, () => false)).toBeFalse()
    }
    expect(readdirSync(dir).some((entry) => entry.includes("restor") || entry.includes("snapshot"))).toBeFalse()
    await restoreSnapshot(source, restored, backup.key)
    expect(await restoreSnapshot(source, restored, backup.key).then(() => true, () => false)).toBeFalse()
    expect(statSync(restored).mode & 0o777).toBe(0o600)
    await run(Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      const registry = yield* Registry
      expect((yield* registry.lockdown(actor, "gateway", "")).active).toBeTrue()
      expect((yield* registry.audits(0, 1))[0]?.action).toBe("restore")
      expect(yield* sql`SELECT 1 FROM deliveries WHERE state = 'unknown' AND ciphertext IS NULL`).toHaveLength(2)
      expect(yield* sql`SELECT 1 FROM callback_channels`).toBeEmpty()
      expect(yield* sql`SELECT 1 FROM exchanges`).toBeEmpty()
      expect(yield* sql`SELECT 1 FROM diagnostic_results UNION ALL SELECT 1 FROM diagnostic_codes`).toBeEmpty()
      expect(yield* sql`SELECT 1 FROM subscriptions`).toBeEmpty()
      expect(yield* sql`SELECT state FROM telegram_intake`).toEqual([{ state: "pending" }])
      expect(yield* sql`SELECT status FROM members`).toEqual([{ status: "suspended" }])
      expect(yield* sql`SELECT status FROM bots`).toEqual([{ status: "disabled" }])
      expect(yield* sql`SELECT status, previousFingerprint IS NULL AS retired FROM credentials`)
        .toEqual([{ status: "disabled", retired: 1 }])
      expect(yield* sql`SELECT cidrs FROM networks`).toEqual([{ cidrs: '["192.0.2.0/24"]' }])
    }), restored)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}, 15_000)

test("scheduled backup failures emit a sanitized incident and leave the gateway usable", () =>
  run(Effect.gen(function* () {
    const dir = mkdtempSync(join(tmpdir(), "backup-failure-"))
    try {
      const backup = { key: key(2), directory: dir, intervalHours: 1, retention: 3 }
      yield* scheduledBackup.pipe(Effect.provideService(Settings, {
        ...syntheticSettings(join(dir, "missing.sqlite")), backup,
      }))
      expect(readdirSync(dir)).toBeEmpty()
      const sql = yield* SqlClient.SqlClient
      expect(yield* sql`SELECT kind FROM incidents`).toEqual([{ kind: "backup_failed" }])
      yield* (yield* Registry).ready()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })))

test("backup and metrics settings reject partial, shared, short or unbounded values", async () => {
  const values = {
    ADMIN_USER_IDS: actor,
    CONTROLLER_BOT_TOKEN: "99:synthetic",
    PUBLIC_ORIGIN: "https://example.invalid",
    TOKEN_HMAC_KEY_BASE64: Redacted.value(key(1)),
    BOT_ENCRYPTION_KEY_BASE64: Redacted.value(key(2)),
    BACKUP_DIRECTORY: "/data/archive",
    BACKUP_KEY_BASE64: Redacted.value(key(3)),
    METRICS_TOKEN: "M".repeat(44),
  }
  const read = (overrides: Record<string, string>) => Effect.runPromise(Effect.service(Settings).pipe(
    Effect.provide(SettingsLive.pipe(Layer.provide(ConfigProvider.layer(ConfigProvider.fromUnknown({ ...values, ...overrides }))))),
    Effect.result,
  ))
  const ok = await read({})
  expect(ok._tag).toBe("Success")
  expect(JSON.stringify(ok).includes(values.METRICS_TOKEN)).toBeFalse()
  for (const overrides of [
    { METRICS_TOKEN: "short" }, { METRICS_TOKEN: values.BACKUP_KEY_BASE64 }, { BACKUP_KEY_BASE64: "" },
    { BACKUP_DIRECTORY: "" }, { BACKUP_KEY_BASE64: values.TOKEN_HMAC_KEY_BASE64 },
    { BACKUP_RETENTION: "0" }, { BACKUP_INTERVAL_HOURS: "999" },
  ]) expect((await read(overrides))._tag).toBe("Failure")
})
