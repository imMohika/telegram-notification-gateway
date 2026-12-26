import { randomBytes } from "node:crypto"
import { join } from "node:path"
import { Cause, Clock, Console, Effect, Exit, FileSystem, Layer, Option, Redacted } from "effect"
import { HttpServer } from "effect/http"
import { PushWorkerLive } from "../inbound/push.ts"
import { HttpLive, ServicesLive } from "../runtime.ts"
import { Settings, type Secret } from "../services/contracts.ts"
import { sendNotices } from "../services/notices.ts"
import { openControl, type PilotControl } from "./control.ts"
import { startController } from "./menu.ts"
import { fail, Pairing, type Tokens } from "./pairing.ts"
import { probe } from "./probe.ts"
import { provision, type ConnectionStatus, type Sender } from "./provision.ts"
import { PilotReceiver, pilotReceiverLive } from "./receiver.ts"
import { runScenarios, type ScenarioEvent } from "./scenarios.ts"
import { Tunnels, type TunnelSession } from "./tunnels.ts"

const key = () => Redacted.make(randomBytes(32).toString("base64"))
const location = (root: string) => Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const name = process.platform === "win32" ? "cloudflared.exe" : "cloudflared"
  const path = join(root, name)
  return (yield* fs.exists(path)) ? path : name
})

export const preflight = Effect.fn("pilot.preflight")(function* (root: string) {
  yield* openControl(root)
  yield* Console.log("Checking two temporary tunnels with empty requests.")
  const session = yield* (yield* Tunnels).open({ executable: yield* location(root) })
  yield* probe(session, false).pipe(Effect.raceFirst(session.awaitFailure))
  yield* Console.log("Both public routes reached the closed filters. Unrelated paths returned 404.")
}, Effect.scoped)

function report() {
  const steps: Omit<ScenarioEvent, "label">[] = []
  const hooks: Partial<Record<Sender, Parameters<ConnectionStatus>[1]>> = {}
  let passed = false
  const record: ConnectionStatus = (bot, status) => Effect.gen(function* () {
    hooks[bot] = status
    yield* Console.log(bot + " webhook " + status)
  })
  const progress = ({ step, phase, label, elapsedMs }: ScenarioEvent) => Effect.gen(function* () {
    if (phase === "started") yield* Console.log(step + "  " + label)
    else steps.push({ step, phase, ...(elapsedMs !== undefined && { elapsedMs }) })
  })
  return {
    progress, record, pass: Effect.sync(() => { passed = true }),
    snapshot: () => ({
      scenariosPassed: passed, steps, hooks,
      cleanupVerified: Object.values(hooks).every((value) => value === "disconnected"),
    }),
  }
}

const isolated = (controllerToken: Secret, actor: string, databasePath: string, publicOrigin: string) =>
  Layer.succeed(Settings, {
    controllerToken, admins: new Set([actor]), publicOrigin, host: "127.0.0.1", port: 0,
    databasePath, encryptionKey: key(), hmacKey: key(),
  })

export const menuPilot = Effect.fn("pilot.menu")(function* (root: string, controller: Secret) {
  const control = yield* openControl(root)
  const check = Effect.gen(function* () {
    const owner = yield* (yield* Pairing).menu(controller, (line) => Console.log(line))
    const directory = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped({ prefix: "tng-pilot-" })
    const settings = isolated(controller, owner.userId, join(directory, "gateway.sqlite"), "https://pilot.invalid")
    yield* Effect.gen(function* () {
      const navigation = yield* startController(owner)
      yield* Console.log("Open Settings in the private controller chat. On first use, open How it works first. Tap Back to return home.")
      yield* navigation.pipe(Effect.timeoutOrElse({ duration: "5 minutes", orElse: () => Effect.fail(fail("Expired")) }))
      yield* Console.log("Private navigation passed. Telegram confirmed Settings and the return to Home.")
    }).pipe(Effect.scoped, Effect.provide(ServicesLive.pipe(Layer.provideMerge(settings))))
  })
  yield* check.pipe(Effect.raceFirst(control.waitForStop.pipe(Effect.andThen(Effect.fail(fail("Cancelled"))))))
}, Effect.scoped)

const run = Effect.fn("pilot.session")(function* (
  tokens: Tokens, control: PilotControl, session: TunnelSession, log: ReturnType<typeof report>, manual: boolean,
) {
  const fs = yield* FileSystem.FileSystem
  const pairing = yield* Pairing
  const pair = yield* pairing.pair(tokens, (line) => Console.log(line))
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: "tng-pilot-" })
  const settings = isolated(tokens.controller, pair.userId, join(directory, "gateway.sqlite"), session.gatewayOrigin)
  const live = Layer.mergeAll(HttpLive, PushWorkerLive).pipe(
    Layer.provideMerge(ServicesLive), Layer.provideMerge(settings),
    Layer.merge(pilotReceiverLive(join(directory, "receiver.sqlite"))),
  )
  yield* Effect.gen(function* () {
    const address = (yield* HttpServer.HttpServer).address
    if (address._tag !== "InetAddressV4") return yield* fail("Provision")
    const port = address.port
    const receiverPort = (yield* PilotReceiver).port
    yield* session.attach({ gatewayPort: port, receiverPort })
    yield* Console.log("Checking that both public routes reject unsigned requests.")
    yield* probe(session, true)
    yield* Console.log("Configuring group restrictions and callbacks.")
    const credentials = yield* provision(tokens, pair, session.receiverOrigin, log.record)
    yield* startController(pair)
    yield* Console.log("Ready. Check the private controller menu. Leave settings unchanged.")
    if (manual) {
      yield* control.ready
      yield* Console.log("Run bun run pilot test in a second terminal to begin.")
      yield* control.waitForTest
    }
    const scenarios = runScenarios({ userId: pair.userId, chatId: pair.chatId, port, ...credentials, progress: log.progress })
    yield* scenarios.pipe(Effect.onExit((exit) => manual
      ? control.finished(Exit.isSuccess(exit)).pipe(Effect.ignore) : Effect.void))
    yield* log.pass
    yield* sendNotices
    yield* Console.log("Scenarios passed. Check the group and the controller’s private expiry notice.")
    if (manual) {
      yield* Console.log("Run bun run pilot down to disconnect.")
      yield* control.waitForStop
    }
  }).pipe(Effect.scoped, Effect.provide(live))
})

export const pilot = Effect.fn("pilot.live")(function* (root: string, tokens: Tokens, manual: boolean) {
  const fs = yield* FileSystem.FileSystem
  const control = yield* openControl(root)
  const log = report()
  const started = yield* Clock.currentTimeMillis
  yield* Effect.addFinalizer((exit) => Effect.gen(function* () {
    const summary = log.snapshot()
    const result = { started, finished: yield* Clock.currentTimeMillis, ...summary, completed: Exit.isSuccess(exit) }
    yield* fs.writeFileString(join(root, "report.json"), JSON.stringify(result, null, 2) + "\n", { mode: 0o600 }).pipe(
      Effect.catch(() => Console.error("Could not write the pilot report.").pipe(Effect.andThen(Effect.sync(() => {
        process.exitCode = 1
      })))),
    )
    if (!summary.cleanupVerified) yield* Console.error(
      "Cleanup unverified. Check the listed disposable bots in BotFather. Revoke their tokens before reuse.",
    )
    yield* Console.log("Pilot stopped. Check .cache/pilot/report.json for step results and webhook cleanup.")
  }))
  const start = Effect.gen(function* () {
    yield* Console.log("Starting two restricted Cloudflare tunnels.")
    const session = yield* (yield* Tunnels).open({ executable: yield* location(root) })
    yield* run(tokens, control, session, log, manual).pipe(Effect.raceFirst(session.awaitFailure))
  })
  const stop = control.waitForStop.pipe(Effect.andThen(Effect.fail(fail("Cancelled"))))
  const outcome = yield* Effect.exit(start.pipe(
    Effect.raceFirst(stop),
    Effect.timeoutOrElse({ duration: "45 minutes", orElse: () => Effect.fail(fail("Expired")) }),
    Effect.scoped,
  ))
  const summary = log.snapshot()
  if (!summary.cleanupVerified) return yield* fail("Cleanup")
  if (Exit.isFailure(outcome)) {
    const error = Option.getOrUndefined(Cause.findErrorOption(outcome.cause))
    if (manual && summary.scenariosPassed && error?._tag === "PilotError" && error.kind === "Cancelled") return
    return yield* Effect.failCause(outcome.cause)
  }
}, Effect.scoped)
