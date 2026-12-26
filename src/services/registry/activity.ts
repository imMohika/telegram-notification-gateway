import { incident } from "../incidents.ts"
import { lookupMember, Reader } from "../members.ts"
import { GatewayError, type Settings } from "../contracts.ts"
import { Clock, Effect, Schema } from "effect"
import { Audits, type Records } from "../../database/records.ts"
import type { Activity, BotRecord, HistoryQuery, Snapshot } from "../contracts.ts"
import { Entry, History, Page, initialPolicy, invalid, protect } from "./schema.ts"

const day = 86_400_000

export const activity = (db: Records, settings: Settings["Service"]) => {
  const { sql } = db

  const scope = Effect.gen(function* () {
    const actor = yield* Reader
    if (actor === undefined) return null
    const member = yield* lookupMember(sql, settings, actor)
    if (!member) return yield* new GatewayError({ kind: "Forbidden" })
    return member.botIds
  })
  const snapshot = Effect.fn("Registry.snapshot")(function* () {
    const now = yield* Clock.currentTimeMillis
    const midnight = Math.floor(now / day) * day
    const ids = yield* scope
    const rows = (yield* db.bots).filter((row) => !ids || ids.includes(row.id))
    const bots: BotRecord[] = rows.map(({ tokenRevision: _, ...row }) => ({ ...row, replaces: null }))
    for (const { replaceId, ...pending } of ids ? [] : yield* db.candidates(now)) {
      bots.push({
        ...pending,
        replaces: replaceId,
        policy: rows.find(({ id }) => id === replaceId)?.policy ?? initialPolicy,
        revision: 1,
        status: "pending",
      })
    }
    const [counts] = yield* sql<{ today: number; failed: number; denied: number; unknown: number; failures: number }>`SELECT
        count(*) FILTER (WHERE outcome = 'accepted' AND method LIKE 'send%') AS today,
        count(*) FILTER (WHERE outcome IN ('failed', 'denied', 'rejected', 'unknown')) AS failed,
        count(*) FILTER (WHERE outcome = 'denied') AS denied,
        count(*) FILTER (WHERE outcome = 'unknown') AS unknown,
        count(*) FILTER (WHERE outcome IN ('failed','rejected')) AS failures
      FROM activity WHERE at >= ${midnight} AND at <= ${now} ${ids ? sql`AND botId IN ${sql.in(ids)}` : sql``}`
    return {
      bots,
      credentials: (yield* db.credentials).filter((c) => !ids || (c.botIds.length && c.botIds.every((id) => ids.includes(id)))),
      denied: counts?.denied ?? 0,
      failures: counts?.failures ?? 0,
      unknown: counts?.unknown ?? 0,
      today: counts?.today ?? 0,
      failed: counts?.failed ?? 0,
    } satisfies Snapshot
  }, sql.withTransaction, protect)

  const history = Effect.fn("Registry.history")(function* (query: HistoryQuery) {
    const { offset, limit, credentialId, botId, outcome } = yield* Schema.decodeUnknownEffect(History)(query).pipe(
      Effect.mapError(invalid),
    )
    const ids = yield* scope
    const now = yield* Clock.currentTimeMillis
    return yield* sql`SELECT * FROM activity WHERE 1
      ${ids ? sql`AND botId IN ${sql.in(ids)}` : sql``}
      ${outcome ? sql`AND at >= ${Math.floor(now / day) * day} AND at <= ${now}` : sql``}
      ${outcome === "attention" ? sql`AND outcome IN ('denied','unknown','rejected','failed')`
        : outcome === "failures" ? sql`AND outcome IN ('rejected','failed')`
        : outcome ? sql`AND outcome = ${outcome}` : sql``}
      ${botId ? sql`AND botId = ${botId}` : sql``}
      ${credentialId ? sql`AND credentialId = ${credentialId}` : sql``}
      ORDER BY at DESC, rowid DESC LIMIT ${limit} OFFSET ${offset}`.pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(Schema.Array(Entry))),
    )
  }, sql.withTransaction, protect)

  const audits = Effect.fn("Registry.audits")(function* (offset: number, limit: number) {
    yield* Schema.decodeUnknownEffect(Page)({ offset, limit }).pipe(Effect.mapError(invalid))
    if (yield* scope) return []
    return yield* sql`SELECT actor, action, target, at FROM audit
      ORDER BY at DESC, id DESC LIMIT ${limit} OFFSET ${offset}`.pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(Audits)),
    )
  }, sql.withTransaction, protect)

  const record = Effect.fn("Registry.record")(function* (entry: Activity) {
    const row = yield* Schema.decodeUnknownEffect(Entry)(entry).pipe(Effect.mapError(invalid))
    yield* sql`INSERT INTO activity ${sql.insert(row)}`
    if (row.botId && row.outcome === "rejected" && row.status === 401) {
      yield* incident(sql, "bot_disconnected", row.botId, row.credentialId)
    }
    if (row.credentialId && row.outcome !== "denied") {
      yield* sql`UPDATE credentials SET lastUsed = ${row.at}
        WHERE id = ${row.credentialId} AND (lastUsed IS NULL OR lastUsed < ${row.at})`
    }
  }, sql.withTransaction, protect)

  const prune = Effect.fn("Registry.prune")(function* () {
    const now = yield* Clock.currentTimeMillis
    yield* sql`DELETE FROM rate_events WHERE at <= ${now - 60_000}`
    yield* sql`UPDATE credentials SET previousFingerprint = NULL WHERE previousUntil <= ${now} AND previousFingerprint IS NOT NULL`
    yield* sql`DELETE FROM diagnostic_codes WHERE expiresAt <= ${now}`
    yield* sql`DELETE FROM diagnostic_results WHERE at < ${now - day}`
    yield* sql`DELETE FROM incidents WHERE at < ${now - 30 * day}`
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
    yield* sql`SELECT revision FROM members LIMIT 1`
    yield* sql`SELECT cidrs FROM networks LIMIT 1`
    yield* sql`SELECT revision FROM permission_presets LIMIT 1`
    yield* sql`SELECT active FROM lockdowns LIMIT 1`
    yield* sql`SELECT units FROM rate_events LIMIT 1`
    yield* sql`SELECT kind FROM incidents LIMIT 1`
    yield* sql`SELECT expiresAt FROM diagnostic_codes LIMIT 1`
    yield* sql`SELECT contextKey FROM diagnostic_results LIMIT 1`
  }, protect)

  return { snapshot, history, audits, record, prune, ready }
}
