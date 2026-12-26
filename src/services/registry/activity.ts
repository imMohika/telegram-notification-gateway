import { Clock, Effect, Schema } from "effect"
import { Audits, type Records } from "../../database/records.ts"
import type { Activity, BotRecord, HistoryQuery, Snapshot } from "../contracts.ts"
import { Entry, History, Page, initialPolicy, invalid, protect } from "./schema.ts"

const day = 86_400_000

export const activity = (db: Records) => {
  const { sql } = db

  const snapshot = Effect.fn("Registry.snapshot")(function* () {
    const now = yield* Clock.currentTimeMillis
    const midnight = Math.floor(now / day) * day
    const rows = yield* db.bots
    const bots: BotRecord[] = rows.map(({ tokenRevision: _, ...row }) => ({ ...row, replaces: null }))
    for (const { replaceId, ...pending } of yield* db.candidates(now)) {
      bots.push({
        ...pending,
        replaces: replaceId,
        policy: rows.find(({ id }) => id === replaceId)?.policy ?? initialPolicy,
        revision: 1,
        status: "pending",
      })
    }
    const [counts] = yield* sql<{ today: number; failed: number }>`SELECT
        count(*) FILTER (WHERE outcome = 'accepted' AND method LIKE 'send%') AS today,
        count(*) FILTER (WHERE outcome IN ('failed', 'denied', 'rejected', 'unknown')) AS failed
      FROM activity WHERE at >= ${midnight}`
    return {
      bots,
      credentials: yield* db.credentials,
      today: counts?.today ?? 0,
      failed: counts?.failed ?? 0,
    } satisfies Snapshot
  }, sql.withTransaction, protect)

  const history = Effect.fn("Registry.history")(function* (query: HistoryQuery) {
    const { offset, limit, credentialId, botId } = yield* Schema.decodeUnknownEffect(History)(query).pipe(
      Effect.mapError(invalid),
    )
    return yield* sql`SELECT * FROM activity WHERE 1
      ${botId ? sql`AND botId = ${botId}` : sql``}
      ${credentialId ? sql`AND credentialId = ${credentialId}` : sql``}
      ORDER BY at DESC, rowid DESC LIMIT ${limit} OFFSET ${offset}`.pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(Schema.Array(Entry))),
    )
  }, protect)

  const audits = Effect.fn("Registry.audits")(function* (offset: number, limit: number) {
    yield* Schema.decodeUnknownEffect(Page)({ offset, limit }).pipe(Effect.mapError(invalid))
    return yield* sql`SELECT actor, action, target, at FROM audit
      ORDER BY at DESC, id DESC LIMIT ${limit} OFFSET ${offset}`.pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(Audits)),
    )
  }, protect)

  const record = Effect.fn("Registry.record")(function* (entry: Activity) {
    const row = yield* Schema.decodeUnknownEffect(Entry)(entry).pipe(Effect.mapError(invalid))
    yield* sql`INSERT INTO activity ${sql.insert(row)}`
    if (row.credentialId && row.outcome !== "denied") {
      yield* sql`UPDATE credentials SET lastUsed = ${row.at}
        WHERE id = ${row.credentialId} AND (lastUsed IS NULL OR lastUsed < ${row.at})`
    }
  }, sql.withTransaction, protect)

  const prune = Effect.fn("Registry.prune")(function* () {
    const now = yield* Clock.currentTimeMillis
    yield* sql`DELETE FROM exchanges WHERE expiresAt <= ${now}`
    yield* sql`DELETE FROM candidates WHERE expiresAt <= ${now}`
    yield* sql`DELETE FROM activity WHERE at < ${now - 30 * day}`
    yield* sql`DELETE FROM message_owners WHERE sentAt <= ${now - 30 * day}`
    yield* sql`DELETE FROM audit WHERE at < ${now - 90 * day}`
  }, sql.withTransaction, protect)

  const ready = Effect.fn("Registry.ready")(function* () {
    yield* sql`SELECT id FROM bots LIMIT 1`
    yield* sql`SELECT id FROM credentials LIMIT 1`
    yield* sql`SELECT requestId FROM activity LIMIT 1`
    yield* sql`SELECT state FROM deliveries LIMIT 1`
    yield* sql`SELECT messageId FROM message_owners LIMIT 1`
    yield* sql`SELECT revision FROM subscriptions LIMIT 1`
    yield* sql`SELECT slot FROM notice_history LIMIT 1`
    yield* sql`SELECT revision FROM telegram_intake LIMIT 1`
    yield* sql`SELECT id FROM callback_channels LIMIT 1`
    yield* sql`SELECT handle FROM callback_buttons LIMIT 1`
    yield* sql`SELECT state FROM callback_events LIMIT 1`
  }, protect)

  return { snapshot, history, audits, record, prune, ready }
}
