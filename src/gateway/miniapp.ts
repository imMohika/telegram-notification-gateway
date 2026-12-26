import { createHmac, randomBytes, timingSafeEqual } from "node:crypto"
import { readFileSync } from "node:fs"
import { Clock, Effect, Redacted, Schema } from "effect"
import { Reader } from "../services/members.ts"
import { miniAppExchange } from "./miniapp-exchanges.ts"
import { explore, explorePage } from "./miniapp-explore.ts"
import { permissions, permissionsPage } from "./miniapp-permissions.ts"
import { GatewayError, Registry, Settings, type Secret } from "../services/contracts.ts"
import { Limits } from "../services/limits.ts"
import { readJson } from "../telegram/index.ts"

const bridge = readFileSync(new URL("./miniapp-bridge.js", import.meta.url), "utf8")
const exchangePage = readFileSync(new URL("./miniapp.html", import.meta.url), "utf8")
const route = /^\/miniapp\/(claim|enroll|webhook|intake|diagnostics|permissions|activity|simulator)\/([a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12})$/
const unauthorized = () => new GatewayError({ kind: "Unauthorized" })
const bad = () => new GatewayError({ kind: "BadRequest" })
const launch = Schema.NonEmptyString.check(Schema.isMaxLength(16_384))
const isInput = Schema.is(Schema.Record(Schema.String, Schema.Unknown))
const user = Schema.fromJsonString(Schema.Struct({ id: Schema.Int.check(Schema.isGreaterThan(0)) }))

// https://core.telegram.org/bots/webapps#validating-data-received-via-the-mini-app
const verify = Effect.fnUntraced(function* (raw: string, token: Secret) {
  const fields = new URLSearchParams(raw)
  const hash = fields.get("hash")
  if (!hash || !/^[a-f0-9]{64}$/.test(hash) || !fields.get("query_id") ||
    new Set(fields.keys()).size !== fields.size) return yield* unauthorized()
  fields.delete("hash")
  fields.sort()
  const lines: string[] = []
  for (const [key, value] of fields) {
    if (!/^[a-z_]+$/.test(key) || /[\r\n]/.test(value)) return yield* unauthorized()
    lines.push(key + "=" + value)
  }
  const key = createHmac("sha256", "WebAppData").update(Redacted.value(token)).digest()
  const expected = createHmac("sha256", key).update(lines.join("\n")).digest()
  if (!timingSafeEqual(expected, Buffer.from(hash, "hex"))) return yield* unauthorized()
  const date = fields.get("auth_date")
  if (!date || !/^\d{10}$/.test(date)) return yield* unauthorized()
  const age = Math.floor((yield* Clock.currentTimeMillis) / 1000) - Number(date)
  if (age < 0 || age >= 300) return yield* unauthorized()
  const actor = yield* Schema.decodeUnknownEffect(user)(fields.get("user")).pipe(Effect.mapError(unauthorized))
  return String(actor.id)
})

export const miniApp = Effect.fnUntraced(function* (request: Request, url: URL) {
  const match = route.exec(url.pathname)
  if (!match) return yield* new GatewayError({ kind: "NotFound" })
  const purpose = match[1]!
  const id = match[2]!
  const interactive = purpose === "permissions" || purpose === "activity" || purpose === "simulator"
  if (request.method === "GET") {
    const nonce = randomBytes(18).toString("base64")
    const page = purpose === "permissions" ? permissionsPage : interactive ? explorePage : exchangePage
    return new Response(page.replace("{{bridge}}", () => bridge).replaceAll("{{nonce}}", nonce), { headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Content-Security-Policy": [
        "default-src 'none'", "base-uri 'none'", "form-action 'none'", "connect-src 'self'",
        "frame-ancestors https://web.telegram.org https://*.web.telegram.org",
        "script-src 'nonce-" + nonce + "'", "style-src 'nonce-" + nonce + "'",
      ].join("; "),
    } })
  }
  if (request.method !== "POST") return yield* new GatewayError({ kind: "MethodNotAllowed" })
  const settings = yield* Settings
  if (url.search || request.headers.has("authorization") ||
    request.headers.get("origin") !== settings.publicOrigin) return yield* bad()
  if (!interactive) yield* (yield* Limits).exchange
  const body = yield* readJson(request)
  if (!isInput(body) || !Schema.is(launch)(body.initData)) return yield* bad()
  const actor = yield* verify(body.initData, settings.controllerToken)
  if (interactive) {
    const registry = yield* Registry
    const session = registry.toolSessions.get(actor)
    if (!session || session.id !== id || session.tool.purpose !== purpose ||
      session.expires <= (yield* Clock.currentTimeMillis)) return yield* unauthorized()
    const member = yield* registry.member(actor)
    if (!member || member.role !== session.role || member.revision !== session.revision ||
      registry.toolSessions.get(actor) !== session) return yield* unauthorized()
    const { initData: _, ...fields } = body
    const tool = session.tool
    const action = tool.purpose === "permissions"
      ? permissions(actor, tool.target, fields, id)
      : explore(tool.purpose, actor, tool.scope, fields)
    return yield* action.pipe(Effect.provideService(Reader, actor))
  }
  return yield* miniAppExchange(purpose, id, actor, body)
})
