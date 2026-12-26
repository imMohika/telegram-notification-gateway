import { expect, test } from "bun:test"
import { join } from "node:path"
import { BunServices } from "@effect/platform-bun"
import { Deferred, Effect, Fiber, FileSystem, Layer, Redacted } from "effect"
import { FetchHttpClient } from "effect/http"
import { requestDown } from "../src/pilot/control.ts"
import { Pairing, PilotError } from "../src/pilot/pairing.ts"
import { pilot } from "../src/pilot/run.ts"
import { ScenarioClientLive } from "../src/pilot/scenarios.ts"
import { Tunnels } from "../src/pilot/tunnels.ts"

test("down during pairing releases the tunnels and writes a sanitized incomplete report", () =>
  Effect.runPromise(Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "tng-supervisor-test-" })
    const waiting = yield* Deferred.make<void>()
    let released = false
    const tunnels = Layer.succeed(Tunnels, {
      open: () => Effect.acquireRelease(
        Effect.succeed({
          gatewayOrigin: "https://private-canary.invalid",
          receiverOrigin: "https://receiver-canary.invalid",
          attach: () => Effect.die("unexpected attach"),
          awaitFailure: Effect.never,
        }),
        () => Effect.sync(() => { released = true }),
      ),
    })
    const pairing = Layer.succeed(Pairing, {
      menu: () => Effect.die("unexpected menu"),
      pair: () => Deferred.succeed(waiting, undefined).pipe(Effect.andThen(Effect.never)),
      disconnected: () => Effect.die("unexpected cleanup"),
    })
    const secrets = {
      controller: Redacted.make("1:canary"), managed: Redacted.make("2:canary"), relay: Redacted.make("3:canary"),
    }
    const fiber = yield* pilot(root, secrets, false).pipe(
      Effect.provide([pairing, tunnels, ScenarioClientLive, FetchHttpClient.layer]),
      Effect.flip, Effect.forkScoped,
    )
    yield* Deferred.await(waiting)
    yield* requestDown(root)
    const error = yield* Fiber.join(fiber)
    expect(error instanceof PilotError && error.kind === "Cancelled").toBe(true)
    expect(released).toBe(true)
    const text = yield* fs.readFileString(join(root, "report.json"))
    expect(text).not.toContain("canary")
    expect(JSON.parse(text)).toMatchObject({
      completed: false, scenariosPassed: false, hooks: {}, cleanupVerified: true, steps: [],
    })
    expect((yield* Effect.flip(requestDown(root))).kind).toBe("NotRunning")
  }).pipe(Effect.scoped, Effect.provide(BunServices.layer))))
