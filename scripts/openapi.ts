import { JsonSchema, Schema } from "effect"
import { methods, type Method } from "../src/services/contracts.ts"
import { schemas } from "../src/telegram/schema.ts"

// The same Effect schemas decode normalized HTTP requests in production.
// Wire-specific file references and cross-field checks remain in the decoder.
const ref = (name: string) => ({ $ref: "#/components/schemas/" + name })
const json = (schema: object) => ({ "application/json": { schema } })
const text = { type: "string" }
const secret = { ...text, writeOnly: true }
const object = (properties: Record<string, unknown>) => ({
  type: "object", properties, required: Object.keys(properties), additionalProperties: false,
})
const reply = (description: string, schema: object = ref("Success")) => ({ description, content: json(schema) })
const problem = reply("Local or Telegram error. Check X-Request-Id before retrying.", ref("Failure"))
const envelope = (result: object) => object({ ok: { const: true }, result })
const path = (name: string, schema: object, description: string) => ({ name, in: "path", required: true, description, schema })
const param = (name: string) => ({ $ref: "#/components/parameters/" + name })
const sharedSchemas: Record<string, unknown> = {}
const requestSchemas = Object.fromEntries(methods.map((method) => {
  const { schema, definitions } = Schema.toJsonSchemaDocument(schemas[method], { onExcessProperty: "error" })
  if (Object.keys(definitions).length) {
    const doc = JsonSchema.toMultiDocumentOpenApi3_1({ dialect: "draft-2020-12", schemas: [schema], definitions })
    Object.assign(sharedSchemas, doc.definitions)
    return [method, doc.schemas[0]]
  }
  return [method, method === "getMe" ? object({}) : schema]
}))

const descriptions: Record<Method, string> = {
  getMe: "Verify identity without sending a notification.",
  sendMessage: "Send plain or formatted text, or invoke a named template with variables.",
  sendRichMessage: "Send HTML, Markdown or explicit rich blocks as one notification. Use blocks for media-restricted grants.",
  sendPhoto: "Send one photo using a file ID, HTTPS URL or upload.",
  sendDocument: "Send one document using a file ID, HTTPS URL or upload.",
  sendMediaGroup: "Send 2–10 items. Group photos with videos, or use one audio or document type. Each item consumes quota.",
  editMessageText: "Edit an owned text message from the last 30 days. Requires a numeric chat ID.",
  editMessageReplyMarkup: "Replace or clear buttons on an owned message. Requires a numeric chat ID.",
  getUpdates: "Read this caller's local callback inbox. A higher offset acknowledges prior updates.",
  answerCallbackQuery: "Answer an owned pending callback once before its deadline.",
}
const routes: Record<string, unknown> = {}
for (const method of methods) {
  const schema = ref(method)
  const write = method.startsWith("send") || method.startsWith("edit")
  const media = ["sendPhoto", "sendDocument", "sendMediaGroup", "sendRichMessage"].includes(method)
  for (const prefix of [false, true]) {
    const name = (prefix ? "keyed_" : "") + method
    const async = method === "sendMessage" && !prefix
    const shared = {
      summary: descriptions[method],
      security: prefix ? [] : [{}, { relayBearer: [] }],
      responses: {
        "200": reply("Telegram envelope or completed receipt", async ? { anyOf: [ref("Success"), ref("Receipt")] } : ref("Success")),
        default: problem,
      },
    }
    routes[(prefix ? "/r/{relayKey}" : "") + "/bot{token}/" + method] = {
      parameters: [
        param("token"), ...(prefix ? [param("relayKey")] : []), ...(write ? [param("idempotency")] : []),
        ...(method === "getMe" ? [] : [{
          name: "fields", in: "query", style: "form", explode: true, schema,
          description: "Use individual query parameters. JSON-encode structured field values. Do not repeat fields across sources.",
        }]),
      ],
      get: { ...shared, operationId: "get_" + name },
      post: {
        ...shared, operationId: "post_" + name,
        ...(async && {
          parameters: [param("prefer"), param("deliverAt")],
          responses: { ...shared.responses, "202": reply("Pending delivery", ref("Receipt")) },
        }),
        requestBody: {
          description: "Normalized fields. Structured form fields use JSON strings. Multipart uploads use a media slot or unique attach:// references.",
          content: {
            ...json(schema), "application/x-www-form-urlencoded": { schema },
            "multipart/form-data": { schema: media ? {
              type: "object", additionalProperties: { type: "string" },
              description: "Include text fields as in the JSON schema and binary parts under matching names.",
            } : schema },
          },
        },
      },
    }
  }
}

for (const [purpose, description, result] of [
  ["bots", "Submit a token for owner approval", object({ status: { const: "pending" } })],
  ["credentials", "Claim a credential once", object({ token: text })],
  ["webhooks", "Exchange a public HTTPS receiver URL for its signing key", object({ signing_key: text })],
  ["intake", "Enable or disable Telegram callback intake for the approved relay", object({ enabled: { type: "boolean" } })],
  ["diagnostics", "Perform the reviewed temporary relay check", { const: true }],
] as const) {
  routes["/exchange/" + purpose] = { post: {
    summary: description, operationId: "exchange_" + purpose, security: [{ exchangeCode: [] }],
    ...(purpose !== "credentials" && { requestBody: {
      required: true, content: json(object(purpose === "webhooks" ? { url: { ...secret, format: "uri" } } : { token: secret })),
    } }),
    responses: { [purpose === "bots" ? 202 : 200]: reply(description, envelope(result)), default: problem },
  } }
}

routes["/telegram/{opaqueId}"] = { post: {
  operationId: "telegramIntake", summary: "Telegram webhook for an enabled bot. Only authorized callback queries produce events.",
  security: [{ telegramSecret: [] }], parameters: [path("opaqueId", secret, "Per-bot secret path segment")],
  requestBody: { required: true, content: json({ type: "object", required: ["update_id"], properties: {
    update_id: { type: "integer" }, callback_query: { type: "object" },
  } }) },
  responses: { "200": { description: "Empty or inline answerCallbackQuery response" }, default: problem },
} }
for (const probe of ["live", "ready"]) {
  routes["/health/" + probe] = { get: {
    operationId: "health_" + probe, summary: "Private process probe",
    responses: { "200": reply("Healthy", object({ ok: { const: true } })), default: problem },
  } }
}
routes["/metrics"] = { get: {
  operationId: "metrics", summary: "Private Prometheus metrics when enabled", security: [{ metricsToken: [] }],
  responses: { "200": { description: "Bounded telemetry", content: { "text/plain": { schema: text } } }, default: problem },
} }

export const openapi = {
  openapi: "3.1.0",
  info: {
    title: "Telegram Notification Gateway", version: "1.5.0",
    description: "Always use HTTPS. Every bot path contains an approved real relay token or a virtual managed token. Required relay keys use either a bearer header or the path prefix. All other modes reject keys. Never record URLs or payloads. Health and metrics are internal only. Local failures follow the Telegram envelope. See SPEC.md for semantic policy checks and callback provenance.",
  },
  paths: routes,
  components: {
    securitySchemes: {
      relayBearer: { type: "http", scheme: "bearer", description: "Only for a required relay key without the path prefix" },
      exchangeCode: { type: "http", scheme: "bearer", description: "Owner-issued single-use code for this operation" },
      telegramSecret: { type: "apiKey", in: "header", name: "X-Telegram-Bot-Api-Secret-Token" },
      metricsToken: { type: "http", scheme: "bearer" },
    },
    parameters: {
      token: path("token", { ...secret, pattern: "^[1-9][0-9]{0,15}:[A-Za-z0-9_-]{1,128}$" }, "Approved relay or virtual token, keep the colon literal"),
      relayKey: path("relayKey", secret, "Required relay key. Omit the Authorization header."),
      idempotency: { in: "header", name: "Idempotency-Key", schema: { ...text, pattern: "^[A-Za-z0-9._~:-]{1,128}$" } },
      prefer: { in: "header", name: "Prefer", schema: { enum: ["respond-async", "status-only", "cancel"] },
        description: "Requires a managed virtual token, JSON POST and Idempotency-Key. Use identical input for inspection or cancellation." },
      deliverAt: { in: "header", name: "X-Deliver-At", schema: { type: "integer", minimum: 1 },
        description: "Optional asynchronous delivery instant in UTC Unix seconds, up to 30 days ahead." },
    },
    schemas: {
      ...sharedSchemas, ...requestSchemas, Success: envelope({}),
      Failure: { type: "object", required: ["ok", "error_code", "description"], properties: {
        ok: { const: false }, error_code: { type: "integer" }, description: text, parameters: { type: "object" },
      } },
      Receipt: envelope({ type: "object", required: ["delivery_id", "state", "attempts", "status"], properties: {
        delivery_id: text, state: { enum: ["queued", "sending", "failed", "cancelled", "unknown", "rejected", "delivered"] },
        attempts: { type: "integer" }, status: { type: ["integer", "null"] }, next_at: { type: "integer" },
      } }),
    },
  },
}

export const serialized = JSON.stringify(openapi, null, 2) + "\n"
if (import.meta.main) await Bun.write(new URL("../openapi.json", import.meta.url), serialized)
