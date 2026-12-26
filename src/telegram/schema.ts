import { httpsMedia, richMessage } from "./rich.ts"
import { Effect, Schema } from "effect"
import type { Method } from "../services/contracts.ts"
import { TemplateName, Variables } from "../services/rules.ts"
import { invalid } from "./json.ts"

const optional = Schema.optionalKey
const positive = Schema.Int.check(Schema.isGreaterThan(0))
const integer = Schema.Union([
  Schema.Int,
  Schema.String.check(Schema.isPattern(/^-?\d{1,16}$/), Schema.makeFilter((s) => Number.isSafeInteger(Number(s)))),
])
const chat = Schema.Union([
  integer.check(Schema.makeFilter((value) => Number(value) !== 0)),
  Schema.String.check(Schema.isPattern(/^@[a-z][a-z0-9_]{0,31}$/i)),
])

const text = Schema.NonEmptyString.check(Schema.isMaxCodePoints(4096))
const caption = Schema.String.check(Schema.isMaxCodePoints(1024))
const flag = optional(Schema.Boolean)
const unicode = Schema.makeFilter((value: string) => value.isWellFormed())
const button = Schema.Struct({
  text: Schema.NonEmptyString.check(unicode, Schema.isMaxCodePoints(64), Schema.makeFilter((s) => s.trim() !== "")),
  callback_data: Schema.NonEmptyString.check(unicode, Schema.makeFilter((s) => Buffer.byteLength(s) <= 64)),
})
export const inlineMarkup = Schema.Struct({
  inline_keyboard: Schema.Array(Schema.Array(button).check(Schema.isBetweenLength(1, 8))).check(
    Schema.isMaxLength(100),
    Schema.makeFilter((rows) => rows.reduce((total, row) => total + row.length, 0) <= 100),
  ),
})
export type InlineMarkup = typeof inlineMarkup.Type
const keyboard = optional(inlineMarkup.check(Schema.makeFilter((markup) => markup.inline_keyboard.length > 0)))
const poll = Schema.Struct({
  offset: Schema.Natural.pipe(Schema.withDecodingDefaultKey(Effect.succeed(0))),
  limit: positive.check(Schema.isLessThanOrEqualTo(100)).pipe(Schema.withDecodingDefaultKey(Effect.succeed(100))),
  timeout: Schema.Natural.check(Schema.isLessThanOrEqualTo(50)).pipe(Schema.withDecodingDefaultKey(Effect.succeed(0))),
  allowed_updates: optional(Schema.Array(Schema.Literal("callback_query")).check(Schema.isMaxLength(1))),
})
export type PollRequest = Pick<typeof poll.Type, "offset" | "limit" | "timeout">
const answer = Schema.Struct({
  callback_query_id: Schema.NonEmptyString.check(Schema.isMaxLength(128), Schema.isPattern(/^[\x21-\x7e]+$/)),
  text: optional(Schema.String.check(unicode, Schema.isMaxCodePoints(200))),
  show_alert: flag,
})
export type CallbackAnswer = typeof answer.Type
const parseMode = optional(Schema.String.check(Schema.isPattern(/^(html|markdown(v2)?)$/i)))
const entity = Schema.Struct({
  type: Schema.NonEmptyString,
  offset: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  length: positive,
  url: optional(Schema.NonEmptyString),
  language: optional(Schema.String),
  custom_emoji_id: optional(Schema.NonEmptyString),
  user: optional(Schema.Struct({
    id: positive,
    is_bot: Schema.Boolean,
    first_name: Schema.String,
    last_name: optional(Schema.String),
    username: optional(Schema.String),
    language_code: optional(Schema.String),
  })),
})
const entities = optional(Schema.Array(entity))
const preview = optional(Schema.Struct({
  is_disabled: flag,
  url: optional(Schema.NonEmptyString),
  prefer_small_media: flag,
  prefer_large_media: flag,
  show_above_text: flag,
}))
// Deliberately omit chat_id here. Only same-chat replies are supported.
const reply = optional(Schema.Struct({
  message_id: positive,
  allow_sending_without_reply: flag,
  quote: optional(Schema.String),
  quote_parse_mode: parseMode,
  quote_entities: entities,
  quote_position: optional(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
}))

const sendOptions = {
  chat_id: chat,
  message_thread_id: optional(positive),
  disable_notification: flag,
  protect_content: flag,
  reply_parameters: reply,
}
const formatting = {
  text,
  parse_mode: parseMode,
  entities,
  link_preview_options: preview,
  disable_web_page_preview: flag,
}
const captionOptions = {
  caption: optional(caption),
  parse_mode: parseMode,
  caption_entities: entities,
}
const photoOptions = {
  ...captionOptions,
  show_caption_above_media: flag,
  has_spoiler: flag,
}

const attachment = Schema.String.check(Schema.isPattern(/^attach:\/\/[a-zA-Z0-9_.-]{1,128}$/))
const media = Schema.Union([
  attachment,
  Schema.String.check(Schema.isPattern(/^[a-zA-Z0-9_-]{1,1024}$/)),
  httpsMedia,
])
const documentOptions = {
  ...captionOptions,
  thumbnail: optional(attachment),
  disable_content_type_detection: flag,
}
const mediaItems = {
  photo: Schema.Struct({ type: Schema.Literal("photo"), media, ...photoOptions }),
  document: Schema.Struct({ type: Schema.Literal("document"), media, ...documentOptions }),
  video: Schema.Struct({
    type: Schema.Literal("video"),
    media,
    ...photoOptions,
    thumbnail: optional(attachment),
    width: optional(positive),
    height: optional(positive),
    duration: optional(positive),
    supports_streaming: flag,
  }),
  audio: Schema.Struct({
    type: Schema.Literal("audio"),
    media,
    ...captionOptions,
    thumbnail: optional(attachment),
    duration: optional(positive),
    performer: optional(Schema.String),
    title: optional(Schema.String),
  }),
}
const albumItem = Schema.Union(Object.values(mediaItems))
const album = Schema.Array(albumItem).check(
  Schema.isMinLength(2),
  Schema.isMaxLength(10),
  Schema.makeFilter((items) => items.every((item) => {
    if (item.type === "photo" || item.type === "video") {
      return items[0]?.type === "photo" || items[0]?.type === "video"
    }
    return item.type === items[0]?.type
  })),
)

// Templates produce plain text. Restrict the input so a caller cannot supply
// alternate content, an arbitrary preview URL or formatting around the result.
const templateMessage = Schema.Struct({
  chat_id: chat,
  message_thread_id: optional(positive),
  disable_notification: flag,
  protect_content: flag,
  reply_markup: keyboard,
  template: TemplateName,
  variables: optional(Variables),
})

export const schemas = {
  getMe: Schema.Struct({}).check(Schema.makeFilter((fields) => Object.keys(fields).length === 0)),
  getUpdates: poll,
  answerCallbackQuery: answer,
  sendMessage: Schema.Union([Schema.Struct({ ...sendOptions, ...formatting, reply_markup: keyboard }), templateMessage]),
  sendRichMessage: Schema.Struct({ ...sendOptions, rich_message: richMessage(mediaItems), reply_markup: keyboard }),
  sendPhoto: Schema.Struct({ ...sendOptions, ...photoOptions, photo: media, reply_markup: keyboard }),
  sendDocument: Schema.Struct({ ...sendOptions, ...documentOptions, document: media, reply_markup: keyboard }),
  sendMediaGroup: Schema.Struct({ ...sendOptions, media: album }),
  editMessageText: Schema.Struct({ chat_id: chat, message_id: positive, ...formatting, reply_markup: optional(inlineMarkup) }),
  editMessageReplyMarkup: Schema.Struct({ chat_id: chat, message_id: positive, reply_markup: optional(inlineMarkup) }),
} satisfies Record<Method, Schema.Top>

export const decodeFields = (method: Method, fields: Record<string, unknown>) =>
  Schema.decodeUnknownEffect(schemas[method], { onExcessProperty: "error" })(fields).pipe(
    Effect.mapError(invalid),
  )
