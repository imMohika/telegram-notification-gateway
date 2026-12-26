import { Database } from "bun:sqlite"
import { parentPort, workerData } from "node:worker_threads"

// SQLite's VACUUM and integrity check are synchronous in Bun. Run them on a
// separate connection and thread so a large snapshot cannot stall Telegram.
function snapshot() {
  const { database, destination } = workerData as { database: string; destination: string }
  const source = new Database(database, { readonly: true })
  try {
    source.run("PRAGMA busy_timeout = 1000")
    source.query("VACUUM INTO ?").run(destination)
  } finally {
    source.close()
  }
  const copy = new Database(destination, { readonly: true })
  try {
    return copy.query("PRAGMA integrity_check").values()[0]?.[0] === "ok"
      && copy.query("SELECT MAX(migration_id) FROM effect_sql_migrations").values()[0]?.[0] === 10
  } finally {
    copy.close()
  }
}

try {
  parentPort?.postMessage(snapshot())
} catch {
  parentPort?.postMessage(false)
}
