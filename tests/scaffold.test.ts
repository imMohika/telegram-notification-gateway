import { expect, test } from "bun:test"
import { BunHttpServer } from "@effect/platform-bun"
import { SqliteClient } from "@effect/sql-sqlite-bun"
import { Menu } from "@grammyjs/menu"
import { Effect, Layer } from "effect"
import { SqlClient } from "effect/sql"
import { Bot } from "grammy"

test("Effect can query an in-memory SQLite database on Bun", async () => {
  const query = Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    return yield* sql`SELECT 1 AS ready`
  })

  const rows = await Effect.runPromise(
    query.pipe(Effect.provide(SqliteClient.layer({ filename: ":memory:" }))),
  )
  expect(rows).toEqual([{ ready: 1 }])
})

test("Bun HTTP and grammY adapters load without opening sockets", () => {
  const server = BunHttpServer.layer({ hostname: "127.0.0.1", port: 0 })
  expect(Layer.isLayer(server)).toBe(true)

  const bot = new Bot("1:offline-fixture")
  const menu = new Menu("smoke")
  bot.use(menu)
  expect(typeof bot.middleware()).toBe("function")
})
