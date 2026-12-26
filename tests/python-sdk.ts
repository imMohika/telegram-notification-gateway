import { existsSync } from "node:fs"
import { join } from "node:path"
import { Effect } from "effect"
import { clientModes, fixture, provision } from "./http.fixture.ts"

const python = join(import.meta.dir, "..", ".venv",
  process.platform === "win32" ? "Scripts/python.exe" : "bin/python")
if (!existsSync(python)) throw new Error("Install the optional Python SDK test environment as described in README.md")

await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
  const fx = yield* fixture
  const credentials = yield* provision(fx)
  const modes = clientModes(fx, credentials)
  const proc = Bun.spawn([python, join(import.meta.dir, "python-smoke.py")], {
    stdin: Buffer.from(JSON.stringify(modes)), stdout: "inherit", stderr: "inherit",
    signal: AbortSignal.timeout(30_000),
  })
  const result = yield* Effect.promise(() => proc.exited)
  if (result !== 0 || fx.upstream.calls !== 19 || fx.upstream.mismatch ||
    fx.upstream.leakedHeader || fx.upstream.upload !== "python upload") {
    return yield* Effect.die("Python Telegram SDK verification failed")
  }
})))
