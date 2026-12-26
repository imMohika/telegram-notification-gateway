import { Clock, Context, DateTime, Effect, Layer, Schema } from "effect"
import { SqlClient } from "effect/sql"
import { GatewayError, Settings, type Result } from "./contracts.ts"
import { protect } from "./registry/schema.ts"
import { roleFor } from "./roles.ts"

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
const Preferences = Schema.Struct({
  actor: Schema.String,
  revision: Schema.Int,
  daily: Flag,
  weekly: Flag,
  alerts: Flag,
})
const preferences = Schema.decodeUnknownEffect(Schema.Array(Preferences))
type Preferences = typeof Preferences.Type
interface Notice {
  actor: string
  kind: Subscription | "expiry"
  text: string
}
const forbidden = () => new GatewayError({ kind: "Forbidden" })

export class Reports extends Context.Service<Reports, {
  summary: (actor: string, period: Period) => Result<string>
  settings: (actor: string) => Result<Preferences>
  toggle: (actor: string, revision: number, option: Subscription) => Result<void>
  refusal: Effect.Effect<void>
  due: Result<readonly Notice[]>
}>()("gateway/Reports") {}

export const ReportsLive = Layer.effect(Reports, Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  const settings = yield* Settings
  const owner = (actor: string) => settings.admins.has(actor)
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
    if (!owner(actor)) return yield* forbidden()
    const [saved] = yield* sql`SELECT * FROM subscriptions WHERE actor = ${actor}`
      .pipe(Effect.flatMap(preferences), protect)
    return saved ?? { actor, daily: 0, weekly: 0, alerts: 0, revision: 0 }
  })

  const toggle = Effect.fn("Reports.toggle")(function* (actor: string, revision: number, option: Subscription) {
    if (!owner(actor) || !options.includes(option)) return yield* forbidden()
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
    if (!roleFor(settings, actor)) return yield* forbidden()
    const end = periodStart(yield* Clock.currentTimeMillis, period)
    return yield* format(period, end - periods[period], end)
  })

  // Claim each notice before network I/O. A crash may skip a notice, never
  // duplicate an uncertain notification or block the gateway on Telegram.
  const due = Effect.gen(function* () {
    const subscribers = yield* sql`SELECT * FROM subscriptions WHERE daily OR weekly OR alerts`
      .pipe(Effect.flatMap(preferences))
    const notices: Notice[] = []
    if (!subscribers.length) return notices
    const now = yield* Clock.currentTimeMillis
    sweep(now)
    const claim = Effect.fnUntraced(function* (actor: string, kind: Notice["kind"], slot: number) {
      const delay = kind === "alerts" ? windowMs : 1
      const rows = yield* sql`INSERT INTO notice_history (actor, kind, slot) VALUES (${actor}, ${kind}, ${slot})
        ON CONFLICT (actor, kind) DO UPDATE SET slot = excluded.slot
        WHERE notice_history.slot <= excluded.slot - ${delay} RETURNING slot`
      return rows.length > 0
    })
    let alertText = ""
    let expiryText = ""
    if (subscribers.some((p) => p.alerts && owner(p.actor))) {
      const t = yield* totals(now - windowMs + 1, now + 1)
      const denied = t.denied + [...refused.values()].reduce((sum, n) => sum + n, 0)
      const reasons = [
        denied >= 5 && `${denied} denied requests`,
        t.throttled >= 3 && `${t.throttled} rate limits`,
        t.failures >= 3 && `${t.failures} failures`,
        t.uncertain > 0 && `${t.uncertain} unknown delivery outcomes`,
      ].filter(Boolean)
      if (reasons.length) alertText = "Gateway alert · last 15 minutes\n" + reasons.join("\n") +
        "\nCheck Activity and the sanitized logs."
      const expiring = yield* sql<{ id: string; label: string; total: number }>`
        SELECT id, label, count(*) OVER () AS total FROM credentials WHERE status = 'active'
        AND expiresAt > ${now} AND expiresAt <= ${now + 3 * day} ORDER BY expiresAt, id LIMIT 8`
      if (expiring[0]) expiryText = `Credentials expiring in the next 72 hours · ${expiring[0].total}\n` +
        expiring.map((row) => row.label + " · " + row.id.slice(0, 8)).join("\n") + "\nReview Credentials before rotation."
    }
    for (const p of subscribers) {
      if (!owner(p.actor)) continue
      for (const period of ["daily", "weekly"] as const) {
        const end = periodStart(now, period)
        if (p[period] && (yield* claim(p.actor, period, end))) {
          notices.push({ actor: p.actor, kind: period, text: yield* format(period, end - periods[period], end) })
        }
      }
      if (p.alerts && alertText && (yield* claim(p.actor, "alerts", now))) {
        notices.push({ actor: p.actor, kind: "alerts", text: alertText })
      }
      if (p.alerts && expiryText && (yield* claim(p.actor, "expiry", periodStart(now, "daily")))) {
        notices.push({ actor: p.actor, kind: "expiry", text: expiryText })
      }
    }
    return notices
  }).pipe(sql.withTransaction, protect)

  // A removed owner's old subscriptions must not reactivate on later promotion.
  yield* sql`DELETE FROM subscriptions WHERE actor NOT IN ${sql.in([...settings.admins])}`.pipe(protect)
  return Reports.of({ summary, settings: preferencesFor, toggle, refusal, due })
}))
