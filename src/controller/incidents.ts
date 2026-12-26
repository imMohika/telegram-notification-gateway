import { Effect, Schema } from "effect"
import { Registry, type HistoryQuery } from "../services/contracts.ts"
import { protect } from "../services/registry/schema.ts"
import { administration } from "./administration.ts"
import { diagnostics } from "./diagnostics.ts"
import { back, button, pageSize, pagination, timestamp, type Render, type Step } from "./ui.ts"

type Scope = Pick<HistoryQuery, "botId" | "credentialId">
const action = {
  backup_failed: "Check backup storage, permissions and service logs.",
  credential_rotated: "Check that the application uses the replacement before the overlap ends.",
  replacement_used: "The replacement was authorized. Review the previous version’s last use.",
  bot_disconnected: "Verify Telegram authentication before replacing a token.",
  webhook_failed: "Review callback delivery. Check the consumer before retrying events.",
}
const kinds = Object.keys(action) as Array<keyof typeof action>
const Entries = Schema.Array(Schema.Struct({
  id: Schema.String, at: Schema.Int, kind: Schema.Literals(kinds),
  botId: Schema.NullOr(Schema.String), credentialId: Schema.NullOr(Schema.String),
}))
const label = (event: typeof Entries.Type[number]) => event.kind.replaceAll("_", " ")

export const incidents = Effect.fn("controller.incidents")(function* (
  scope: Scope, cancel: Step, activity: (scope: Scope, back: Step) => Step, index = 0,
): Render {
  const { db: { sql } } = yield* administration
  const entries = yield* sql`SELECT id, at, kind, botId, credentialId FROM incidents WHERE 1
    ${scope.botId ? sql`AND botId = ${scope.botId}` : sql``}
    ${scope.credentialId ? sql`AND credentialId = ${scope.credentialId}` : sql``}
    ORDER BY at DESC, rowid DESC LIMIT ${pageSize + 1} OFFSET ${index * pageSize}`
    .pipe(Effect.flatMap(Schema.decodeUnknownEffect(Entries)), protect)
  const { bots, credentials } = yield* (yield* Registry).snapshot()
  const here = incidents(scope, cancel, activity, index)
  const lines = ["Incidents · UTC", "Match the reference from a private notice with the corresponding service log."]
  if (!entries.length) lines.push("No incidents in this view.")
  const rows = entries.slice(0, pageSize).map((event) => {
    const bot = bots.find((item) => item.id === event.botId)
    const grant = credentials.find((item) => item.id === event.credentialId)
    const context: Scope = {
      ...(bot && { botId: bot.id }),
      ...(grant && { credentialId: grant.id }),
    }
    const subject = [bot && "@" + bot.username, grant?.label].filter(Boolean).join(" · ")
    const title = label(event) + " · " + event.id.slice(0, 8)
    const summary = [timestamp(event.at) + " · " + label(event), subject, "Reference · " + event.id].filter(Boolean).join("\n")
    lines.push(summary)
    const detail: Step = Effect.sync(() => ({
      text: summary + "\n\n" + action[event.kind],
      rows: [
        ...(bot?.status === "active" ? [[button("Diagnostics",
          diagnostics(bot, grant?.botIds.includes(bot.id) ? grant.id : null, detail))]] : []),
        ...(bot || grant ? [[button("Activity", activity(context, detail))]] : []),
        [back(here)],
      ],
    }))
    return [button(title, detail)]
  })
  rows.push(...pagination(index, entries.length > pageSize, (n) => incidents(scope, cancel, activity, n)))
  rows.push([back(cancel)])
  return { text: lines.join("\n\n"), rows }
})
