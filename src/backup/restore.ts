import { Database } from "bun:sqlite"
import { link, mkdtemp, readdir, rm } from "node:fs/promises"
import { basename, dirname, join, resolve } from "node:path"
import { Clock, Effect, Redacted } from "effect"
import type { Secret } from "../services/contracts.ts"
import { unseal } from "./archive.ts"

function reconcile(path: string, now: number) {
  const db = new Database(path, { readwrite: true, create: false })
  try {
    if (db.query("PRAGMA integrity_check").values()[0]?.[0] !== "ok"
      || db.query("SELECT MAX(migration_id) IN (9, 10) FROM effect_sql_migrations").values()[0]?.[0] !== 1
      || db.query("PRAGMA foreign_key_check").values().length > 0) throw Error("Invalid snapshot")
    db.run("PRAGMA foreign_keys = ON")
    // Publish one self-contained file, including the recovery transaction.
    if (db.query("PRAGMA journal_mode = DELETE").values()[0]?.[0] !== "delete") throw Error("Journal unavailable")
    db.transaction(() => {
      db.run(`UPDATE deliveries SET state = 'unknown', status = NULL, ciphertext = NULL, reserved = 0
        WHERE state IN ('queued', 'sending')`)
      db.run("DELETE FROM exchanges")
      db.run("DELETE FROM candidates")
      db.run("DELETE FROM diagnostic_codes")
      db.run("DELETE FROM diagnostic_results")
      db.run("DELETE FROM telegram_intake_codes")
      db.run("DELETE FROM callback_codes")
      db.run("DELETE FROM callback_channels")
      db.run("UPDATE telegram_intake SET state = 'pending', revision = revision + 1 WHERE state = 'active'")
      db.run("DELETE FROM subscriptions")
      db.run("UPDATE members SET status = 'suspended', revision = revision + 1 WHERE status = 'active'")
      db.run("UPDATE bots SET status = 'disabled', revision = revision + 1, updatedAt = ? WHERE status = 'active'", [now])
      db.run(`UPDATE credentials SET previousFingerprint = NULL, previousUntil = NULL, previousUsed = NULL,
        status = CASE WHEN status = 'active' THEN 'disabled' ELSE status END,
        revision = revision + 1, updatedAt = ?`, [now])
      db.run(`INSERT INTO lockdowns(scope, target, active, revision) VALUES ('gateway', '', 1, 1)
        ON CONFLICT(scope,target) DO UPDATE SET active = 1, revision = revision + 1`)
      db.run("INSERT INTO audit (at,actor,action,target) VALUES (?, 'system', 'restore', 'gateway')", [now])
    }).immediate()
  } finally {
    db.close()
  }
}

export async function restoreSnapshot(source: string, target: string, key: Secret) {
  const destination = resolve(target)
  const directory = dirname(destination)
  const scratch = await mkdtemp(join(directory, ".tng-restore-"))
  try {
    const file = join(scratch, "restored.sqlite")
    await unseal(source, file, key)
    reconcile(file, await Effect.runPromise(Clock.currentTimeMillis))
    const siblings = await readdir(directory)
    if (["-wal", "-shm", "-journal"].some((end) => siblings.includes(basename(destination) + end))) {
      throw Error("Existing journal")
    }
    await link(file, destination)
  } finally {
    await rm(scratch, { recursive: true, force: true })
  }
}

if (import.meta.main) {
  const [, , source, target] = Bun.argv
  try {
    if (!source || !target || !Bun.env.BACKUP_KEY_BASE64) throw Error("Missing arguments")
    await restoreSnapshot(source, target, Redacted.make(Bun.env.BACKUP_KEY_BASE64))
    console.log("Restored under lockdown. Reconcile access and callbacks before enabling traffic.")
  } catch {
    console.error("Restore failed. Check the archive, backup key and unused output path.")
    process.exitCode = 1
  }
}
