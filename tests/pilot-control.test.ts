import { Database } from "bun:sqlite"
import { expect, test } from "bun:test"
import { existsSync, mkdtempSync, rmSync, rmdirSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Effect, Fiber } from "effect"
import { openControl, requestDown, requestTest, type ControlError } from "../src/pilot/control.ts"

const withRoot = async (body: (root: string) => Promise<void>) => {
  const dir = mkdtempSync(join(tmpdir(), "gateway-control-"))
  const root = join(dir, "pilot")
  try {
    await body(root)
  } finally {
    if (existsSync(root)) {
      for (const suffix of ["", "-journal", "-wal", "-shm"]) {
        rmSync(join(root, "control.sqlite" + suffix), { force: true })
      }
      rmdirSync(root)
    }
    rmdirSync(dir)
  }
}

const result = <A, R>(effect: Effect.Effect<A, ControlError, R>) =>
  Effect.match(effect, { onFailure: (error) => error.kind, onSuccess: () => "ok" })

function stored(root: string) {
  const db = new Database(join(root, "control.sqlite"), { readonly: true })
  try {
    return db.query<{ id: string; pid: number; phase: string; stopping: number }, []>(
      "SELECT id, pid, phase, stopping FROM pilot_session",
    ).get()
  } finally {
    db.close()
  }
}

function replace(root: string, pid: number) {
  const db = new Database(join(root, "control.sqlite"))
  const id = crypto.randomUUID()
  try {
    db.run("INSERT OR REPLACE INTO pilot_session VALUES (1, ?, ?, 'requested', 1)", [pid, id])
    return id
  } finally {
    db.close()
  }
}

test("pilot commands do not create a missing session and down works before ready", () =>
  withRoot(async (root) => {
    await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      expect(yield* result(requestTest(root))).toBe("NotRunning")
      expect(yield* result(requestDown(root))).toBe("NotRunning")
      expect(existsSync(root)).toBe(false)
      const control = yield* openControl(root)
      expect(yield* result(openControl(root))).toBe("InUse")
      expect(yield* result(requestTest(root))).toBe("NotReady")
      yield* requestDown(root)
      yield* control.waitForStop.pipe(Effect.timeout("1 second"))
      expect(yield* result(requestTest(root))).toBe("NotRunning")
      yield* requestDown(root)
    })))
    expect(stored(root)).toBeNull()
    expect(await Effect.runPromise(result(requestTest(root)))).toBe("NotRunning")
  }))

test("two terminal commands queue exactly one pilot and a completed run cannot restart", () =>
  withRoot(async (root) => {
    await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const control = yield* openControl(root)
      const test = yield* control.waitForTest.pipe(Effect.forkScoped)
      yield* control.ready
      const results = yield* Effect.all([result(requestTest(root)), result(requestTest(root))], { concurrency: 2 })
      expect(results.sort()).toEqual(["AlreadyRequested", "ok"])
      yield* Fiber.join(test).pipe(Effect.timeout("1 second"))
      yield* control.finished(true)
      expect(stored(root)?.phase).toBe("passed")
      expect(yield* result(control.ready)).toBe("NotReady")
      expect(yield* result(requestTest(root))).toBe("AlreadyRequested")
      yield* requestDown(root)
      yield* control.waitForStop.pipe(Effect.timeout("1 second"))
    })))
    expect(stored(root)).toBeNull()
  }))

test("down interrupts a running pilot without signalling or killing the host", () =>
  withRoot(async (root) => {
    await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const control = yield* openControl(root)
      yield* control.ready
      yield* requestTest(root)
      yield* control.waitForTest.pipe(Effect.timeout("1 second"))
      const stop = yield* control.waitForStop.pipe(Effect.forkScoped)
      yield* requestDown(root)
      yield* Fiber.join(stop).pipe(Effect.timeout("1 second"))
      yield* control.finished(false)
      expect(stored(root)?.phase).toBe("failed")
      expect(stored(root)?.stopping).toBe(1)
      expect(yield* result(requestTest(root))).toBe("NotRunning")
    })))
  }))

test("only a dead owner can be replaced and cleanup cannot release another session", () =>
  withRoot(async (root) => {
    await Effect.runPromise(Effect.scoped(openControl(root)))
    const stale = replace(root, 2147483647)
    expect(await Effect.runPromise(result(requestTest(root)))).toBe("NotRunning")
    expect(await Effect.runPromise(result(requestDown(root)))).toBe("NotRunning")
    const replacement = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const control = yield* openControl(root)
      const state = stored(root)
      expect(state?.id === stale).toBe(false)
      expect(state?.pid).toBe(process.pid)
      expect(state?.phase).toBe("starting")
      expect(state?.stopping).toBe(0)
      const other = replace(root, process.pid)
      expect(yield* result(control.waitForStop)).toBe("NotRunning")
      expect(yield* result(control.ready)).toBe("NotReady")
      expect(yield* result(openControl(root))).toBe("InUse")
      return other
    })))
    expect(stored(root)?.id === replacement).toBe(true)
  }))
