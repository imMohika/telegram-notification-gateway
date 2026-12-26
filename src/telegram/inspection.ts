import type { Effect } from "effect"
import type { Inspection, MediaType } from "../services/rules.ts"
import type { decodeFields } from "./schema.ts"
import type { Upload } from "./uploads.ts"

type Validated = Effect.Success<ReturnType<typeof decodeFields>>

// Conservative plain-text checks also catch bare hostnames, email addresses
// and common Unicode spellings of dots. Markup can conceal links after parsing.
const urlLike = /[a-z][a-z\d+.-]{0,31}:\/\/|(?:https?|mailto|tel|tg|data):|[\p{L}\p{N}_-][.\u3002](?:\p{L}{2}|xn--)|(?:\d{1,3}\.){3}\d{1,3}/iu
export function containsUrl(value: string) {
  return urlLike.test(value.normalize("NFKC").replace(/\p{Cf}/gu, ""))
}

const linkKinds = new Set(["url", "text_link", "email", "text_mention", "mention", "phone_number"])
const visibleText = new Set(["text", "caption", "quote", "title", "performer", "first_name", "last_name"])

// Inspect only decoded fields. The schema bounds nesting and rejects unknown
// keys, including those in album captions, reply quotes and text entities.
export function inspect(input: Validated, files: ReadonlyMap<string, Upload>): Inspection {
  let markup = false
  let formatting = false
  let urls = false
  const visit = (record: object) => {
    for (const [key, value] of Object.entries(record)) {
      if (key === "parse_mode" || key === "quote_parse_mode") markup = true
      if (key === "entities" || key === "caption_entities" || key === "quote_entities") formatting = true
      if (key === "url" || (key === "type" && linkKinds.has(value)) ||
        (visibleText.has(key) && typeof value === "string" && containsUrl(value))) urls = true
      if (key !== "variables" && value && typeof value === "object") visit(value)
    }
  }
  visit(input)
  const media: MediaType[] = []
  let known = true
  function add(type: MediaType, reference: string) {
    media.push(type)
    if (!reference.startsWith("attach://")) known = false
    if (/^https:\/\//i.test(reference)) urls = true
  }
  if ("photo" in input) add("photo", input.photo)
  if ("document" in input) add("document", input.document)
  if ("media" in input) {
    for (const item of input.media) {
      add(item.type, item.media)
      if ("thumbnail" in item && item.thumbnail) add("photo", item.thumbnail)
    }
  }
  if ("thumbnail" in input && input.thumbnail) add("photo", input.thumbnail)
  let bytes = 0
  for (const { blob } of files.values()) bytes += blob.size
  return {
    formatting: markup || formatting,
    markup, urls, media, uploadBytes: known ? bytes : null,
    reply: "reply_parameters" in input,
    ...("template" in input ? { template: {
      name: input.template, variables: input.variables ?? {},
      ...("disable_notification" in input ? { disableNotification: input.disable_notification } : {}),
      ...("protect_content" in input ? { protectContent: input.protect_content } : {}),
    } } : {}),
  }
}
