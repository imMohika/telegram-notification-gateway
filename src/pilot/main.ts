import { resolve } from "node:path"
import { BunRuntime, BunServices } from "@effect/platform-bun"
import { Cause, Console, Effect, Layer, Logger, Option, Redacted } from "effect"
import { Command, Flag, Prompt } from "effect/cli"
import { FetchHttpClient } from "effect/http"
import { version } from "../../package.json"
import { validToken } from "../security/vault.ts"
import { SafeTracingLive } from "../security/tracing.ts"
import { GatewayError } from "../services/contracts.ts"
import { TelegramLive } from "../telegram/index.ts"
import { ControlError, requestDown, requestTest } from "./control.ts"
import { fail, PairingLive, parseTokens, PilotError } from "./pairing.ts"
import { menuPilot, pilot, preflight } from "./run.ts"
import { ScenarioClientLive, ScenarioError } from "./scenarios.ts"
import { TunnelsLive, TunnelError } from "./tunnels.ts"

const root = resolve(import.meta.dir, "../../.cache/pilot")
const readTokens = Effect.fnUntraced(function* (card: boolean) {
  if (card) {
    if (process.stdin.isTTY) return yield* fail("Input")
    const payload = yield* Effect.tryPromise({
      try: async () => JSON.parse(await Bun.stdin.text()) as unknown, catch: () => fail("Input"),
    })
    return yield* parseTokens(payload)
  }
  if (!process.stdin.isTTY) return yield* fail("Input")
  const accepted = yield* Prompt.run(Prompt.Confirm({
    message: "Use three disposable, idle bots, open two temporary tunnels, set webhooks and send test messages?",
    initial: false,
  }))
  if (!accepted) return yield* fail("Declined")
  const secret = (message: string) => Prompt.run(Prompt.Hidden({ message })).pipe(Effect.map(Redacted.value))
  return yield* parseTokens({
    controller: yield* secret("Controller bot token"),
    managed: yield* secret("Managed sender bot token"),
    relay: yield* secret("Relay bot token"),
  })
})

const start = (manual: boolean) => Command.make(manual ? "up" : "run", {
  card: Flag.Boolean("card").pipe(Flag.withDescription("Read a private credential card from redirected stdin.")),
}, ({ card }) => readTokens(card).pipe(Effect.flatMap((tokens) => pilot(root, tokens, manual)))).pipe(
  Command.withDescription(manual ? "Stay in the foreground for test and down." : "Pair, test and disconnect automatically."),
)
const menu = Command.make("menu", {
  card: Flag.Boolean("card").pipe(Flag.withDescription("Read only the disposable controller token from redirected stdin.")),
}, Effect.fnUntraced(function* ({ card }) {
  if (Boolean(process.stdin.isTTY) === card) return yield* fail("Input")
  const controller = card
    ? yield* Effect.tryPromise({ try: async () => Redacted.make((await Bun.stdin.text()).trim()), catch: () => fail("Input") })
    : yield* Prompt.run(Prompt.Hidden({ message: "Disposable, idle controller bot token" }))
  if (!validToken(Redacted.value(controller))) return yield* fail("Input")
  yield* menuPilot(root, controller)
})).pipe(Command.withDescription("Check private controller navigation with one idle bot and no tunnels."))

const command = Command.make("pilot").pipe(
  Command.withDescription("Local Telegram pilot for three disposable bots in a private group."),
  Command.withSubcommands([
    Command.make("preflight", {}, () => preflight(root)).pipe(Command.withDescription("Probe two temporary tunnels without credentials.")),
    start(false), start(true), menu,
    Command.make("test", {}, () => requestTest(root).pipe(Effect.andThen(Console.log("Test requested. Follow the pilot terminal.")))).pipe(
      Command.withDescription("Run the checks in the active foreground session."),
    ),
    Command.make("down", {}, () => requestDown(root).pipe(Effect.andThen(Console.log("Shutdown requested. Wait for cleanup in the pilot terminal.")))).pipe(
      Command.withDescription("Request a clean shutdown of the active session."),
    ),
  ]),
)
const hints: Record<PilotError["kind"], string> = {
  Input: "Use the hidden prompts or a valid private card. No tokens belong on the command line.",
  Declined: "Pilot declined.",
  Credentials: "Check that the three bot tokens are valid and distinct.",
  ExistingWebhook: "A bot has a webhook. Use fresh disposable bots.",
  Telegram: "Telegram did not confirm the request. Check connectivity, competing pollers and group membership.",
  PairTimeout: "Pairing expired. Restart the pilot for new commands.",
  Group: "Use a private group with all three bots as members.",
  Tunnel: "The restricted callback routes failed the public checks.",
  Provision: "Could not configure the isolated gateway.",
  Cleanup: "Could not confirm webhook removal. Check each disposable bot before reuse.",
  Cancelled: "Pilot stopped on request.",
  Expired: "The pilot window expired.",
  Menu: "Telegram did not confirm the private management keyboard.",
}
function message(error: unknown) {
  if (error instanceof PilotError) return hints[error.kind]
  if (error instanceof TunnelError) return "Cloudflared failed (" + error.reason + "). Check the executable and network."
  if (error instanceof ControlError) return "Pilot control failed (" + error.kind + ")."
  if (error instanceof GatewayError) return "Gateway operation failed (" + error.kind + ")."
  if (error instanceof ScenarioError) return "Scenario failed (" + error.kind +
    (error.status === undefined ? "" : ", HTTP " + error.status) + ")."
  return "Pilot failed. Check bun run pilot --help, storage and local listeners."
}

const program = Command.run(command, { version, renderErrors: false }).pipe(
  Effect.provide([PairingLive.pipe(Layer.provide(TelegramLive)), ScenarioClientLive, TunnelsLive]),
  Effect.provide([BunServices.layer, FetchHttpClient.layer]),
  Effect.provide([SafeTracingLive, Logger.layer([])]),
  Effect.tapCause((cause) => Cause.hasInterruptsOnly(cause) ? Effect.void
    : Console.error(message(Option.getOrUndefined(Cause.findErrorOption(cause))))),
)

BunRuntime.runMain(program, { disableErrorReporting: true })
