import { expect, test } from "bun:test"
import { Clock, Context, Effect, Layer } from "effect"
import { SqlClient } from "effect/sql"
import { Delivery, DeliveryLive, processDelivery } from "../src/services/delivery.ts"
import { fixture, provision } from "./http.fixture.ts"
import { actor } from "./registry.fixture.ts"

const setup = Effect.gen(function* () {
  const fx = yield* fixture
  const { virtual } = yield* provision(fx)
  const sql = Context.get(fx.context, SqlClient.SqlClient)
  const due = Math.ceil((yield* Clock.currentTimeMillis) / 1_000) + 3600
  const send = (prefer = "respond-async", at = String(due), key = "testSchedule", text = "scheduled") =>
    fx.call("/bot" + virtual + "/sendMessage", {
      method: "POST", body: JSON.stringify({ chat_id: "-10012345", text }),
      headers: { "content-type": "application/json", "idempotency-key": key,
        ...(at && { "x-deliver-at": at }), ...(prefer && { prefer }) },
    })
  return { fx, sql, due, send }
})
const body = (response: Response) => Effect.promise(() => response.json())

test("a scheduled job persists until due and its time is part of the idempotency digest", () =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const { fx, sql, due, send } = yield* setup
    for (const at of ["0", "1.5", "1", "1, 2", String(due + 31 * 86400)]) {
      expect((yield* send("respond-async", at)).status).toBe(400)
    }
    expect((yield* send("")).status).toBe(400)
    expect((yield* send("cancel")).status).toBe(404)
    const result = yield* send()
    expect(result.status).toBe(202)
    expect(yield* body(result)).toMatchObject({ result: { next_at: due, state: "queued" } })
    expect((yield* send("respond-async", String(due + 1))).status).toBe(409)
    const restored = yield* Layer.build(Layer.fresh(DeliveryLive)).pipe(Effect.provideContext(fx.context))
    const tick = processDelivery.pipe(Effect.provideContext(restored), Effect.provideContext(fx.context))
    expect(yield* tick).toBeFalse()
    expect(yield* body(yield* send("status-only"))).toMatchObject({ result: { next_at: due, attempts: 0 } })
    expect(yield* sql`SELECT nextAt, deadline, expiresAt FROM deliveries`).toEqual([{
      nextAt: due * 1000, deadline: (due + 3600) * 1000, expiresAt: (due + 86400) * 1000,
    }])
    yield* sql`UPDATE deliveries SET nextAt = 0`
    expect(yield* tick).toBeTrue()
    expect((yield* send("cancel")).status).toBe(409)
    expect(yield* body(yield* send("status-only"))).toMatchObject({ result: { state: "delivered" } })
    expect(fx.upstream.calls).toBe(4)
  }))))

test("only pending jobs are cancellable, idempotently and with the exact request", () =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const { fx, sql, send } = yield* setup
    yield* send()
    expect((yield* send("cancel", undefined, undefined, "wrong")).status).toBe(409)
    for (const action of ["cancel", "cancel", "status-only", "respond-async"]) {
      expect(yield* body(yield* send(action))).toMatchObject({ result: { state: "cancelled", status: 410 } })
    }
    expect(yield* sql`SELECT ciphertext, reserved FROM deliveries`).toEqual([{ ciphertext: null, reserved: 0 }])
    const delivery = Context.get(fx.context, Delivery)
    yield* send("respond-async", "", "immediate")
    const job = yield* delivery.take()
    expect(Boolean(job)).toBeTrue()
    expect((yield* send("cancel", "", "immediate")).status).toBe(409)
    yield* fx.registry.lockdown(actor, "gateway", "", { revision: 0, active: true })
    yield* fx.registry.lockdown(actor, "gateway", "", { revision: 1, active: false })
    yield* delivery.finish(job!, { state: "rejected", status: 429, retrySeconds: 1 })
    expect(yield* body(yield* send("status-only", "", "immediate"))).toMatchObject({
      result: { state: "failed", status: 403 },
    })
    expect(fx.upstream.calls).toBe(3)
  }))))

test("the worker checks the original source against current network policies", () =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const { fx, sql, send } = yield* setup
    for (const key of ["allowed", "deny"]) expect((yield* send("respond-async", "", key)).status).toBe(202)
    const tick = processDelivery.pipe(Effect.provideContext(fx.context))
    yield* sql`INSERT INTO networks(scope, id, cidrs)
      SELECT 'credential', credentialId, '["127.0.0.1"]' FROM deliveries LIMIT 1`
    expect(yield* tick).toBeTrue()
    yield* sql`UPDATE networks SET cidrs = '["192.0.2.0/24"]'`
    expect(yield* tick).toBeTrue()
    expect(yield* sql`SELECT state, status FROM deliveries ORDER BY rowid`).toEqual([
      { state: "delivered", status: 200 }, { state: "failed", status: 403 },
    ])
    expect(fx.upstream.calls).toBe(4)
  }))))
