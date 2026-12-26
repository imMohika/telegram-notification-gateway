import { expect, test } from "bun:test"
import { Database } from "bun:sqlite"
import { join } from "node:path"
import { Context, Effect } from "effect"
import { SqlClient } from "effect/sql"
import { fixture, provision } from "./http.fixture.ts"

test("the documented offline restore clears setup and delivery state and locks down a current snapshot", () =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const fx = yield* fixture
    const { virtual } = yield* provision(fx)
    const sql = Context.get(fx.context, SqlClient.SqlClient)
    yield* sql`INSERT INTO members(id, role, status, revision) VALUES ('512','viewer','active',1)`
    yield* sql`INSERT INTO diagnostic_codes VALUES ('synthetic','99','{}',9999999999999)`
    yield* sql`INSERT INTO subscriptions(actor,alerts) VALUES ('99',1)`
    const pending = yield* fx.call("/bot" + virtual + "/sendMessage", {
      method: "POST", headers: { "content-type": "application/json", "idempotency-key": "job", prefer: "respond-async" },
      body: JSON.stringify({ chat_id: "-10012345", text: "pending" }),
    })
    expect(pending.status).toBe(202)
    const file = join(fx.directory, "snapshot.sqlite")
    yield* sql`VACUUM INTO ${file}`
    const guide = yield* Effect.promise(() => Bun.file("deploy/delivery.md").text())
    const script = guide.split("<<'BUN'\n")[1]!.split("\nBUN\n")[0]!.replace('"/data/gateway.sqlite"', "process.env.SNAPSHOT")
    const run = Bun.spawn([process.execPath, "-e", script], {
      env: { SNAPSHOT: file }, stdout: "ignore", stderr: "ignore",
    })
    expect(yield* Effect.promise(() => run.exited)).toBe(0)
    const db = new Database(file, { readonly: true })
    try {
      expect(db.query("SELECT state, ciphertext, reserved FROM deliveries").get()).toEqual({
        state: "unknown", ciphertext: null, reserved: 0,
      })
      expect(db.query("SELECT status FROM members").get()).toEqual({ status: "suspended" })
      expect(db.query("SELECT 1 FROM bots WHERE status = 'active' UNION ALL SELECT 1 FROM credentials WHERE status = 'active'").all()).toHaveLength(0)
      expect(db.query("SELECT active FROM lockdowns WHERE scope = 'gateway'").get()).toEqual({ active: 1 })
      expect(db.query("SELECT 1 FROM diagnostic_codes UNION ALL SELECT 1 FROM subscriptions").all()).toHaveLength(0)
      expect(db.query("SELECT actor FROM audit WHERE action = 'restore'").get()).toEqual({ actor: "system" })
    } finally { db.close() }
  }))))
