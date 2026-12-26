import { Clock, Effect } from "effect"
import type { SqlClient } from "effect/sql"

type Kind = "backup_failed" | "credential_rotated" | "replacement_used" | "bot_disconnected" | "webhook_failed"
export const incident = Effect.fn("Operations.incident")(function* (
  sql: SqlClient.SqlClient, kind: Kind, botId: string | null, credentialId: string | null, stage?: string,
) {
  const id = crypto.randomUUID()
  const at = yield* Clock.currentTimeMillis
  yield* Effect.logInfo("Gateway incident").pipe(Effect.annotateLogs({ kind, botId, credentialId, reference: id, stage: stage ?? "event" }))
  yield* sql`INSERT INTO incidents (id,at,kind,botId,credentialId) VALUES (${id},${at},${kind},${botId},${credentialId})`
}, Effect.catch(() => Effect.logWarning("Unable to record gateway incident")))
