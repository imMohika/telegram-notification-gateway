import { mkdir, stat } from "node:fs/promises"
import { join } from "node:path"
import { SqliteClient } from "@effect/sql-sqlite-bun"
import { Effect, Schema, type Scope } from "effect"
import { Reactivity } from "effect/reactivity"
import type { SqlClient } from "effect/sql"
import type { SqlError } from "effect/sql/SqlError"

export class ControlError extends Schema.TaggedError<ControlError>()("ControlError", {
  kind: Schema.Literals(["InUse", "NotRunning", "NotReady", "AlreadyRequested", "Unavailable"]),
}) {}

type Command = Effect.Effect<void, ControlError>
export interface PilotControl {
  readonly ready: Command
  readonly waitForTest: Command
  readonly waitForStop: Command
  readonly finished: (ok: boolean) => Command
}

const fail = (kind: ControlError["kind"]) => new ControlError({ kind })
const clean = <A, R>(effect: Effect.Effect<A, ControlError | SqlError | Schema.SchemaError, R>) =>
  Effect.mapError(effect, (error) => error._tag === "ControlError" ? error : fail("Unavailable"))
const hasCode = (error: unknown, code: string) =>
  error instanceof Error && "code" in error && error.code === code

const Session = Schema.Struct({
  pid: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 2147483647 })),
  id: Schema.String.check(Schema.isUUID(4)),
  phase: Schema.Literals(["starting", "ready", "requested", "passed", "failed"]),
  stopping: Schema.Literals([0, 1]),
})
const decode = Schema.decodeUnknownEffect(Session)

// Signal zero probes for a process. It never stops it. A reused or inaccessible
// live PID conservatively blocks takeover. Only ESRCH means the owner is gone.
function live(pid: number) {
  return Effect.try({
    try: () => process.kill(pid, 0),
    catch: (error) => error,
  }).pipe(Effect.catch((error) => hasCode(error, "ESRCH") ? Effect.succeed(false)
    : hasCode(error, "EPERM") ? Effect.succeed(true) : Effect.fail(fail("Unavailable"))))
}

const database = Effect.fnUntraced(function* (root: string, create: boolean) {
  const filename = join(root, "control.sqlite")
  yield* Effect.tryPromise({
    try: async () => {
      if (create) await mkdir(root, { recursive: true, mode: 0o700 })
      else await stat(filename)
    },
    catch: (error) => fail(!create && hasCode(error, "ENOENT") ? "NotRunning" : "Unavailable"),
  })
  return yield* SqliteClient.make({ filename, create, disableWAL: true, busyTimeout: "1 second" })
    .pipe(Effect.provide(Reactivity.layer))
}, clean)

const read = Effect.fnUntraced(function* (sql: SqlClient.SqlClient) {
  const [row] = yield* sql`SELECT pid, id, phase, stopping FROM pilot_session WHERE singleton = 1`
  return row ? yield* decode(row) : null
}, clean)

// The transaction holds the writer lock across the PID check and replacement.
// Concurrent starts cannot both reclaim a stale session. Commands never target
// a process directly, and every ownership change gets a new random identifier.
export const openControl = Effect.fn("pilot.control.open")(function* (
  root: string,
): Effect.fn.Return<PilotControl, ControlError, Scope.Scope> {
  const sql = yield* database(root, true)
  const id = crypto.randomUUID()
  const claim = Effect.gen(function* () {
    yield* sql`CREATE TABLE IF NOT EXISTS pilot_session (
      singleton INTEGER PRIMARY KEY CHECK (singleton = 1), pid INTEGER NOT NULL, id TEXT NOT NULL,
      phase TEXT NOT NULL, stopping INTEGER NOT NULL CHECK (stopping IN (0, 1))
    ) STRICT`
    const previous = yield* read(sql)
    if (previous && (yield* live(previous.pid))) return yield* fail("InUse")
    yield* sql`INSERT OR REPLACE INTO pilot_session VALUES (1, ${process.pid}, ${id}, 'starting', 0)`
  }).pipe(sql.withTransaction, clean)
  yield* Effect.acquireRelease(claim, () => sql`DELETE FROM pilot_session WHERE id = ${id}`.pipe(
    Effect.catch(() => Effect.logWarning("Pilot session lock cleanup failed.")), Effect.asVoid,
  ))

  const wait = (condition: (state: typeof Session.Type) => boolean): Command => Effect.gen(function* () {
    while (true) {
      const state = yield* read(sql)
      if (state?.id !== id) return yield* fail("NotRunning")
      if (condition(state)) return
      yield* Effect.sleep("100 millis")
    }
  })
  const advance = (phase: "ready" | "passed" | "failed"): Command => Effect.gen(function* () {
    const before = phase === "ready" ? "starting" : "requested"
    const [updated] = yield* sql`UPDATE pilot_session SET phase = ${phase}
      WHERE id = ${id} AND phase = ${before} RETURNING 1`
    if (!updated) return yield* fail("NotReady")
  }).pipe(clean)
  return {
    ready: advance("ready"),
    waitForTest: wait((state) => !state.stopping && state.phase === "requested"),
    waitForStop: wait((state) => state.stopping === 1),
    finished: (ok) => advance(ok ? "passed" : "failed"),
  }
})

const request = Effect.fn("pilot.control.request")(function* (root: string, action: "test" | "down") {
  const sql = yield* database(root, false)
  yield* Effect.gen(function* () {
    const state = yield* read(sql)
    if (!state || !(yield* live(state.pid))) return yield* fail("NotRunning")
    if (action === "down") {
      yield* sql`UPDATE pilot_session SET stopping = 1 WHERE id = ${state.id}`
      return
    }
    if (state.stopping) return yield* fail("NotRunning")
    if (state.phase === "starting") return yield* fail("NotReady")
    if (state.phase !== "ready") return yield* fail("AlreadyRequested")
    yield* sql`UPDATE pilot_session SET phase = 'requested' WHERE id = ${state.id}`
  }).pipe(sql.withTransaction, clean)
}, Effect.scoped)

export const requestTest = (root: string): Command => request(root, "test")
export const requestDown = (root: string): Command => request(root, "down")
