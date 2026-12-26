import { isLocked } from "../services/registry/reliability.ts"
import { networkRules } from "../services/networks.ts"
import { Clock, Effect, Option, Result, Schema } from "effect"
import { SqlClient } from "effect/sql"
import { methods, Registry, type Method } from "../services/contracts.ts"
import { MessageOwnership } from "../services/ownership.ts"
import { credentialLimit, evaluatePolicy, scopeDenial } from "../services/policy.ts"
import { strictJson } from "../telegram/json.ts"
import { preparePayload } from "../telegram/payload.ts"
import { back, button, pageSize, pagination, prompt, status, type Render, type Step } from "./ui.ts"

export const examples: Record<Method, string> = {
  getMe: "{}",
  sendMessage: '{"chat_id":-100123,"text":"Test"}',
  sendRichMessage: '{"chat_id":-100123,"rich_message":{"markdown":"**Test**"}}',
  sendPhoto: '{"chat_id":-100123,"photo":"file_id"}',
  sendDocument: '{"chat_id":-100123,"document":"file_id"}',
  sendMediaGroup: '{"chat_id":-100123,"media":[{"type":"photo","media":"a"},{"type":"photo","media":"b"}]}',
  getUpdates: '{"limit":10}',
  answerCallbackQuery: '{"callback_query_id":"example"}',
  editMessageReplyMarkup: '{"chat_id":-100123,"message_id":42}',
  editMessageText: '{"chat_id":-100123,"message_id":42,"text":"Test"}',
}

const fields = Schema.is(Schema.Record(Schema.String, Schema.Unknown))

// Re-read the binding at the final step. A dialog is never a snapshot of
// permissions, and running a simulation must not consume a quota or send.
export const simulate = Effect.fn("controller.simulate")(function* (
  credentialId: string | null, botId: string, method: Method, json: string,
) {
  const { credentials, bots } = yield* Registry.use((registry) => registry.snapshot())
  const credential = credentials.find((row) => row.id === credentialId)
  const bot = bots.find((row) => row.id === botId)
  if (!bot || (credentialId !== null && !credential?.botIds.includes(botId))) {
    return "Denied · This binding no longer exists."
  }
  if (bot.status !== "active") return "Denied · The bot is " + bot.status + "."
  if (credential) {
    const state = status(credential, yield* Clock.currentTimeMillis)
    if (state !== "active") return "Denied · The credential is " + state + "."
    if (bot.mode === "relay" && bot.relayAuth !== "key_required") return "Denied · This relay accepts only its bot token."
  } else if (bot.mode !== "relay" || bot.relayAuth !== "token_only") {
    return "Denied · This bot does not permit token-only access."
  }
  const store = yield* Effect.serviceOption(SqlClient.SqlClient)
  let restricted = false
  if (Option.isSome(store)) {
    if (yield* isLocked(store.value, botId, credentialId)) return "Denied · Lockdown is active."
    const rules = yield* networkRules(store.value, botId, credentialId)
    if (rules.bot?.length === 0 || rules.credential?.length === 0) return "Denied · An empty network list blocks all callers."
    restricted = !!rules.bot || !!rules.credential
  }
  const grant = credential?.policy ?? null
  const scope = scopeDenial(bot.policy, grant, method)
  if (scope) return "Denied · " + scope
  const parsed = yield* strictJson(json).pipe(
    Effect.flatMap((value) => fields(value) ? preparePayload(method, value) : Effect.succeed(null)),
    Effect.catch(() => Effect.succeed(null)),
  )
  if (!parsed) return "Invalid request · Check the JSON, parameter names, types and required fields."
  const conditional = restricted ? " An owner must verify the source under Networks → Test IP access." : ""
  if (method === "answerCallbackQuery") return "Method allowed. A pending click owned by this caller is required." + conditional
  if (method === "getUpdates") return "Method allowed. Only a configured polling inbox can return clicks." + conditional
  const denied = scopeDenial(bot.policy, grant, method, parsed.chatId)
  if (denied) return "Denied · " + denied
  if (method === "editMessageText" || method === "editMessageReplyMarkup") {
    if (!parsed.messageId || !parsed.chatId || parsed.chatId.startsWith("@")) return "Denied · Use a numeric chat ID."
    const ownership = yield* Effect.serviceOption(MessageOwnership)
    if (Option.isNone(ownership)) return "Cannot verify message ownership."
    const result = yield* Effect.result(ownership.value.check({ credentialId, botId }, parsed.chatId, parsed.messageId, method))
    if (Result.isFailure(result)) return result.failure.kind === "Forbidden"
      ? "Denied · This credential has no current ownership record for that message."
      : "Cannot verify message ownership."
    if (result.success !== null) parsed.threadId = result.success
  }
  const decision = yield* Effect.result(evaluatePolicy(bot.policy, grant, method, parsed))
  if (Result.isFailure(decision)) {
    return (decision.failure.kind === "BadRequest" ? "Invalid request · " : "Denied · ") + decision.failure.reason
  }
  if (parsed.units > Math.min(bot.policy.limit, credentialLimit(grant) ?? Infinity)) {
    return "Denied · The album costs more than the entire per-minute allowance."
  }
  if (parsed.markup?.inline_keyboard.length) return "Method allowed. A configured callback destination is required." + conditional
  if (restricted) return "Method and content checks passed. Network access is unverified." + conditional
  return "Allowed by the current policy. Live rate windows and Telegram permissions still apply."
})

function chooseMethod(credentialId: string | null, botId: string, cancel: Step): Step {
  return Effect.sync(() => {
    const again = chooseMethod(credentialId, botId, cancel)
    const rows = methods.map((method) => {
      const check = (json: string): Step => simulate(credentialId, botId, method, json).pipe(
        Effect.map((message) => ({
          text: "Simulation · " + method + "\n\n" + message + "\n\nNo notification was sent.",
          rows: [[button("Try again", again), back(cancel)]],
        })),
      )
      return [button(method, method === "getMe" ? check("{}") : prompt(
        "Send a sample JSON object for " + method + ". Use synthetic content and no secrets.\n\n" + examples[method],
        again, check,
      ))]
    })
    rows.push([back(cancel)])
    return {
      text: "Simulate a request\n\nCheck current permissions without spending quota.",
      tool: { purpose: "simulator" as const, scope: { botId, ...(credentialId ? { credentialId } : {}) } },
      rows,
    }
  })
}

export const simulateRelay = (botId: string, cancel: Step) => chooseMethod(null, botId, cancel)

export const simulator = Effect.fn("controller.simulator")(function* (
  credentialId: string, cancel: Step, index = 0,
): Render {
  const { credentials, bots } = yield* Registry.use((registry) => registry.snapshot())
  const credential = credentials.find((row) => row.id === credentialId)
  const bound = bots.filter((bot) => credential?.botIds.includes(bot.id))
  if (bound.length === 1) return yield* chooseMethod(credentialId, bound[0]!.id, cancel)
  const start = pageSize * index
  const rows = bound.slice(start, start + pageSize).map((bot) => [
    button("@" + bot.username, chooseMethod(credentialId, bot.id, simulator(credentialId, cancel, index))),
  ])
  rows.push(...pagination(index, start + pageSize < bound.length, (n) => simulator(credentialId, cancel, n)))
  rows.push([back(cancel)])
  return { text: bound.length ? "Choose a bot for the simulation." : "No bot bindings remain.", rows }
})
