import { Effect, Option } from "effect"
import { GatewayError, Registry } from "../services/contracts.ts"
import { Reports, type Days, type UsageScope, type Period, type Subscription } from "../services/reports.ts"
import { back, button, Operator, timestamp, prompt, type Button, type Render, type Step } from "./ui.ts"

const unavailable = () => new GatewayError({ kind: "Unavailable" })

export const usage = Effect.fn("controller.usage")(function* (
  cancel: Step, scope: UsageScope = {}, label = "Gateway", days: Days = 1,
): Render {
  const reports = yield* Effect.serviceOption(Reports)
  if (Option.isNone(reports)) return yield* unavailable()
  const data = yield* reports.value.usage(yield* Operator, days, scope)
  const { values, start, sent, denied, failed, limited, unknown } = data
  const tick = (i: number) => days === 1 ? String(i).padStart(2, "0") + ":00"
    : timestamp(start + i * 86_400_000).slice(5, 10)
  const title = label + " · Usage"
  const detail = "Accepted sends by " + (days === 1 ? "hour" : "day") + " · UTC"
  const rows = [
    ([1, 7, 30] as const).map((n) => button((n === days ? "✓ " : "") + (n === 1 ? "Today" : n + " days"),
      usage(cancel, scope, label, n))),
    [button("Refresh", usage(cancel, scope, label, days)), back(cancel)],
  ]
  return {
    text: [
      title, detail, values.map((count, i) => tick(i) + " · " + count).join("\n"),
      `Sent · ${sent}\nDenied · ${denied}\nFailed · ${failed}\nRate limited · ${limited}\nDelivery unknown · ${unknown}`,
    ].join("\n\n"),
    widget: {
      title, detail, rows,
      metrics: [["Sent", sent], ["Denied", denied], ["Failed", failed], ["Limited", limited], ["Unknown", unknown]],
      chart: { values, first: tick(0), last: tick(values.length - 1) },
    },
    rows,
  }
})

export const reports = Effect.fn("controller.reports")(function* (home: Step): Render {
  const actor = yield* Operator
  const role = (yield* (yield* Registry).member(actor))?.role
  if (!role) return yield* new GatewayError({ kind: "Forbidden" })
  const services = yield* Effect.serviceOption(Reports)
  if (Option.isNone(services)) return yield* unavailable()
  const service = services.value
  const summary = (period: Period): Step => Effect.map(service.summary(actor, period), (text) => {
    const rows = [[back(reports(home))]]
    const [title, ...lines] = text.split("\n\n")
    return { text, rows, widget: { title: title!, detail: lines.join("\n"), rows } }
  })
  const rows: Button[][] = [
    [button("Usage chart", usage(reports(home)))],
    [button("Yesterday", summary("daily")), button("Last week", summary("weekly"))],
  ]
  const navigation = [...rows, [back(home)]]
  if (role === "owner") {
    const preferences = yield* service.settings(actor)
    const toggle = (name: Subscription, label: string) => button(
      label + (preferences[name] ? " · On" : " · Off"),
      service.toggle(actor, preferences.revision, name).pipe(Effect.andThen(reports(home))),
    )
    rows.push([toggle("daily", "Daily"), toggle("weekly", "Weekly")], [toggle("alerts", "Alerts")])
    rows.push([button("Alert filters", notifications(home))])
  }
  rows.push([back(home)])
  return {
    widget: {
      title: "Usage reports · UTC", rows: navigation,
      detail: role === "owner" ? "Use Keyboard view to change subscriptions." : "View recent and completed periods.",
    },
    text: [
      "Usage reports · UTC",
      "Review completed days and Monday–Sunday weeks. Each accepted send counts once, including albums.",
      ...(role === "owner" ? [
        "Choose which reports to receive privately. Your choices affect only you.",
        "Alerts cover expiring credentials, denials, rate limits, repeated failures and unknown delivery.",
      ] : []),
    ].join("\n\n"),
    rows,
  }
})

export const notifications = Effect.fn("controller.notifications")(function* (home: Step): Render {
  const actor = yield* Operator
  const services = yield* Effect.serviceOption(Reports)
  if (Option.isNone(services)) return yield* unavailable()
  const service = services.value
  const prefs = yield* service.settings(actor)
  const { categories, severity, quietStart, quietEnd, revision } = prefs
  const self = notifications(home)
  const save = (changes: Partial<import("../services/reports.ts").Filters>) =>
    service.filter(actor, revision, { categories, severity, quietStart, quietEnd, ...changes }).pipe(Effect.andThen(self))
  const toggle = (name: Subscription, label: string) => button(label + (prefs[name] ? " · On" : " · Off"),
    service.toggle(actor, revision, name).pipe(Effect.andThen(self)))
  const category = (mask: number, label: string) => button(label + (categories & mask ? " · On" : " · Off"),
    save({ categories: categories ^ mask }))
  const quiet = (): Step => prompt("Send start and end hours in UTC, e.g. 22-7. Equal hours disable quiet time.", self, (input) => {
    const match = /^([01]?\d|2[0-3])-([01]?\d|2[0-3])$/.exec(input)
    return match ? save({ quietStart: Number(match[1]), quietEnd: Number(match[2]) }) : quiet()
  })
  return {
    text: [
      "Private notifications · UTC",
      "Daily and weekly reports are independent of alerts. Select alert categories and minimum severity.",
      "Critical disconnections and backup failures bypass quiet hours. Other alerts use a 15-minute window.",
      quietStart === quietEnd ? "Quiet hours off" : `Quiet · ${quietStart}:00 to ${quietEnd}:00 UTC`,
    ].join("\n\n"),
    rows: [
      [toggle("daily", "Daily"), toggle("weekly", "Weekly"), toggle("alerts", "Alerts")],
      [category(1, "Access"), category(2, "Delivery")],
      [category(4, "Credentials"), category(8, "Backup")],
      [button("Severity · " + ["All", "Warning+", "Critical"][severity],
        save({ severity: severity === 0 ? 1 : severity === 1 ? 2 : 0 })), button("Quiet hours", quiet())],
      [back(home)],
    ],
  }
})
