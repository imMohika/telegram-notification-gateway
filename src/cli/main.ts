#!/usr/bin/env bun
import { BunRuntime, BunServices } from "@effect/platform-bun"
import { Cause, Console, Effect, Option } from "effect"
import { Command } from "effect/cli"
import { FetchHttpClient } from "effect/http"
import { version } from "../../package.json"
import { SafeTracingLive } from "../security/tracing.ts"
import { ClientError, GatewayClientLive } from "./client.ts"
import { tng } from "./commands.ts"

const program = Command.run(tng, { version, renderErrors: false }).pipe(
  Effect.provide(GatewayClientLive),
  Effect.provide([BunServices.layer, FetchHttpClient.layer]),
  Effect.provide(SafeTracingLive),
  Effect.tapCause((cause) => {
    if (Cause.hasInterruptsOnly(cause)) return Effect.void
    const error = Option.getOrUndefined(Cause.findErrorOption(cause))
    return Console.error(error instanceof ClientError ? error.explanation : "Check the command and options with tng --help.")
  }),
)
BunRuntime.runMain(program, { disableErrorReporting: true })
