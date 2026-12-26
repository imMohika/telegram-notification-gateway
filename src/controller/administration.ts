import { Effect, Option } from "effect"
import { SqlClient } from "effect/sql"
import { records } from "../database/records.ts"
import { GatewayError, Settings } from "../services/contracts.ts"
import { requireOwner } from "../services/members.ts"
import { Operator } from "./ui.ts"

export const administration = Effect.gen(function* () {
  const available = yield* Effect.serviceOption(SqlClient.SqlClient)
  if (Option.isNone(available)) return yield* new GatewayError({ kind: "Unavailable" })
  const sql = available.value
  const actor = yield* Operator
  const settings = yield* Settings
  yield* requireOwner(sql, settings, actor)
  const db = yield* records.pipe(Effect.provideService(SqlClient.SqlClient, sql))
  return { actor, settings, db }
})
