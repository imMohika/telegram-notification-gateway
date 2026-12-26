import explorePage from "./explore.html" with { type: "text" }
import { Effect, Schema } from "effect"
import { examples, simulate } from "../controller/simulator.ts"
import { GatewayError, Method, Registry, type HistoryQuery } from "../services/contracts.ts"
import { Reader } from "../services/members.ts"

export { explorePage }
const forbidden = () => new GatewayError({ kind: "Forbidden" })
const bad = () => new GatewayError({ kind: "BadRequest" })
const ok = (result: unknown) => Response.json({ ok: true, result })
const pageSize = 10
type Scope = Omit<HistoryQuery, "limit" | "offset">

const filter = Schema.decodeUnknownEffect(Schema.Struct({
  botId: Schema.optionalKey(Schema.NonEmptyString),
  credentialId: Schema.optionalKey(Schema.NonEmptyString),
  outcome: Schema.optionalKey(Schema.Literals(["all", "attention", "failures", "denied", "unknown", "accepted", "queued", "replayed", "failed", "rejected"])),
  offset: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
}), { onExcessProperty: "error" })

const sample = Schema.decodeUnknownEffect(Schema.Struct({
  method: Schema.optionalKey(Method),
  json: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(131_072))),
}), { onExcessProperty: "error" })

const simulator = Effect.fnUntraced(function* (scope: Scope, body: unknown) {
  const { method, json } = yield* sample(body).pipe(Effect.mapError(bad))
  const { botId, credentialId } = scope
  if (!botId) return yield* forbidden()
  if (method !== undefined && json !== undefined) {
    // The same evaluator as the chat flow re-reads this binding on every run.
    return ok({ decision: yield* simulate(credentialId ?? null, botId, method, json) })
  }
  if (method !== undefined || json !== undefined) return yield* bad()
  const { bots, credentials } = yield* (yield* Registry).snapshot()
  const bot = bots.find((item) => item.id === botId)
  const credential = credentials.find((item) => item.id === credentialId)
  if (!bot || (credentialId ? !credential?.botIds.includes(botId)
    : bot.mode !== "relay" || bot.relayAuth !== "token_only")) return yield* forbidden()
  return ok({ bot: "@" + bot.username, credential: credential?.label ?? "Token-only relay", examples })
})

const activity = Effect.fnUntraced(function* (scope: Scope, body: unknown) {
  const input = yield* filter(body).pipe(Effect.mapError(bad))
  const registry = yield* Registry
  const { bots, credentials } = yield* registry.snapshot()
  const botId = input.botId ?? scope.botId
  const credentialId = input.credentialId ?? scope.credentialId
  const outcome = input.outcome ?? scope.outcome ?? "all"
  const botNames = new Map(bots.filter((bot) => bot.status !== "pending").map((bot) => [bot.id, "@" + bot.username]))
  const labels = new Map(credentials.map((credential) => [credential.id, credential.label]))
  // Even a manually supplied filter must refer to a currently visible record.
  if ((scope.botId && scope.botId !== botId) || (scope.credentialId && scope.credentialId !== credentialId) ||
    (botId && !botNames.has(botId)) || (credentialId && !labels.has(credentialId))) return yield* forbidden()
  const rows = yield* registry.history({
    offset: input.offset ?? 0, limit: pageSize + 1,
    ...(botId && { botId }), ...(credentialId && { credentialId }), ...(outcome !== "all" && { outcome }),
  })
  // Activity for a scoped bot can include a credential shared with out-of-scope
  // bots. Never expose the hidden credential's id, name or binding list.
  const entries = rows.slice(0, pageSize).map((row) => ({
    at: row.at, method: row.method, status: row.status, outcome: row.outcome, durationMs: row.durationMs,
    requestId: row.requestId, bot: (row.botId && botNames.get(row.botId)) || "Unknown bot",
    credential: row.credentialId ? labels.get(row.credentialId) ?? "Unavailable credential" : "No credential",
  }))
  return ok({
    bots: Array.from(botNames, ([id, name]) => ({ id, name })).filter(({ id }) => !scope.botId || scope.botId === id),
    credentials: Array.from(labels, ([id, name]) => ({ id, name })).filter(({ id }) => !scope.credentialId || scope.credentialId === id),
    fixedBot: scope.botId, fixedCredential: scope.credentialId,
    outcome, entries, more: rows.length > pageSize,
  })
})

export const explore = Effect.fnUntraced(function* (
  purpose: "activity" | "simulator", actor: string, scope: Scope, body: unknown,
) {
  // A missing Reader means unrestricted worker access. Never allow that here.
  if ((yield* Reader) !== actor) return yield* forbidden()
  return yield* purpose === "simulator" ? simulator(scope, body) : activity(scope, body)
})
