import { Clock, Effect, Exit, Redacted, Schedule } from "effect"
import { Channels } from "../inbound/channels.ts"
import { Intake } from "../inbound/intake.ts"
import { methods, Registry, type Mode, type Secret } from "../services/contracts.ts"
import { Reports } from "../services/reports.ts"
import { fail, Pairing, type Pair, type Tokens } from "./pairing.ts"
import { PilotReceiver } from "./receiver.ts"

export type Sender = "managed" | "relay"
type Connection = "installing" | "disconnected" | "unverified"
export type ConnectionStatus = (bot: Sender, status: Connection) => Effect.Effect<void>

export const provision = Effect.fn("pilot.provision")(function* (
  tokens: Tokens, pair: Pair, receiverOrigin: string, record: ConnectionStatus,
) {
  const { userId: actor, chatId } = pair
  const registry = yield* Registry
  const channels = yield* Channels
  const intake = yield* Intake
  const pairing = yield* Pairing
  const receiver = yield* PilotReceiver
  const target = Effect.fnUntraced(function* (mode: Mode) {
    const id = Redacted.value(tokens[mode]).split(":")[0]
    const bot = (yield* registry.snapshot()).bots.find((bot) => bot.mode === mode && bot.telegramId === id)
    if (!bot) return yield* fail("Provision")
    return { id: bot.id, revision: bot.revision }
  })

  const connect = Effect.fnUntraced(function* (mode: Mode, enable: boolean) {
    const bot = yield* target(mode)
    const current = yield* intake.status(bot.id)
    if (!enable && !current.enabled && !current.pending) return
    const code = yield* intake.configure(actor, bot, enable, current.revision)
    if (code) {
      // Exercise the real one-use relay exchange in process. No network hop.
      yield* intake.exchange(new Request("https://pilot.invalid/exchange/intake", {
        method: "POST",
        headers: { authorization: "Bearer " + Redacted.value(code), "content-type": "application/json" },
        body: JSON.stringify({ token: Redacted.value(tokens[mode]) }),
      }))
    }
  })

  const enroll = Effect.fnUntraced(function* (mode: Mode) {
    const code = yield* registry.admin(actor, { op: "enroll", mode })
    if (!code) return yield* fail("Provision")
    yield* registry.enroll(code, tokens[mode])
    yield* registry.admin(actor, { op: "approve", target: yield* target(mode) })
    yield* registry.admin(actor, {
      op: "botPolicy", target: yield* target(mode),
      policy: { methods, destinations: "allowlist", chats: [chatId], limit: 240 },
    })

    // Intake checks ownership against its saved URL fingerprints before it
    // removes anything. Register the finalizer before the first possible set.
    const disconnect = Effect.gen(function* () {
      yield* connect(mode, false)
      if (!(yield* pairing.disconnected(tokens[mode]))) return yield* fail("Cleanup")
    }).pipe(Effect.retry({ times: 2, schedule: Schedule.spaced("1 second") }))
    yield* Effect.addFinalizer(() => Effect.exit(disconnect).pipe(
      Effect.flatMap((exit) => record(mode, Exit.isSuccess(exit) ? "disconnected" : "unverified")),
    ))
    yield* record(mode, "installing")
    yield* connect(mode, true).pipe(Effect.uninterruptible)
  })

  const issue = Effect.fnUntraced(function* (mode: Mode, delivery: "poll" | "webhook", label: string) {
    const code = yield* registry.admin(actor, {
      op: "issue", kind: mode === "managed" ? "virtual" : "relay", label,
      bots: [yield* target(mode)], expiresAt: (yield* Clock.currentTimeMillis) + 60 * 60_000,
      policy: { methods, destinations: "inherit", chats: [], limit: 120 },
    })
    if (!code) return yield* fail("Provision")
    const credential = yield* registry.claim(code)
    const auth = mode === "managed" ? { token: credential, key: null } : { token: tokens.relay, key: credential }
    // Exercise the destination policy without dispatching to a second chat.
    const { botId, credentialId } = yield* registry.authorize(auth, "sendMessage", chatId)
    const allowedElsewhere = yield* registry.authorize(auth, "sendMessage", actor).pipe(
      Effect.match({ onSuccess: () => true, onFailure: (error) => error.kind !== "Forbidden" }),
    )
    if (allowedElsewhere) return yield* fail("Provision")
    const status = yield* channels.status({ botId, credentialId })
    const exchange = yield* channels.configure(actor, status.target, delivery, {
      users: [actor], singleUse: true, ttl: 3600,
    })
    if (delivery === "webhook") {
      if (!exchange) return yield* fail("Provision")
      const key: Secret = yield* channels.exchange(exchange, { url: receiverOrigin + "/clicks" })
      yield* receiver.configure(key)
    }
    return credential
  })

  yield* enroll("managed")
  yield* enroll("relay")
  const polling = yield* issue("managed", "poll", "Pilot polling")
  const webhook = yield* issue("managed", "webhook", "Pilot webhook")
  const relayKey = yield* issue("relay", "poll", "Pilot relay")
  yield* (yield* Reports).toggle(actor, 0, "alerts")
  return { polling, webhook, relayKey, relayToken: tokens.relay }
})
