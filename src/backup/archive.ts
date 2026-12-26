import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from "node:crypto"
import { createReadStream, createWriteStream } from "node:fs"
import { link, mkdir, mkdtemp, open, readdir, rm, rmdir } from "node:fs/promises"
import { dirname, join, resolve } from "node:path"
import { pipeline } from "node:stream/promises"
import { Worker } from "node:worker_threads"
import { Clock, Effect, Layer, Redacted, Schedule, Schema } from "effect"
import { SqlClient } from "effect/sql"
import { Settings, type Secret } from "../services/contracts.ts"
import { incident } from "../services/incidents.ts"

const magic = Buffer.from("TNG-BACKUP-1\n")
const nonceSize = 12
const tagSize = 16
const headerSize = magic.length + nonceSize
const completed = /^tng-(\d{16})-[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}\.tng$/
type Options = NonNullable<Settings["Service"]["backup"]>

export class BackupFailure extends Schema.TaggedError<BackupFailure>()("BackupFailure", {
  stage: Schema.Literals(["directory", "snapshot", "encrypt", "publish", "retention", "cleanup"]),
}) {}

async function snapshot(database: string, destination: string) {
  const worker = new Worker(new URL("./snapshot.ts", import.meta.url), {
    workerData: { database, destination },
  })
  try {
    await new Promise<void>((success, fail) => {
      worker.once("error", () => fail())
      worker.once("exit", () => fail())
      worker.once("message", (ok) => ok === true ? success() : fail())
    })
  } finally {
    await worker.terminate()
  }
}

function keyBytes(secret: Secret) {
  const key = Buffer.from(Redacted.value(secret), "base64")
  if (key.length !== 32 || key.toString("base64") !== Redacted.value(secret)) throw Error("Invalid key")
  return key
}

async function seal(source: string, output: string, secret: Secret) {
  const nonce = randomBytes(nonceSize)
  const key = keyBytes(secret)
  try {
    const cipher = createCipheriv("aes-256-gcm", key, nonce)
    cipher.setAAD(magic)
    const file = await open(output, "ax", 0o600)
    try {
      await file.writeFile(Buffer.concat([magic, nonce]))
      await pipeline(createReadStream(source), cipher, createWriteStream(output, { flags: "a" }))
      await file.appendFile(cipher.getAuthTag())
      await file.sync()
    } finally {
      await file.close()
    }
  } finally {
    key.fill(0)
  }
}

// The destination is exclusively created inside the restore's private staging
// directory. Never open it as SQLite or publish it until GCM authenticates.
export async function unseal(source: string, destination: string, secret: Secret) {
  const key = keyBytes(secret)
  const file = await open(source, "r").catch((error) => {
    key.fill(0)
    throw error
  })
  try {
    const { size } = await file.stat()
    if (size <= headerSize + tagSize) throw Error("Truncated snapshot")
    const header = Buffer.alloc(headerSize)
    const tag = Buffer.alloc(tagSize)
    const first = await file.read(header, 0, header.length, 0)
    const last = await file.read(tag, 0, tag.length, size - tag.length)
    if (first.bytesRead !== header.length || last.bytesRead !== tag.length) throw Error("Incomplete archive")
    if (!header.subarray(0, magic.length).equals(magic)) throw Error("Unsupported archive")
    const decipher = createDecipheriv("aes-256-gcm", key, header.subarray(magic.length))
    decipher.setAAD(magic)
    decipher.setAuthTag(tag)
    await pipeline(
      createReadStream(source, { fd: file.fd, autoClose: false, start: headerSize, end: size - tagSize - 1 }),
      decipher, createWriteStream(destination, { flags: "wx", mode: 0o600 }),
    )
  } finally {
    key.fill(0)
    await file.close()
  }
}

// One process per database. Recover private staging files after a hard stop
// without deleting unknown files, symlinks or another database's snapshots.
async function prepareScratch(database: string) {
  const directory = dirname(resolve(database))
  const prefix = ".tng-snapshot-" + createHash("sha256").update(resolve(database)).digest("hex").slice(0, 16) + "-"
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (!entry.isDirectory() || !entry.name.startsWith(prefix) || !/^[a-zA-Z0-9]{6}$/.test(entry.name.slice(prefix.length))) continue
    const path = join(directory, entry.name)
    for (const item of await readdir(path, { withFileTypes: true })) {
      if (item.isFile() && /^snapshot\.sqlite(?:-journal|-wal|-shm)?$/.test(item.name)) await rm(join(path, item.name))
    }
    if (!(await readdir(path)).length) await rmdir(path)
  }
  return join(directory, prefix)
}

async function backup(database: string, options: Options, now: number) {
  let stage: BackupFailure["stage"] = "directory"
  try {
    const directory = resolve(options.directory)
    await mkdir(directory, { recursive: true, mode: 0o700 })
    const prefix = await prepareScratch(database)
    const contents = await readdir(directory, { withFileTypes: true })
    for (const { name } of contents.filter((entry) => entry.isFile())) {
      if (name.startsWith(".") && name.endsWith(".partial") && completed.test(name.slice(1, -8))) {
        await rm(join(directory, name))
      }
    }
    const previous = contents
      .filter((entry) => entry.isFile() && completed.test(entry.name)).map((entry) => entry.name).sort().reverse()
    const latest = previous[0] && Number(completed.exec(previous[0])![1])
    if (typeof latest === "number" && latest <= now && now - latest < options.intervalHours * 3_600_000) return false
    const name = "tng-" + String(now).padStart(16, "0") + "-" + randomUUID() + ".tng"
    const temporary = join(directory, "." + name + ".partial")
    const scratch = await mkdtemp(prefix)
    try {
      stage = "snapshot"
      const copy = join(scratch, "snapshot.sqlite")
      await snapshot(resolve(database), copy)
      stage = "encrypt"
      await seal(copy, temporary, options.key)
      stage = "publish"
      await link(temporary, join(directory, name))
      const parent = await open(directory, "r")
      try {
        await parent.sync()
      } finally {
        await parent.close()
      }
      stage = "retention"
      for (const expired of previous.slice(options.retention - 1)) await rm(join(directory, expired))
      return true
    } finally {
      try {
        await rm(scratch, { recursive: true, force: true })
        await rm(temporary, { force: true })
      } catch {
        stage = "cleanup"
        throw Error("Cleanup failed")
      }
    }
  } catch {
    throw new BackupFailure({ stage })
  }
}

export const backupIfDue = Effect.fn("Backup.run")(function* (database: string, options: Options) {
  const now = yield* Clock.currentTimeMillis
  return yield* Effect.tryPromise({
    try: () => backup(database, options, now),
    catch: (error) => error instanceof BackupFailure ? error : new BackupFailure({ stage: "snapshot" }),
  })
})

export const scheduledBackup = Effect.gen(function* () {
  const { databasePath, backup } = yield* Settings
  if (!backup) return
  const sql = yield* SqlClient.SqlClient
  yield* backupIfDue(databasePath, backup).pipe(
    Effect.tap((saved) => saved ? Effect.logInfo("Encrypted gateway backup complete") : Effect.void),
    Effect.catch((error) => incident(sql, "backup_failed", null, null, error.stage)),
  )
})

export const BackupLive = Layer.effectDiscard(Effect.gen(function* () {
  if (!(yield* Settings).backup) return
  yield* scheduledBackup.pipe(Effect.repeat(Schedule.spaced("1 hour")), Effect.forkScoped)
}))
