import { Config, Console, Effect, FileSystem, Option, Redacted } from "effect"
import { Command, Flag, Prompt } from "effect/cli"
import { GatewayClient, codePattern, fail, gatewayOrigin } from "./client.ts"
import { batch, incident } from "./workflows.ts"
import { simulateWebhook } from "./simulate.ts"
import type { Secret } from "../services/contracts.ts"

const readSecret = Effect.fnUntraced(function* (name: string, message: string) {
  const configured = yield* Config.option(Config.Redacted(name)).pipe(Effect.mapError(() => fail("Input")))
  if (Option.isSome(configured) && Redacted.value(configured.value)) return configured.value
  if (!process.stdin.isTTY) return yield* fail("Input")
  return yield* Prompt.run(Prompt.Hidden({ message }))
})

// Reserve the destination before consuming the single-use code. Never truncate
// an existing file. A failure after redemption requires operator attention.
const exchangeToFile = Effect.fn("cli.exchangeToFile")(function* (
  base: string, code: Secret, output: string, target: { kind: "claim" } | { kind: "webhook"; url: Secret },
) {
  const origin = yield* gatewayOrigin(base)
  if (!codePattern(Redacted.value(code))) return yield* fail("Code")
  const fs = yield* FileSystem.FileSystem
  const client = yield* GatewayClient
  const file = yield* fs.open(output, { flag: "wx", mode: 0o600 }).pipe(Effect.mapError(() => fail("Output")))
  const cleanup = Effect.gen(function* () {
    const held = yield* file.stat
    const current = yield* fs.stat(output)
    if (current.size === 0n && current.dev === held.dev && Option.isSome(held.ino) &&
      Option.isSome(current.ino) && held.ino.value === current.ino.value) yield* fs.remove(output)
  }).pipe(Effect.ignore)
  const redeem = target.kind === "claim" ? client.claim(origin, code) : client.webhook(origin, code, target.url)
  const token = yield* redeem.pipe(Effect.onError(() => cleanup))
  const value = Redacted.value(token)
  const key = value.startsWith("rk_") ? "TELEGRAM_RELAY_KEY" : "TELEGRAM_TOKEN"
  const bytes = new TextEncoder().encode(target.kind === "claim"
    ? "TELEGRAM_API_ROOT=" + origin + "\n" + key + "=" + value + "\n"
    : "GATEWAY_SIGNING_KEY=" + value + "\n")
  yield* file.writeAll(bytes).pipe(
    Effect.andThen(file.sync),
    Effect.mapError(() => fail(target.kind === "claim" ? "Lost" : "KeyLost")),
    Effect.ensuring(Effect.sync(() => { bytes.fill(0) })),
    Effect.uninterruptible,
  )
}, Effect.scoped)

export const claimToFile = (base: string, code: Secret, output: string) =>
  exchangeToFile(base, code, output, { kind: "claim" })
export const webhookToFile = (base: string, code: Secret, url: Secret, output: string) =>
  exchangeToFile(base, code, output, { kind: "webhook", url })

const origin = Flag.String("origin").pipe(Flag.withDescription("Trusted gateway origin, for example https://gateway.example.com"))
const output = (path: string) => Flag.String("output").pipe(
  Flag.withDescription("New private environment file, created exclusively"), Flag.withDefault(path),
)
const enroll = Command.make("enroll", { origin }, Effect.fnUntraced(function* (args) {
  const base = yield* gatewayOrigin(args.origin)
  const code = yield* readSecret("TNG_CODE", "One-time enrollment code")
  const token = yield* readSecret("TNG_BOT_TOKEN", "Real Telegram bot token")
  yield* (yield* GatewayClient).enroll(base, code, token)
  yield* Console.log("Registration pending. Review the verified identity in the controller.")
})).pipe(Command.withDescription("Submit a bot for owner approval."))

const claim = Command.make("claim", {
  origin, output: output(".env.gateway"),
}, Effect.fnUntraced(function* (args) {
  const base = yield* gatewayOrigin(args.origin)
  const code = yield* readSecret("TNG_CODE", "One-time claim code")
  yield* claimToFile(base, code, args.output)
  yield* Console.log("Credential saved. Restrict the file to the intended account and keep it out of Git.")
})).pipe(Command.withDescription("Redeem one code into a new environment file."))

const intake = Command.make("intake", { origin }, Effect.fnUntraced(function* (args) {
  const base = yield* gatewayOrigin(args.origin)
  const code = yield* readSecret("TNG_CODE", "One-time relay intake code")
  const token = yield* readSecret("TNG_BOT_TOKEN", "Approved Telegram bot token")
  const enabled = yield* (yield* GatewayClient).intake(base, code, token)
  yield* Console.log(enabled ? "Relay callback intake enabled." : "Relay callback intake disabled.")
})).pipe(Command.withDescription("Apply the controller's relay callback setup or removal code."))

const diagnostics = Command.make("diagnostics", { origin }, Effect.fnUntraced(function* (args) {
  const base = yield* gatewayOrigin(args.origin)
  const code = yield* readSecret("TNG_CODE", "One-time relay diagnostics code")
  const token = yield* readSecret("TNG_BOT_TOKEN", "Approved Telegram bot token")
  yield* (yield* GatewayClient).diagnostics(base, code, token)
  yield* Console.log("Relay check completed. Review the result in the private controller.")
})).pipe(Command.withDescription("Run only the relay check approved in the private controller."))

const webhook = Command.make("webhook", {
  origin, output: output(".env.webhook"),
}, Effect.fnUntraced(function* (args) {
  const base = yield* gatewayOrigin(args.origin)
  const code = yield* readSecret("TNG_CODE", "One-time webhook registration code")
  const url = yield* readSecret("TNG_WEBHOOK_URL", "Public HTTPS webhook URL")
  yield* webhookToFile(base, code, url, args.output)
  yield* Console.log("Webhook signing key saved. Restrict the file to the receiver and keep it out of Git.")
})).pipe(Command.withDescription("Register a callback webhook and save its signing key to a new file."))

const check = Command.make("check", {
  origin, keyed: Flag.Boolean("keyed").pipe(
    Flag.withDescription("Include a relay key as a bearer header"), Flag.withDefault(false),
  ),
}, Effect.fnUntraced(function* (args) {
  const base = yield* gatewayOrigin(args.origin)
  const token = yield* readSecret("TELEGRAM_TOKEN", "Relay or virtual bot token")
  const key = args.keyed ? yield* readSecret("TELEGRAM_RELAY_KEY", "Relay key") : undefined
  const id = yield* (yield* GatewayClient).check(base, token, key)
  yield* Console.log("Gateway authenticated bot " + id + ". No notification was sent.")
})).pipe(Command.withDescription("Verify gateway credentials with getMe."))

const workflow = {
  origin, input: Flag.String("input").pipe(Flag.withDescription("Private JSON configuration file")),
  state: Flag.String("state").pipe(Flag.withDescription("Durable private SQLite receipt file")),
  keyed: Flag.Boolean("keyed").pipe(Flag.withDefault(false)),
}
const caller = Effect.fnUntraced(function* (args: { origin: string; keyed: boolean }) {
  const origin = yield* gatewayOrigin(args.origin)
  const token = yield* readSecret("TELEGRAM_TOKEN", "Relay or virtual bot token")
  return { origin, token, ...(args.keyed && { key: yield* readSecret("TELEGRAM_RELAY_KEY", "Relay key") }) }
})
const report = Effect.fnUntraced(function* (outcomes: readonly string[]) {
  for (const [i, outcome] of outcomes.entries()) yield* Console.log("Item " + (i + 1) + " · " + outcome)
  if (outcomes.some((item) => item !== "delivered" && item !== "already delivered")) return yield* fail("Partial")
})
const batchCommand = Command.make("batch", workflow, Effect.fnUntraced(function* (args) {
  yield* report(yield* batch(yield* caller(args), args.input, args.state))
})).pipe(Command.withDescription("Send a private batch with an independent receipt per destination."))
const incidentCommand = Command.make("incident", {
  ...workflow, event: Flag.String("event").pipe(Flag.optional),
}, Effect.fnUntraced(function* (args) {
  const event = Option.isSome(args.event) ? {
    path: args.event.value, key: yield* readSecret("GATEWAY_SIGNING_KEY", "Callback signing key"),
  } : undefined
  yield* report([yield* incident(yield* caller(args), args.input, args.state, event)])
})).pipe(Command.withDescription("Open an incident or edit it after an authorized signed click."))
const simulation = Command.make("simulate", {
  port: Flag.Int("port").pipe(Flag.optional),
}, Effect.fnUntraced(function* ({ port }) {
  const external = Option.isSome(port) ? {
    port: port.value, key: yield* readSecret("TNG_SIMULATOR_KEY", "Disposable local test signing key"),
  } : undefined
  yield* simulateWebhook(external)
  yield* Console.log(external ? "Synthetic callback accepted locally." : "Synthetic callback, retry and duplicate verified locally.")
})).pipe(Command.withDescription("Run a signed synthetic webhook rehearsal on loopback only."))

export const tng = Command.make("tng").pipe(
  Command.withDescription("Telegram Notification Gateway. Secrets use hidden prompts or environment variables."),
  Command.withSubcommands([enroll, claim, check, intake, diagnostics, webhook, batchCommand, incidentCommand, simulation]),
)
