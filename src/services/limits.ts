import { Clock, Context, Effect, Layer, Option, Redacted, Semaphore } from "effect"
import { SqlClient } from "effect/sql"
import { protect } from "./registry/schema.ts"
import { GatewayError, Vault, type Access, type Payload, type Result } from "./contracts.ts"

const minute = 60_000
const chatLimit = 20
const exchangeLimit = 60
const retry = (seconds: number) => new GatewayError({ kind: "RateLimited", retryAfter: seconds })

interface Charge {
  key: string
  limit: number
  units: number
}

export class Limits extends Context.Service<Limits, {
  reserve: (access: Pick<Access, "botId" | "credentialId" | "botLimit" | "credentialLimit">, payload: Payload) => Result<void>
  exchange: Result<void>
  withUploadSlot: <A, E, R>(work: Effect.Effect<A, E, R>) => Effect.Effect<A, E | GatewayError, R>
}>()("gateway/Limits") {}

export const LimitsLive = Layer.effect(Limits, Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  const vault = yield* Vault
  const uploads = yield* Semaphore.make(4)

  // A transaction checks all windows before debiting any. Count units at the
  // same instant together, including albums and concurrent requests.
  const charge = Effect.fnUntraced(function* (charges: readonly Charge[]) {
    const now = yield* Clock.currentTimeMillis
    const cutoff = now - minute
    let wait = 0
    for (const { key, limit, units } of charges) {
      if (units > limit) return yield* new GatewayError({ kind: "Forbidden" })
      const [row] = yield* sql`SELECT COALESCE(SUM(units), 0) AS total FROM rate_events
        WHERE bucket = ${key} AND at > ${cutoff}`
      const missing = Number(row?.total) + units - limit
      if (missing <= 0) continue
      const [expiry] = yield* sql<{ at: number }>`SELECT at FROM (
        SELECT at, SUM(units) OVER (ORDER BY at) AS released
        FROM rate_events WHERE bucket = ${key} AND at > ${cutoff}
      ) WHERE released >= ${missing} ORDER BY at LIMIT 1`
      if (!expiry) return yield* new GatewayError({ kind: "Unavailable" })
      wait = Math.max(wait, expiry.at - cutoff)
    }
    if (wait > 0) return yield* retry(Math.ceil(wait / 1000))
    for (const { key, units } of charges) {
      yield* sql`INSERT INTO rate_events(bucket, at, units) VALUES (${key}, ${now}, ${units})
        ON CONFLICT (bucket, at) DO UPDATE SET units = units + excluded.units`
    }
  }, sql.withTransaction, protect)

  return Limits.of({
    reserve: (access, payload) => {
      const units = Math.max(1, payload.units)
      const charges: Charge[] = [{ key: "bot:" + access.botId, limit: access.botLimit, units }]
      if (access.credentialId !== null && access.credentialLimit !== null) {
        charges.push({ key: "key:" + access.credentialId, limit: access.credentialLimit, units })
      }
      if (payload.chatId !== null && payload.units > 0) {
        charges.push({
          key: "chat:" + access.botId + ":" + vault.fingerprint("ownership",
            Redacted.make("rate:" + payload.chatId.toLowerCase())),
          limit: chatLimit,
          units: payload.units,
        })
      }
      return charge(charges)
    },
    exchange: charge([{ key: "exchange", limit: exchangeLimit, units: 1 }]),
    withUploadSlot: (work) => Semaphore.withPermitsIfAvailable(uploads, 1)(work).pipe(
      Effect.flatMap(Option.match({
        onNone: () => Effect.fail(retry(1)),
        onSome: Effect.succeed,
      })),
    ),
  })
}))
