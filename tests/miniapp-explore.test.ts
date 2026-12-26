import { expect, test } from "bun:test"
import { Effect } from "effect"
import { records } from "../src/database/records.ts"
import { explore } from "../src/gateway/miniapp-explore.ts"
import { Registry, methods, type HistoryQuery } from "../src/services/contracts.ts"
import { Reader, membership } from "../src/services/members.ts"
import { fixture, provision } from "./http.fixture.ts"
import { actor, approve, issue, run, secret, syntheticSettings, target } from "./registry.fixture.ts"

type Scope = Omit<HistoryQuery, "limit" | "offset">
const operator = "77"
const inspect = (scope: Scope, input: unknown, viewer = operator) =>
  explore("activity", viewer, scope, input).pipe(Effect.provideService(Reader, viewer))

const read = <A>(response: Response) => Effect.promise(async () =>
  (await response.json() as { result: A }).result)

test("activity filters and pages respect the launch target, visible bots and fully covered credentials", () =>
  run(Effect.gen(function* () {
    const registry = yield* Registry
    const members = membership(yield* records, syntheticSettings(":memory:"))
    const one = yield* approve("relay", secret("110:offline"))
    const two = yield* approve("relay", secret("111:offline"))
    const shared = yield* issue("relay", [one, two])
    const assignment = { id: operator, role: "operator" as const, revision: 0, botIds: [one.id], status: "active" as const }
    yield* members.change(actor, assignment)
    for (let i = 0; i < 13; i++) {
      yield* registry.record({
        botId: i === 12 ? two.id : one.id, credentialId: shared.row.id, requestId: "event-" + i,
        method: "sendMessage", outcome: i === 11 ? "unknown" : "denied", at: 0, category: null,
        status: i === 11 ? 504 : 403, durationMs: 1,
      })
    }
    type Page = { entries: { requestId: string; outcome: string }[]; more: boolean; credentials: unknown[] }
    const first = yield* read<Page>(yield* inspect({}, {}))
    expect(first.entries.length).toBe(10)
    expect(first.more).toBeTrue()
    expect(first.entries[0]?.outcome).toBe("unknown")
    expect(first.credentials.length).toBe(0)
    for (const hidden of [shared.row.id, shared.row.label, two.id, two.username, "event-12"]) {
      expect(JSON.stringify(first).includes(hidden)).toBeFalse()
    }
    const last = yield* read<Page>(yield* inspect({}, { outcome: "denied", offset: 10, botId: one.id }))
    expect(last.more).toBeFalse()
    expect(last.entries.map((entry) => entry.requestId)).toEqual(["event-0"])
    const unknown = yield* read<Page>(yield* inspect({ credentialId: shared.row.id }, { outcome: "unknown" }, actor))
    expect(unknown.entries.map((entry) => entry.requestId)).toEqual(["event-11"])
    for (const attempt of [
      inspect({}, { botId: two.id }), inspect({}, { credentialId: shared.row.id }),
      inspect({ botId: one.id }, { botId: two.id }, actor), explore("activity", actor, {}, {}),
      explore("simulator", operator, { botId: one.id, credentialId: shared.row.id }, {})
        .pipe(Effect.provideService(Reader, operator)),
    ]) expect((yield* Effect.flip(attempt)).kind).toBe("Forbidden")
    expect((yield* Effect.flip(inspect({}, { offset: -1 }))).kind).toBe("BadRequest")
    yield* members.change(actor, { ...assignment, status: "removed", revision: 1 })
    expect((yield* Effect.flip(inspect({}, {}))).kind).toBe("Forbidden")
  })))

test("the simulator checks the current binding without spending quota, recording activity or dispatching", () =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const fx = yield* fixture
    yield* provision(fx)
    const snapshot = yield* fx.registry.snapshot()
    const grant = snapshot.credentials.find((key) => key.kind === "virtual")!
    const plain = snapshot.bots.find((bot) => bot.relayAuth === "token_only")!
    const scope = { botId: grant.botIds[0]!, credentialId: grant.id }
    const check = (body: object, binding: Scope = scope) => explore("simulator", actor, binding, body).pipe(
      Effect.provideService(Reader, actor), Effect.provideContext(fx.context),
    )
    const calls = fx.upstream.calls
    const form = yield* read<{ examples: Record<string, string> }>(yield* check({}))
    expect(Object.keys(form.examples).sort()).toEqual([...methods].sort())
    const sample = { method: "sendMessage", json: JSON.stringify({ chat_id: "-10012345", text: "PRIVATE_SIMULATION" }) }
    const allowed = yield* read<{ decision: string }>(yield* check(sample))
    expect(allowed.decision.startsWith("Allowed")).toBeTrue()
    expect(JSON.stringify(allowed).includes("PRIVATE_SIMULATION")).toBeFalse()
    const relay = yield* read<{ decision: string }>(yield* check(sample, { botId: plain.id }))
    expect(relay.decision.startsWith("Allowed")).toBeTrue()
    const invalid = yield* read<{ decision: string }>(yield* check({ ...sample, json: '{"chat_id":1,"chat_id":2}' }))
    expect(invalid.decision.startsWith("Invalid")).toBeTrue()
    for (const input of [{ ...sample, botId: plain.id }, { method: "sendMessage" }, { ...sample, method: "deleteMessage" }]) {
      expect((yield* Effect.flip(check(input))).kind).toBe("BadRequest")
    }
    yield* fx.registry.admin(actor, { op: "disable", target: target(grant) })
    const denied = yield* read<{ decision: string }>(yield* check(sample))
    expect(denied.decision.includes("disabled")).toBeTrue()
    expect(fx.upstream.calls).toBe(calls)
    expect(yield* fx.registry.history({ limit: 1, offset: 0 })).toBeEmpty()
    const db = yield* records.pipe(Effect.provideContext(fx.context))
    expect(yield* db.sql`SELECT 1 FROM rate_events WHERE bucket <> 'exchange'`).toBeEmpty()
    expect(JSON.stringify(fx.logs).includes("PRIVATE_SIMULATION")).toBeFalse()
  }))))
