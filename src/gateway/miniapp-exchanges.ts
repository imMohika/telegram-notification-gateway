import { Effect, Redacted, Schema } from "effect"
import { Channels } from "../inbound/channels.ts"
import { Intake } from "../inbound/intake.ts"
import { BotToken } from "../security/vault.ts"
import { Registry } from "../services/contracts.ts"
import { Diagnostics } from "../services/diagnostics.ts"
import { invalid } from "../services/registry/schema.ts"

const webhook = Schema.decodeUnknownEffect(Schema.Struct({
  initData: Schema.NonEmptyString, url: Schema.NonEmptyString,
}), { onExcessProperty: "error" })
const tokenInput = Schema.decodeUnknownEffect(Schema.Struct({
  initData: Schema.NonEmptyString, token: BotToken,
}), { onExcessProperty: "error" })
const claim = Schema.decodeUnknownEffect(Schema.Struct({ initData: Schema.NonEmptyString }), { onExcessProperty: "error" })

// The shared Mini App handler has verified initData and charged admission.
// The bot, destination chat, delivery mode and send flag come from the review.
export const miniAppExchange = Effect.fnUntraced(function* (
  purpose: string, exchangeId: string, actor: string, body: unknown,
) {
  const code = { exchangeId, actor }
  if (purpose === "claim") {
    yield* claim(body).pipe(Effect.mapError(invalid))
    const token = yield* (yield* Registry).claim(code)
    return Response.json({ ok: true, result: { token: Redacted.value(token) } })
  }
  if (purpose === "webhook") {
    const { url } = yield* webhook(body).pipe(Effect.mapError(invalid))
    const key = yield* (yield* Channels).exchange(code, { url })
    return Response.json({ ok: true, result: { signing_key: Redacted.value(key) } })
  }
  const { token } = yield* tokenInput(body).pipe(Effect.mapError(invalid))
  if (purpose === "enroll") {
    yield* (yield* Registry).enroll(code, Redacted.make(token))
    return Response.json({ ok: true, result: { status: "pending" } }, { status: 202 })
  }
  if (purpose === "intake") return yield* (yield* Intake).redeem({ code, token: Redacted.make(token) })
  if (purpose !== "diagnostics") return yield* invalid()
  yield* (yield* Diagnostics).exchange(code, Redacted.make(token))
  return Response.json({ ok: true, result: true })
})
