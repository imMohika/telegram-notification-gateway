import { BunRuntime } from "@effect/platform-bun"
import { Cause, Effect, Layer, Logger, Option } from "effect"
import { InvalidSetting } from "./config.ts"
import { ApplicationLive } from "./runtime.ts"

// Never render an arbitrary startup Cause. Driver errors can contain URLs or SQL.
const main = Layer.launch(ApplicationLive).pipe(
  Effect.onInterrupt(() => Effect.logInfo("Gateway stopped")),
  Effect.tapCause((cause) => {
    if (Cause.hasInterruptsOnly(cause)) return Effect.void
    const error = Option.getOrUndefined(Cause.findErrorOption(cause))
    return error instanceof InvalidSetting
      ? Effect.logError("Invalid configuration").pipe(Effect.annotateLogs({ field: error.field }))
      : Effect.logError("Gateway startup failed. Check storage, migrations and listener settings.")
  }),
  Effect.provide(Logger.layer([Logger.consoleJson])),
)

BunRuntime.runMain(main, { disableErrorReporting: true })
