import { Effect, Option } from "effect"
import { GatewayError, Settings } from "../services/contracts.ts"
import { Reports, type Period, type Subscription } from "../services/reports.ts"
import { roleFor } from "../services/roles.ts"
import { back, button, Operator, type Button, type Render, type Step } from "./ui.ts"

const unavailable = () => new GatewayError({ kind: "Unavailable" })
export const reports = Effect.fn("controller.reports")(function* (home: Step): Render {
  const actor = yield* Operator
  const role = roleFor(yield* Settings, actor)
  if (!role) return yield* new GatewayError({ kind: "Forbidden" })
  const services = yield* Effect.serviceOption(Reports)
  if (Option.isNone(services)) return yield* unavailable()
  const service = services.value
  const summary = (period: Period): Step => Effect.map(service.summary(actor, period),
    (text) => ({ text, rows: [[back(reports(home))]] }))
  const rows: Button[][] = [
    [button("Yesterday", summary("daily")), button("Last week", summary("weekly"))],
  ]
  if (role === "owner") {
    const preferences = yield* service.settings(actor)
    const toggle = (name: Subscription, label: string) => button(
      label + (preferences[name] ? " · On" : " · Off"),
      service.toggle(actor, preferences.revision, name).pipe(Effect.andThen(reports(home))),
    )
    rows.push([toggle("daily", "Daily"), toggle("weekly", "Weekly")], [toggle("alerts", "Alerts")])
  }
  rows.push([back(home)])
  return {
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
