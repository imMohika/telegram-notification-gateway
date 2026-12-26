import { join, resolve } from "node:path"
import { BunServices } from "@effect/platform-bun"
import { Context, Deferred, Effect, FileSystem, Layer, Schema, Scope, Stream } from "effect"
import { FetchHttpClient, HttpClient } from "effect/http"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { ingress, type Destination } from "./tunnels-ingress.ts"

export class TunnelError extends Schema.TaggedError<TunnelError>()("TunnelError", {
  reason: Schema.Literals(["Config", "Bind", "Spawn", "Output", "Exited", "Timeout", "Origins", "InvalidPorts", "AlreadyAttached"]),
}) {}

interface Ports {
  readonly gatewayPort: number
  readonly receiverPort: number
}

export interface TunnelSession {
  readonly gatewayOrigin: string
  readonly receiverOrigin: string
  readonly attach: (ports: Ports) => Effect.Effect<void, TunnelError>
  readonly awaitFailure: Effect.Effect<never, TunnelError>
}

export class Tunnels extends Context.Service<Tunnels, {
  open: (options: { readonly executable: string }) => Effect.Effect<TunnelSession, TunnelError, Scope.Scope>
}>()("gateway/pilot/Tunnels") {}

const issue = (reason: TunnelError["reason"]) => new TunnelError({ reason })
const validPort = Schema.is(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 65535 })))
const originPattern = /(?:^|\s)(https:\/\/[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.trycloudflare\.com)(?=\s|$)/

// An explicit, empty YAML config and a private home protect the user's named
// tunnels. Never give cloudflared the pilot's environment, tokens or database.
function command(executable: string, home: string, port: number) {
  const { PATH, SYSTEMROOT, WINDIR, TEMP, TMP } = process.env
  return ChildProcess.make(/[\\/]/.test(executable) ? resolve(executable) : executable, [
    "tunnel", "--no-autoupdate", "--config", join(home, "config.yml"),
    "--metrics", "127.0.0.1:0", "--url", "http://127.0.0.1:" + port,
  ], {
    env: { PATH, SYSTEMROOT, WINDIR, TEMP, TMP, HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home },
    cwd: home, extendEnv: false, stdin: "ignore", shell: false, windowsHide: true,
    // The scoped spawner uses taskkill /T /F on Windows. On POSIX, it signals
    // the dedicated process group, then escalates after the grace period.
    forceKillAfter: "2 seconds",
  })
}

export const TunnelsFromProcess = Layer.effect(Tunnels, Effect.gen(function* () {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const fs = yield* FileSystem.FileSystem
  const client = yield* HttpClient.HttpClient

  const start = Effect.fn("pilot.tunnels.start")(function* (executable: string) {
    const home = yield* fs.makeTempDirectoryScoped({ prefix: "tng-tunnel-" }).pipe(Effect.mapError(() => issue("Config")))
    yield* fs.writeFileString(join(home, "config.yml"), "{}\n").pipe(Effect.mapError(() => issue("Config")))
    const failed = yield* Deferred.make<never, TunnelError>()
    const awaitFailure = Deferred.await(failed)
    let ports: Ports | undefined
    const launch = Effect.fn("pilot.tunnels.launch")(function* (destination: Destination) {
      const listenPort = yield* ingress(client, destination, () =>
        destination === "gateway" ? ports?.gatewayPort : ports?.receiverPort,
      ).pipe(Effect.mapError(issue))
      const child = yield* spawner.spawn(command(executable, home, listenPort)).pipe(
        Effect.mapError(() => issue("Spawn")),
      )
      const ready = yield* Deferred.make<string>()
      let origin: string | undefined
      let connected = false
      // Drain both pipes for the entire session. Log lines can contain paths,
      // credentials and user data. Never emit them or attach them to errors.
      yield* child.all.pipe(
        Stream.decodeText(),
        Stream.splitLines,
        Stream.runForEach((line) => {
          if (origin && connected) return Effect.void
          origin ??= originPattern.exec(line)?.[1]
          connected ||= line.includes("Registered tunnel connection")
          return origin && connected ? Deferred.succeed(ready, origin) : Effect.void
        }),
        Effect.catch(() => Deferred.fail(failed, issue("Output"))),
        Effect.forkScoped,
      )
      yield* child.exitCode.pipe(
        Effect.ignore,
        Effect.andThen(Deferred.fail(failed, issue("Exited"))),
        Effect.forkScoped,
      )
      return { listenPort, ready: Deferred.await(ready) }
    })
    const gateway = yield* launch("gateway")
    const receiver = yield* launch("receiver")
    const [gatewayOrigin, receiverOrigin] = yield* Effect.all([gateway.ready, receiver.ready]).pipe(
      Effect.raceFirst(awaitFailure),
      Effect.timeoutOrElse({ duration: "45 seconds", orElse: () => Effect.fail(issue("Timeout")) }),
    )
    if (gatewayOrigin === receiverOrigin) return yield* issue("Origins")
    const attach = Effect.fn("pilot.tunnels.attach")(function* ({ gatewayPort, receiverPort }: Ports) {
      if (ports) return yield* issue("AlreadyAttached")
      const all = [gateway.listenPort, receiver.listenPort, gatewayPort, receiverPort]
      if (!all.every(validPort) || new Set(all).size !== all.length) return yield* issue("InvalidPorts")
      ports = { gatewayPort, receiverPort }
    })
    return { gatewayOrigin, receiverOrigin, attach, awaitFailure }
  })

  const open = Effect.fn("pilot.tunnels.open")(function* ({ executable }: { readonly executable: string }) {
    const scope = yield* Scope.fork(yield* Scope.Scope)
    // Also release a partially opened pair when the caller handles startup
    // failure and continues working in its own scope.
    return yield* start(executable).pipe(
      Scope.provide(scope),
      Effect.onExit((exit) => exit._tag === "Failure" ? Scope.close(scope, exit) : Effect.void),
    )
  })
  return Tunnels.of({ open })
}))

export const TunnelsLive = TunnelsFromProcess.pipe(Layer.provide([BunServices.layer, FetchHttpClient.layer]))
