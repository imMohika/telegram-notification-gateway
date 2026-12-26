import { Clock, Context, DateTime, Effect, Layer, Schema } from "effect"
import { SqlClient } from "effect/sql"
import { GatewayError, Settings, type Result } from "./contracts.ts"
import { protect } from "./registry/schema.ts"
import { lookupMember, requireOwner } from "./members.ts"

const minute = 60_000
const windowMs = 15 * minute
const day = 24 * 60 * minute
const week = 7 * day
const periods = { daily: day, weekly: week }
export type Period = keyof typeof periods
export type Subscription = Period | "alerts"
const options = ["alerts", "daily", "weekly"] as const
const periodStart = (now: number, period: Period) => {
  const offset = period === "weekly" ? 4 * day : 0 // First Monday after the Unix epoch.
  return Math.floor((now - offset) / periods[period]) * periods[period] + offset
}
const date = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms)).slice(0, 10)
const Flag = Schema.Literals([0, 1])
const Hour = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 23 }))
const Filters = Schema.Struct({
  categories: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 15 })),
  severity: Schema.Literals([0, 1, 2]),
  quietStart: Hour,
  quietEnd: Hour,
})
export type Filters = typeof Filters.Type
const defaults: Filters = { categories: 15, severity: 0, quietStart: 0, quietEnd: 0 }
const Preferences = Schema.Struct({
  ...Filters.fields,
  actor: Schema.String,
  revision: Schema.Int,
  daily: Flag,
  weekly: Flag,
  alerts: Flag,
})
const preferences = Schema.decodeUnknownEffect(Schema.Array(Preferences))
type Preferences = typeof Preferences.Type
export type UsageScope = { botId?: string; credentialId?: string }
export type Days = 1 | 7 | 30
interface Usage {
  lastSend: number | null
  start: number
  values: number[]
  sent: number
  denied: number
  failed: number
  unknown: number
  limited: number
}
interface Notice {
  actor: string
  kind: Subscription | "expiry"
  text: string
}
const forbidden = () => new GatewayError({ kind: "Forbidden" })

export class Reports extends Context.Service<Reports, {
  usage: (actor: string, days: Days, scope: UsageScope) => Result<Usage>
  summary: (actor: string, period: Period) => Result<string>
  settings: (actor: string) => Result<Preferences>
  filter: (actor: string, revision: number, filters: Filters) => Result<void>
  toggle: (actor: string, revision: number, option: Subscription) => Result<void>
  refusal: Effect.Effect<void>
  due: Result<readonly Notice[]>
}>()("gateway/Reports") {}

export const ReportsLive = Layer.effect(Reports, Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  const settings = yield* Settings
  // The only anonymous telemetry retained here is one count per minute.
  const refused = new Map<number, number>()
  const sweep = (now: number) => {
    for (const key of refused.keys()) if (key <= now - windowMs) refused.delete(key)
  }
  const refusal = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis
    const slot = Math.floor(now / minute) * minute
    sweep(now)
    refused.set(slot, (refused.get(slot) ?? 0) + 1)
  })

  const preferencesFor = Effect.fnUntraced(function* (actor: string): Effect.fn.Return<Preferences, GatewayError> {
    yield* requireOwner(sql, settings, actor)
    const [saved] = yield* sql`SELECT * FROM subscriptions WHERE actor = ${actor}`
      .pipe(Effect.flatMap(preferences), protect)
    return saved ?? { ...defaults, actor, daily: 0, weekly: 0, alerts: 0, revision: 0 }
  })

  const toggle = Effect.fn("Reports.toggle")(function* (actor: string, revision: number, option: Subscription) {
    if (!options.includes(option)) return yield* forbidden()
    const previous = yield* preferencesFor(actor)
    if (previous.revision !== revision) return yield* forbidden()
    const next = { ...previous, [option]: 1 - previous[option], revision: revision + 1 }
    const now = yield* Clock.currentTimeMillis
    yield* sql`INSERT INTO subscriptions ${sql.insert(next)}
      ON CONFLICT (actor) DO UPDATE SET daily = excluded.daily, weekly = excluded.weekly,
        alerts = excluded.alerts, revision = excluded.revision`
    // Subscriptions begin with the next complete reporting boundary.
    if (option !== "alerts" && next[option]) {
      yield* sql`INSERT INTO notice_history (actor, kind, slot)
        VALUES (${actor}, ${option}, ${periodStart(now, option)})
        ON CONFLICT (actor, kind) DO UPDATE SET slot = excluded.slot`
    }
    yield* sql`INSERT INTO audit (at, actor, action, target, changes)
      VALUES (${now}, ${actor}, 'subscription', ${option}, ${JSON.stringify({ enabled: Boolean(next[option]) })})`
  }, sql.withTransaction, protect)

  const filter = Effect.fn("Reports.filter")(function* (actor: string, revision: number, input: Filters) {
    const current = yield* preferencesFor(actor)
    if (revision !== current.revision) return yield* forbidden()
    const value = yield* Schema.decodeUnknownEffect(Filters)(input).pipe(Effect.mapError(forbidden))
    const row = { ...current, ...value, revision: revision + 1 }
    yield* sql`INSERT INTO subscriptions ${sql.insert(row)}
      ON CONFLICT (actor) DO UPDATE SET categories = excluded.categories, severity = excluded.severity,
      quietStart = excluded.quietStart, quietEnd = excluded.quietEnd, revision = excluded.revision`
    yield* sql`INSERT INTO audit (at,actor,action,target,changes)
      VALUES (${yield* Clock.currentTimeMillis},${actor},'subscription.filters',${actor},${JSON.stringify(value)})`
  }, sql.withTransaction, protect)

  const totals = Effect.fnUntraced(function* (start: number, end: number) {
    const [row] = yield* sql`SELECT
      count(*) FILTER (WHERE outcome = 'accepted' AND method LIKE 'send%') AS sends,
      count(*) FILTER (WHERE outcome = 'accepted' AND method IN ('editMessageText', 'editMessageReplyMarkup')) AS edits,
      count(*) FILTER (WHERE outcome = 'unknown') AS uncertain,
      count(*) FILTER (WHERE outcome IN ('rejected', 'failed') AND status <> 429) AS failures,
      count(*) FILTER (WHERE outcome = 'denied' AND status <> 429) AS denied,
      count(*) FILTER (WHERE status = 429 AND outcome <> 'replayed') AS throttled,
      count(*) FILTER (WHERE outcome = 'queued') AS queued,
      count(*) FILTER (WHERE outcome = 'replayed') AS replays
      FROM activity WHERE at >= ${start} AND at < ${end}`.pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(Schema.Array(Schema.Struct({
        sends: Schema.Int, edits: Schema.Int, uncertain: Schema.Int, failures: Schema.Int, denied: Schema.Int,
        throttled: Schema.Int, queued: Schema.Int, replays: Schema.Int,
      })))),
    )
    if (!row) return yield* new GatewayError({ kind: "Unavailable" })
    return row
  }, protect)

  const format = Effect.fnUntraced(function* (period: Period, start: number, end: number) {
    const t = yield* totals(start, end)
    const top = yield* sql`SELECT username, count(*) AS sends FROM activity a JOIN bots b ON b.id = a.botId
      WHERE a.at >= ${start} AND a.at < ${end} AND a.outcome = 'accepted' AND a.method LIKE 'send%'
      GROUP BY b.id ORDER BY sends DESC, b.id LIMIT 5`.pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(Schema.Array(Schema.Struct({
        username: Schema.String, sends: Schema.Int,
      })))),
    )
    return [
      (period === "daily" ? "Daily" : "Weekly") + " usage · UTC",
      date(start) + (period === "daily" ? "" : " – " + date(end - 1)),
      `Accepted sends · ${t.sends}\nEdits · ${t.edits}\nQueued · ${t.queued}\nReplays · ${t.replays}`,
      `Denied · ${t.denied}\nRate limited · ${t.throttled}\nFailed · ${t.failures}\nDelivery unknown · ${t.uncertain}`,
      ...(top.length ? ["Most sends\n" + top.map((row) => "@" + row.username + " · " + row.sends).join("\n")] : []),
    ].join("\n\n")
  }, protect)

  const summary = Effect.fn("Reports.summary")(function* (actor: string, period: Period) {
    const user = yield* lookupMember(sql, settings, actor)
    if (!user || user.botIds) return yield* forbidden()
    const end = periodStart(yield* Clock.currentTimeMillis, period)
    return yield* format(period, end - periods[period], end)
  })

  const usage = Effect.fn("Reports.usage")(function* (actor: string, days: Days, scope: UsageScope) {
    const user = yield* lookupMember(sql, settings, actor)
    if (!user || user.botIds || ![1, 7, 30].includes(days)) return yield* forbidden()
    const now = yield* Clock.currentTimeMillis
    const start = periodStart(now, "daily") - (days - 1) * day
    const width = days === 1 ? day / 24 : day
    const rows = yield* sql`SELECT CAST((at - ${start}) / ${width} AS INTEGER) AS bucket,
      max(at) FILTER (WHERE outcome = 'accepted' AND method LIKE 'send%') AS lastSend,
      count(*) FILTER (WHERE outcome = 'accepted' AND method LIKE 'send%') AS sent,
      count(*) FILTER (WHERE outcome = 'denied' AND status <> 429) AS denied,
      count(*) FILTER (WHERE outcome IN ('failed', 'rejected') AND status <> 429) AS failed,
      count(*) FILTER (WHERE outcome = 'unknown') AS unknown,
      count(*) FILTER (WHERE status = 429 AND outcome <> 'replayed') AS limited
      FROM activity WHERE at >= ${start} AND at <= ${now}
      ${scope.botId ? sql`AND botId = ${scope.botId}` : sql``}
      ${scope.credentialId ? sql`AND credentialId = ${scope.credentialId}` : sql``}
      GROUP BY bucket`.pipe(Effect.flatMap(Schema.decodeUnknownEffect(Schema.Array(Schema.Struct({
        bucket: Schema.Int, lastSend: Schema.NullOr(Schema.Int), sent: Schema.Int, denied: Schema.Int, failed: Schema.Int, unknown: Schema.Int, limited: Schema.Int,
      })))))
    const values = Array<number>(Math.floor((now - start) / width) + 1).fill(0)
    const result: Usage = { start, values, lastSend: null, sent: 0, denied: 0, failed: 0, unknown: 0, limited: 0 }
    for (const row of rows) {
      if (row.lastSend !== null && (result.lastSend === null || row.lastSend > result.lastSend)) result.lastSend = row.lastSend
      values[row.bucket] = row.sent
      for (const name of ["sent", "denied", "failed", "unknown", "limited"] as const) result[name] += row[name]
    }
    return result
  }, protect)

  // Claim each notice before network I/O. A crash may skip a notice, never
  // duplicate an uncertain notification or block the gateway on Telegram.
  const due = Effect.gen(function* () {
    const subscribers = yield* sql`SELECT * FROM subscriptions WHERE daily OR weekly OR alerts`
      .pipe(Effect.flatMap(preferences))
    const notices: Notice[] = []
    if (!subscribers.length) return notices
    const now = yield* Clock.currentTimeMillis
    sweep(now)
    const claim = Effect.fnUntraced(function* (actor: string, kind: string, slot: number) {
      const delay = kind.startsWith("alerts") ? windowMs : 1
      const rows = yield* sql`INSERT INTO notice_history (actor, kind, slot) VALUES (${actor}, ${kind}, ${slot})
        ON CONFLICT (actor, kind) DO UPDATE SET slot = excluded.slot
        WHERE notice_history.slot <= excluded.slot - ${delay} RETURNING slot`
      return rows.length > 0
    })
    const warnings: { mask: number; line: string }[] = []
    let expiryText = ""
    if (subscribers.some((p) => p.alerts)) {
      const t = yield* totals(now - windowMs + 1, now + 1)
      const denied = t.denied + [...refused.values()].reduce((sum, n) => sum + n, 0)
      if (denied >= 5) warnings.push({ mask: 1, line: denied + " denied requests" })
      if (t.throttled >= 3) warnings.push({ mask: 1, line: t.throttled + " rate limits" })
      if (t.failures >= 3) warnings.push({ mask: 2, line: t.failures + " failures" })
      if (t.uncertain) warnings.push({ mask: 2, line: t.uncertain + " unknown delivery outcomes" })
      const expiring = yield* sql<{ id: string; label: string; total: number }>`
        SELECT id, label, count(*) OVER () AS total FROM credentials WHERE status = 'active'
        AND expiresAt > ${now} AND expiresAt <= ${now + 3 * day} ORDER BY expiresAt, id LIMIT 8`
      if (expiring[0]) expiryText = `Credentials expiring in the next 72 hours · ${expiring[0].total}\n` +
        expiring.map((row) => row.label + " · " + row.id.slice(0, 8)).join("\n") + "\nReview Credentials before rotation."
    }
    const recent = yield* sql<{ kind: string; id: string; botId: string | null; n: number }>`
      SELECT kind,id,botId,count(*) AS n,max(at) FROM incidents
      WHERE at > ${now - windowMs} AND at <= ${now} GROUP BY kind`
    const [reference] = yield* sql<{ requestId: string }>`SELECT requestId FROM activity
      WHERE at > ${now - windowMs} AND at <= ${now} AND outcome IN ('denied','failed','rejected','unknown')
      ORDER BY at DESC LIMIT 1`
    const hour = Math.floor(now / 3600000) % 24
    for (const p of subscribers) {
      if ((yield* lookupMember(sql, settings, p.actor))?.role !== "owner") continue
      for (const period of ["daily", "weekly"] as const) {
        const end = periodStart(now, period)
        if (p[period] && (yield* claim(p.actor, period, end))) {
          notices.push({ actor: p.actor, kind: period, text: yield* format(period, end - periods[period], end) })
        }
      }
      if (!p.alerts) continue
      const quiet = p.quietStart <= p.quietEnd
        ? hour >= p.quietStart && hour < p.quietEnd : hour >= p.quietStart || hour < p.quietEnd
      for (const row of recent) {
        const critical = row.kind === "backup_failed" || row.kind === "bot_disconnected"
        const credential = row.kind === "credential_rotated" || row.kind === "replacement_used"
        const category = credential ? 4 : row.kind === "backup_failed" ? 8 : 2
        if (!(p.categories & category) || (!critical && (quiet || p.severity > (credential ? 0 : 1)))) continue
        if (!(yield* claim(p.actor, "alerts." + row.kind, now))) continue
        const action = credential ? "Review Credentials and confirm the replacement."
          : row.kind === "backup_failed" ? "Check backup storage and the service logs." : "Open bot Diagnostics and review callback delivery."
        notices.push({ actor: p.actor, kind: "alerts", text: [
          (critical ? "Critical · " : "") + row.kind.replaceAll("_", " ") + " × " + row.n,
          row.botId && "Bot · " + row.botId, "Reference · " + row.id, action,
        ].filter(Boolean).join("\n") })
      }
      if (quiet || p.severity === 2) continue
      const lines = warnings.filter((item) => item.mask & p.categories).map((item) => item.line)
      if (lines.length && (yield* claim(p.actor, "alerts", now))) {
        const text = ["Gateway alert · last 15 minutes", ...lines,
          reference && "Latest incident · " + reference.requestId, "Check Activity and the sanitized logs."].filter(Boolean).join("\n")
        notices.push({ actor: p.actor, kind: "alerts", text })
      }
      if ((p.categories & 4) && expiryText && (yield* claim(p.actor, "expiry", periodStart(now, "daily")))) {
        notices.push({ actor: p.actor, kind: "expiry", text: expiryText })
      }
    }
    return notices
  }).pipe(sql.withTransaction, protect)

  // A removed owner's old subscriptions must not reactivate on later promotion.
  yield* sql`DELETE FROM subscriptions WHERE actor NOT IN ${sql.in([...settings.admins])}
    AND actor NOT IN (SELECT id FROM members WHERE role = 'owner' AND status = 'active')`.pipe(protect)
  return Reports.of({ usage, summary, settings: preferencesFor, filter, toggle, refusal, due })
}))
