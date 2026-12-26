import { Effect, Schema } from "effect"
import { GatewayError, methods, type Method, type Payload } from "../services/contracts.ts"
import { invalid, mediaType, oversized, readJson, readText, strictJson, textLimit } from "./json.ts"
import { decodeFields } from "./schema.ts"
import { richMedia } from "./rich.ts"
import { inspect } from "./inspection.ts"
import { readMultipart, type Upload } from "./uploads.ts"

const methodByName = new Map(methods.map((method) => [method.toLowerCase(), method]))
export function readMethod(name: string) {
  const method = methodByName.get(name.toLowerCase())
  return method ? Effect.succeed(method) : Effect.fail(new GatewayError({ kind: "Forbidden" }))
}

const jsonFields = new Set([
  "entities", "link_preview_options", "caption_entities", "media", "reply_parameters", "variables",
  "reply_markup", "allowed_updates", "rich_message",
])
const booleanFields = new Set([
  "disable_notification", "disable_web_page_preview", "protect_content", "disable_content_type_detection",
  "show_caption_above_media", "has_spoiler", "show_alert",
])
const integerFields = new Set(["message_id", "message_thread_id", "offset", "limit", "timeout"])
const isJsonObject = Schema.is(Schema.Record(Schema.String, Schema.Unknown))

function formValue(name: string, value: string) {
  if (jsonFields.has(name)) return strictJson(value)
  if (booleanFields.has(name)) {
    if (value === "true" || value === "1") return Effect.succeed(true)
    if (value === "false" || value === "0") return Effect.succeed(false)
  }
  if (integerFields.has(name) && /^\d+$/.test(value)) return Effect.succeed(Number(value))
  return Effect.succeed(value)
}

const decodeForm = Effect.fnUntraced(function* (
  fields: Record<string, unknown>,
  parameters: Iterable<readonly [string, string]>,
) {
  for (const [name, value] of parameters) {
    if (Object.hasOwn(fields, name)) return yield* invalid()
    fields[name] = yield* formValue(name, value)
  }
})

const urlFields = (fields: Record<string, unknown>, source: string) =>
  Effect.try({
    try: () => {
      // URLSearchParams alone substitutes malformed UTF-8 and percent sequences.
      decodeURIComponent(source)
      return new URLSearchParams(source)
    },
    catch: invalid,
  }).pipe(Effect.flatMap((parts) => decodeForm(fields, parts)))

const readFields = Effect.fnUntraced(function* (request: Request, method: Method) {
  const fields: Record<string, unknown> = Object.create(null)
  const query = new URL(request.url).search
  if (Buffer.byteLength(query) > textLimit) return yield* oversized()
  if (query) yield* urlFields(fields, query)
  let files = new Map<string, Upload>()
  const direct = new Set<string>()
  if (request.method === "GET") {
    if (request.body || Number(request.headers.get("content-length")) > 0) return yield* invalid()
  } else if (request.method === "POST") {
    switch (mediaType(request)) {
      case "application/json": {
        const body = yield* readJson(request)
        if (!isJsonObject(body)) return yield* invalid()
        for (const [key, value] of Object.entries(body)) {
          if (Object.hasOwn(fields, key)) return yield* invalid()
          fields[key] = value
        }
        break
      }
      case "application/x-www-form-urlencoded": {
        yield* urlFields(fields, yield* readText(request))
        break
      }
      case "multipart/form-data": {
        const parts = yield* readMultipart(request)
        yield* decodeForm(fields, parts.fields)
        files = parts.files
        for (const name of files.keys()) {
          if (Object.hasOwn(fields, name)) return yield* invalid()
          // SDKs may upload directly as "document", or refer to an independent
          // file part by attach://name. Validate both through the same schema.
          if ((method === "sendPhoto" && name === "photo") ||
              (method === "sendDocument" && (name === "document" || name === "thumbnail"))) {
            direct.add(name)
            fields[name] = "attach://" + name
          }
        }
        break
      }
      case undefined:
        if ((yield* readText(request)).length === 0) break
        return yield* new GatewayError({ kind: "UnsupportedMedia" })
      default:
        return yield* new GatewayError({ kind: "UnsupportedMedia" })
    }
  } else {
    return yield* new GatewayError({ kind: "MethodNotAllowed" })
  }
  return { fields, files, direct }
})

type Decoded = Effect.Success<ReturnType<typeof decodeFields>>

// Only media slots can authorize an upload. Text or captions beginning with
// attach:// must never make an otherwise unused part valid.
function validateAttachments(input: Decoded, files: ReadonlyMap<string, Upload>) {
  const remaining = new Set(files.keys())
  const take = (ref: string) => !ref.startsWith("attach://") || remaining.delete(ref.slice("attach://".length))
  if ("photo" in input && !take(input.photo)) return false
  if ("document" in input && !take(input.document)) return false
  if ("thumbnail" in input && input.thumbnail && !take(input.thumbnail)) return false
  if ("media" in input || "rich_message" in input) {
    for (const item of "media" in input ? input.media : richMedia(input.rich_message)) {
      if (!take(item.media)) return false
      if ("thumbnail" in item && item.thumbnail && !take(item.thumbnail)) return false
    }
  }
  return remaining.size === 0
}

export const parsePayload = Effect.fn("Telegram.parsePayload")(function* (request: Request, method: Method) {
  const { fields, files, direct } = yield* readFields(request, method)
  return yield* preparePayload(method, fields, files, direct)
})

// The simulator uses the same decoding, normalization and inspection as HTTP.
export const preparePayload = Effect.fnUntraced(function* (
  method: Method, fields: Record<string, unknown>,
  files: ReadonlyMap<string, Upload> = new Map(), direct: ReadonlySet<string> = new Set(),
): Effect.fn.Return<Payload, GatewayError> {
  const input = yield* decodeFields(method, fields)
  if (!validateAttachments(input, files)) return yield* invalid()
  // The gateway owns the update stream and resolves answer IDs locally.
  // Neither consumer request is a dispatchable Bot API request.
  if ("offset" in input) {
    const { offset, limit, timeout } = input
    return { chatId: null, units: 0, body: null, poll: { offset, limit, timeout } }
  }
  if ("callback_query_id" in input) {
    return { chatId: null, units: 0, body: null, answer: input, inspection: inspect(input, files) }
  }
  if (!("chat_id" in input)) return { chatId: null, units: 0, body: null } satisfies Payload

  const id = input.chat_id
  const chatId = typeof id === "string" && id.startsWith("@") ? id : String(Number(id))
  const units = "media" in input ? input.media.length : 1
  const data = { ...input, chat_id: chatId }

  const attributes = {
    chatId, units,
    inspection: inspect(input, files),
    ...("reply_markup" in input ? { markup: input.reply_markup } : {}),
    ...("message_id" in input ? { messageId: input.message_id } : {}),
    ...("message_thread_id" in input ? { threadId: input.message_thread_id } : {}),
  }
  if (!files.size) return { ...attributes, body: JSON.stringify(data) }
  const body = new FormData()
  for (const [key, value] of Object.entries(data)) {
    if (!direct.has(key)) body.append(key, typeof value === "string" ? value : JSON.stringify(value))
  }
  for (const [key, file] of files) body.append(key, file.blob, file.name)
  return { ...attributes, body }
})
