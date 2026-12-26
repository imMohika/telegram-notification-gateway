import { Clock, Context, Effect, Layer, Option, Semaphore } from "effect"
import { GatewayError, type Access, type Payload, type Result } from "./contracts.ts"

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
  const buckets = new Map<string, number[]>()
  let sweptAt = 0
  const uploads = yield* Semaphore.make(4)

  // The check and debit are a single synchronous step in this single-process runtime.
  // A blocked destination must not consume the remaining capacity of another bucket.
  const charge = Effect.fnUntraced(function* (charges: readonly Charge[]) {
    const now = yield* Clock.currentTimeMillis
    const cutoff = now - minute
    if (sweptAt <= cutoff) {
      sweptAt = now
      for (const [key, entries] of buckets) {
        if ((entries.at(-1) ?? 0) <= cutoff) buckets.delete(key)
      }
    }
    let wait = 0
    const updates = new Map<string, number[]>()
    for (const { key, limit, units } of charges) {
      if (units > limit) return yield* new GatewayError({ kind: "Forbidden" })
      const live = (buckets.get(key) ?? []).filter((at) => at > cutoff)
      const expires = live[live.length + units - limit - 1]
      if (expires !== undefined) wait = Math.max(wait, expires - cutoff)
      for (let i = 0; i < units; i++) live.push(now)
      updates.set(key, live)
    }
    if (wait > 0) return yield* retry(Math.ceil(wait / 1000))
    for (const [key, live] of updates) buckets.set(key, live)
  })

  return Limits.of({
    reserve: (access, payload) => {
      const units = Math.max(1, payload.units)
      const charges: Charge[] = [{ key: "bot:" + access.botId, limit: access.botLimit, units }]
      if (access.credentialId !== null && access.credentialLimit !== null) {
        charges.push({ key: "key:" + access.credentialId, limit: access.credentialLimit, units })
      }
      if (payload.chatId !== null && payload.units > 0) {
        charges.push({
          key: "chat:" + access.botId + ":" + payload.chatId.toLowerCase(),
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
