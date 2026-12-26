import { expect, test } from "bun:test"
import { Effect, Schema } from "effect"
import { records } from "../src/database/records.ts"
import { Registry } from "../src/services/contracts.ts"
import { Reader, membership, type Assignment } from "../src/services/members.ts"
import { allows, clientAddress, Network, setNetworks } from "../src/services/networks.ts"
import { processDelivery } from "../src/services/delivery/worker.ts"
import { fixture, fixtureTokens, fixtureWithProxies, provision } from "./http.fixture.ts"
import { actor, approve, issue, rejects, run, secret, syntheticSettings, target } from "./registry.fixture.ts"

const settings = syntheticSettings(":memory:")
const owner: Assignment = { id: "77", role: "owner", revision: 0, botIds: null, status: "active" }
test("member changes serialize, preserve bootstrap authority and invalidate pending grants", () => run(Effect.gen(function* () {
  const members = membership(yield* records, settings)
  const registry = yield* Registry
  yield* rejects(members.change(actor, { ...owner, id: actor, status: "removed" }), "Forbidden")
  yield* members.change(actor, owner)
  const code = yield* registry.admin("77", { op: "enroll", mode: "relay" })
  const results = yield* Effect.all(["suspended", "removed"].map((status) =>
    Effect.result(members.change(actor, { ...owner, revision: 1, status: status as Assignment["status"] }))), { concurrency: 2 })
  expect(results.filter((r) => r._tag === "Success")).toHaveLength(1)
  expect((yield* registry.audits(0, 1))[0]?.action).toBe("member.declined")
  expect(yield* registry.member("77")).toBeUndefined()
  yield* rejects(registry.admin("77", { op: "enroll", mode: "relay" }), "Forbidden")
  yield* members.change(actor, { ...owner, revision: 2 })
  yield* rejects(registry.enroll(code!, secret("451:offline")))
  expect((yield* registry.member(actor))?.role).toBe("owner")
  const override = membership(yield* records, { ...settings, viewers: new Set(["77"]) })
  yield* override.reconcile
  expect(yield* registry.member("77")).toBeUndefined()
})))

test("scoped operators cannot inspect or disable partially shared keys or see global totals", () => run(Effect.gen(function* () {
  const members = membership(yield* records, settings)
  const registry = yield* Registry
  const one = yield* approve("relay", secret("110:offline"))
  const two = yield* approve("relay", secret("111:offline"))
  const shared = yield* issue("relay", [one, two])
  const single = yield* issue("relay", [one])
  yield* members.change(actor, { ...owner, role: "operator", botIds: [one.id] })
  for (const bot of [one,two]) yield* registry.record({
    botId: bot.id, requestId: bot.id, credentialId: null, outcome: "denied", method: "sendMessage",
    at: 0, category: "Forbidden", status: 403, durationMs: 1,
  })
  const view = yield* registry.snapshot().pipe(Effect.provideService(Reader, "77"))
  expect(view.bots.map((b) => b.id)).toEqual([one.id])
  expect(view.credentials.map((c) => c.id)).toEqual([single.row.id])
  expect(view.denied).toBe(1)
  expect(yield* registry.audits(0, 10).pipe(Effect.provideService(Reader, "77"))).toBeEmpty()
  expect(yield* registry.history({ limit: 10, offset: 0, outcome: "attention" }).pipe(Effect.provideService(Reader, "77"))).toHaveLength(1)
  yield* rejects(registry.admin("77", { op: "disable", target: target(shared.row) }), "Forbidden")
  yield* rejects(registry.admin("77", { op: "suspend", target: target(two) }), "Forbidden")
  yield* registry.admin("77", { op: "disable", target: target(single.row) })
  yield* registry.admin("77", { op: "suspend", target: target(one) })
})))

test("network parsing handles both address families and exact trusted proxy chains", () => {
  for (const bad of ["10.0.0.1/33","::/129","::1%lo","01.0.0.1","1.2.3.4/-1","::/0/1","::ffff:10.0.0.1/32"]) {
    expect(Schema.is(Network)(bad)).toBeFalse()
  }
  expect(allows(["192.0.2.0/24"], "::ffff:192.0.2.99")).toBeTrue()
  expect(allows(["2001:db8:0:1::/64"], "2001:db8:0:1:0:0:0:4")).toBeTrue()
  expect(allows(["2001:db8::/64"], "2001:db8:0:1::4")).toBeFalse()
  expect(allows(["::/0"], "192.0.2.1")).toBeFalse()
  const headers = new Headers({ "x-forwarded-for": "192.0.2.1, 2001:db8::1" })
  const hops = ["10.1.1.2", "2001:db8::/64"]
  expect(clientAddress("10.1.1.2", headers, hops)).toBe("192.0.2.1")
  expect(clientAddress("10.1.1.3", headers, hops)).toBe("10.1.1.3")
  expect(clientAddress("10.1.1.2", headers, ["10.1.1.2"])).toBeUndefined()
  expect(clientAddress("10.1.1.2", headers, ["10.1.1.2", "10.1.1.3"])).toBeUndefined()
})

test("HTTP socket address, bot and credential lists intersect and queued work rechecks policy", () =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const fx = yield* fixture
    const keys = yield* provision(fx)
    const snapshot = yield* fx.registry.snapshot()
    const managed = snapshot.bots.find((bot) => bot.mode === "managed")!
    const virtual = snapshot.credentials.find((key) => key.kind === "virtual")!
    const plain = snapshot.bots.find((bot) => bot.relayAuth === "token_only")!
    const save = setNetworks(yield* records.pipe(Effect.provideContext(fx.context)), settings)
    yield* save(actor, "bot", managed, ["127.0.0.0/8"])
    yield* save(actor, "bot", plain, ["192.0.2.1"])
    yield* rejects(save(actor, "bot", managed, null), "Conflict")
    const headers = { "x-forwarded-for": "192.0.2.1" }
    const before = fx.upstream.calls
    expect((yield* fx.call("/bot" + fixtureTokens.plain + "/getMe", { headers })).status).toBe(403)
    expect((yield* fx.call("/bot" + keys.virtual + "/sendMessage", {
      method: "POST", body: JSON.stringify({ chat_id: "-10012345", text: "synthetic" }),
      headers: { ...headers, "content-type": "application/json", "idempotency-key": "queued-ip", prefer: "respond-async" },
    })).status).toBe(202)
    yield* save(actor, "credential", virtual, ["192.0.2.1"])
    expect((yield* fx.call("/bot" + keys.virtual + "/getMe", { headers })).status).toBe(403)
    expect(yield* processDelivery.pipe(Effect.provideContext(fx.context))).toBeTrue()
    expect(fx.upstream.calls).toBe(before)
    yield* save(actor, "credential", { id: virtual.id, revision: virtual.revision + 1 }, null)
    expect((yield* fx.call("/bot" + keys.virtual + "/getMe")).status).toBe(200)
  }))))

test("the HTTP listener trusts only the configured forwarding chain on both keyed transports", () =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const fx = yield* fixtureWithProxies(["127.0.0.1", "2001:db8:1::/64"])
    const keys = yield* provision(fx)
    const snapshot = yield* fx.registry.snapshot()
    const keyed = snapshot.bots.find((bot) => bot.telegramId === "102")!
    const grant = snapshot.credentials.find((key) => key.kind === "relay")!
    const save = setNetworks(yield* records.pipe(Effect.provideContext(fx.context)), settings)
    yield* save(actor, "bot", keyed, ["2001:db8:2::/64"])
    yield* save(actor, "credential", grant, ["2001:db8:2::3", "192.0.2.1"])
    const path = "/bot" + fixtureTokens.keyed + "/getMe"
    const before = fx.upstream.calls
    for (const value of [
      "2001:db8:2::3", "2001:db8:2::3, 10.1.1.1", "2001:db8:2::3, 10.1.1.1, 2001:db8:1::2",
      "192.0.2.1, 2001:db8:1::2", "2001:db8:2::4, 2001:db8:1::2",
    ]) {
      expect((yield* fx.call("/r/" + keys.relay + path, { headers: { "x-forwarded-for": value } })).status).toBe(403)
    }
    expect(fx.upstream.calls).toBe(before)
    const headers = { "x-forwarded-for": "2001:db8:2::3, 2001:db8:1::2" }
    expect((yield* fx.call("/r/" + keys.relay + path, { headers })).status).toBe(200)
    expect((yield* fx.call(path, { headers: { ...headers, authorization: "Bearer " + keys.relay } })).status).toBe(200)
    expect(fx.logs.some((s) => s.includes("2001:db8"))).toBeFalse()
  }))))

test("readiness detects missing network authorization storage and protected requests fail closed", () =>
  run(Effect.gen(function* () {
    const db = yield* records
    const registry = yield* Registry
    const bot = yield* approve("managed", secret("130:offline"))
    const key = yield* issue("virtual", [bot])
    yield* db.sql`DROP TABLE networks`
    yield* rejects(registry.ready(), "Unavailable")
    yield* rejects(registry.authenticate({ token: key.value, key: null }, "getMe"), "Unavailable")
  })))
