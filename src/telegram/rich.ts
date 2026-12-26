import { Schema } from "effect"
import { mediaTypes, type MediaType } from "../services/rules.ts"

const record = Schema.is(Schema.Record(Schema.String, Schema.Unknown))
const optional = Schema.optionalKey
const flag = optional(Schema.Boolean)
const string = Schema.NonEmptyString.check(Schema.makeFilter((s) => s.isWellFormed()))
const source = string.check(Schema.isMaxCodePoints(32768))
export const httpsMedia = Schema.String.check(
  Schema.isPattern(/^https:\/\/[^\s\\]+$/i),
  Schema.makeFilter((s) => URL.canParse(s) && new URL(s).hostname.length > 0),
)
const validHttps = Schema.is(httpsMedia)
const mediaSource = (value: string) => validHttps(value) ||
  /^tg:\/\/(?:photo|video|document|audio|emoji)\?id=[\w-]{1,64}$/.test(value) ||
  /^tg:\/\/time\?unix=\d+(?:&format=[\w]+)?$/.test(value)

// Both dialects accept HTML. Only accept unambiguous inline media syntax.
// Ordinary links are independent of file sources. Buttons use reply_markup.
function validMarkup(value: string, markdown: boolean) {
  if (/<\s*tg-button/i.test(value)) return false
  for (const tag of value.matchAll(/<\s*(?:img|audio|video|tg-document)\b/gi)) {
    const attributes = value.slice(tag.index + tag[0].length)
    const match = /^\s+src\s*=\s*(?:"([^"<>]+)"|'([^'<>]+)')(?:\s+(?:tg-spoiler|alt\s*=\s*(?:"[^"<>]*"|'[^'<>]*')))*\s*\/?>/i.exec(attributes)
    if (!match || !mediaSource(match[1] ?? match[2]!)) return false
  }
  if (markdown) {
    for (const image of value.matchAll(/!\[/g)) {
      const match = /^[^\[\]\\]*\]\(\s*([^\s()\\<>]+)(?:\s+"[^"]*")?\s*\)/.exec(value.slice(image.index + 2))
      if (!match || !mediaSource(match[1]!)) return false
    }
  }
  return true
}
const html = source.check(Schema.makeFilter((s) => validMarkup(s, false)))
const markdown = source.check(Schema.makeFilter((s) => validMarkup(s, true)))
const positive = Schema.Int.check(Schema.isGreaterThan(0))
const text = Schema.suspend((): Schema.Codec<unknown> => richText)
const formula = Schema.Struct({ type: Schema.Literal("mathematical_expression"), expression: string })
const anchor = Schema.Struct({ type: Schema.Literal("anchor"), name: string })
const richText = Schema.Union([
  source, Schema.NonEmptyArray(text),
  Schema.Struct({
    type: Schema.Literals(["bold", "italic", "underline", "strikethrough", "spoiler", "subscript",
      "superscript", "marked", "code"]), text,
  }),
  Schema.Struct({ type: Schema.Literal("url"), text, url: string }),
  Schema.Struct({ type: Schema.Literal("email_address"), text, email_address: string }),
  Schema.Struct({ type: Schema.Literal("phone_number"), text, phone_number: string }),
  Schema.Struct({ type: Schema.Literal("mention"), text, username: string }),
  Schema.Struct({ type: Schema.Literal("hashtag"), text, hashtag: string }),
  Schema.Struct({ type: Schema.Literal("cashtag"), text, cashtag: string }),
  Schema.Struct({ type: Schema.Literal("bot_command"), text, bot_command: string }),
  Schema.Struct({ type: Schema.Literal("custom_emoji"), custom_emoji_id: string, alternative_text: string }),
  Schema.Struct({ type: Schema.Literal("date_time"), text, unix_time: Schema.Int,
    date_time_format: Schema.String.check(Schema.isPattern(/^(r|w?[dD]?[tT]?)$/)) }),
  Schema.Struct({ type: Schema.Literal("anchor_link"), text, anchor_name: string }),
  Schema.Struct({ type: Schema.Literal("reference"), text, name: string }),
  Schema.Struct({ type: Schema.Literal("reference_link"), text, reference_name: string }),
  formula, anchor,
]).annotate({ identifier: "RichText" })

const cell = Schema.Struct({
  text: optional(text), is_header: flag, colspan: optional(positive), rowspan: optional(positive),
  align: Schema.Literals(["left", "center", "right"]), valign: Schema.Literals(["top", "middle", "bottom"]),
})
const caption = optional(Schema.Struct({ text, credit: optional(text) }))
const list = (item: Schema.Codec<unknown>) => Schema.NonEmptyArray(item).check(Schema.isMaxLength(500))

// Only decoded InputMedia objects have string media slots. In particular,
// attach:// in ordinary rich text never authorizes a file part.
const mediaSlot = Schema.Struct({
  type: Schema.Literals(mediaTypes), media: Schema.String, thumbnail: optional(Schema.String),
})
const isMediaSlot = Schema.is(mediaSlot)
export function richMedia(message: unknown) {
  const items: (typeof mediaSlot.Type)[] = []
  function visit(value: unknown) {
    if (Array.isArray(value)) value.forEach(visit)
    else if (record(value)) {
      if (typeof value.media === "string" && isMediaSlot(value)) items.push(value)
      else Object.values(value).forEach(visit)
    }
  }
  visit(message)
  return items
}

function withinLimits(message: unknown) {
  let count = 0
  let characters = 0
  let attachments = 0
  function visit(value: unknown, depth: number, field: string): boolean {
    if (typeof value === "string") {
      if (["text", "summary", "credit", "caption", "expression", "alternative_text"].includes(field)) {
        characters += Array.from(value).length
      }
      return characters <= 32768
    }
    if (Array.isArray(value)) {
      if (field === "blocks" || field === "items" || field === "cells") count += value.length
      return count <= 500 && value.every((item) => visit(item, depth, field === "cells" ? "row" : field))
    }
    if (!record(value)) return true
    if (typeof value.media === "string" && ++attachments > 50) return false
    if (field === "blocks" || field === "items" || typeof value.type === "string") depth++
    return depth <= 16 && Object.entries(value).every(([key, item]) => visit(item, depth, key))
  }
  return visit(message, 0, "")
}

type MediaSchemas = { [K in MediaType]: Schema.Codec<{ readonly type: K; readonly media: string }> }

export function richMessage(items: MediaSchemas) {
  const media = Schema.Union(Object.values(items)).annotate({ identifier: "RichMedia" })
  const blocks = list(Schema.suspend((): Schema.Codec<unknown> => block))
  const mediaBlock = (type: MediaType) => Schema.Struct({
    type: Schema.Literal(type), [type]: items[type], caption,
  })
  const visual = Schema.Union([mediaBlock("photo"), mediaBlock("video")]).annotate({ identifier: "RichVisual" })
  const block = Schema.Union([
    Schema.Struct({ type: Schema.Literals(["paragraph", "footer", "thinking"]), text }),
    Schema.Struct({ type: Schema.Literal("heading"), text, size: Schema.Literals([1, 2, 3, 4, 5, 6]) }),
    Schema.Struct({ type: Schema.Literal("pre"), text, language: optional(Schema.String) }),
    Schema.Struct({ type: Schema.Literal("divider") }), formula, anchor,
    Schema.Struct({ type: Schema.Literals(["blockquote", "expandable_blockquote"]), blocks, credit: optional(text) }),
    Schema.Struct({ type: Schema.Literal("pullquote"), text, credit: optional(text) }),
    Schema.Struct({ type: Schema.Literal("details"), summary: text, blocks, is_open: flag }),
    Schema.Struct({ type: Schema.Literal("list"), items: list(Schema.Struct({
      blocks, has_checkbox: flag, is_checked: flag, value: optional(Schema.Int),
      type: optional(Schema.Literals(["a", "A", "i", "I", "1"])),
    })) }),
    Schema.Struct({ type: Schema.Literal("table"), cells: list(Schema.NonEmptyArray(cell)),
      is_bordered: flag, is_striped: flag, is_compact: flag, caption: optional(text) }),
    Schema.Struct({ type: Schema.Literals(["collage", "slideshow"]), blocks: list(visual), caption }),
    visual, mediaBlock("audio"), mediaBlock("document"),
  ]).annotate({ identifier: "InputRichBlock" })
  const options = { is_rtl: flag, skip_entity_detection: flag }
  const embedded = optional(Schema.NonEmptyArray(Schema.Struct({
    id: Schema.String.check(Schema.isPattern(/^[a-zA-Z0-9_-]{1,64}$/)), media,
  })).check(Schema.isMaxLength(50), Schema.makeFilter((items) => new Set(items.map((item) => item.id)).size === items.length)))
  return Schema.Union([
    Schema.Struct({ ...options, blocks }),
    Schema.Struct({ ...options, html, media: embedded }),
    Schema.Struct({ ...options, markdown, media: embedded }),
  ]).check(Schema.makeFilter(withinLimits))
}
