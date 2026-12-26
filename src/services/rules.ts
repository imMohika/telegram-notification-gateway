import { Schema } from "effect"

export const mediaTypes = ["photo", "document", "video", "audio"] as const
export type MediaType = typeof mediaTypes[number]
const MediaType = Schema.Literals(mediaTypes)
export const UploadBytes = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 64 * 1024 * 1024 }))
export const Topics = Schema.Array(Schema.String.check(
  Schema.isPattern(/^-?[1-9]\d{0,15}:[1-9]\d{0,15}$/),
  Schema.makeFilter((value) => value.split(":").every((id) => Number.isSafeInteger(Number(id)))),
)).check(Schema.isUnique(), Schema.isMaxLength(16))

export const TemplateName = Schema.String.check(Schema.isPattern(/^[a-zA-Z][a-zA-Z0-9_-]{0,31}$/))
export const TemplateNames = Schema.Array(TemplateName).check(Schema.isUnique(), Schema.isMaxLength(8))
export const VariableName = Schema.String.check(Schema.isPattern(/^[a-zA-Z][a-zA-Z0-9_]{0,31}$/))
export const Variables = Schema.Record(VariableName, Schema.String.check(Schema.isMaxCodePoints(256))).check(
  Schema.makeFilter((entries) => Object.keys(entries).length <= 16),
)
export const placeholder = /\{\{([a-zA-Z][a-zA-Z0-9_]{0,31})\}\}/g
export const namesIn = (text: string) => new Set(Array.from(text.matchAll(placeholder), (match) => match[1]!))
const templateText = Schema.NonEmptyString.check(
  Schema.isMaxCodePoints(1024),
  Schema.makeFilter((text) => !/[{}]/.test(text.replace(placeholder, "")) && namesIn(text).size <= 16),
  // Text entered here becomes part of the bot's stored policy.
  Schema.makeFilter((text) => !/(?:rk_|ex_)[\w-]{43}|\d{1,16}:[\w-]{20,}/.test(text)),
)
export const Templates = Schema.Array(Schema.Struct({ name: TemplateName, text: templateText })).check(
  Schema.isMaxLength(8),
  Schema.makeFilter((definitions) => new Set(definitions.map(({ name }) => name)).size === definitions.length),
)

// An omitted constraint leaves its parent policy in force. Empty lists deny all.
export const PolicyRules = {
  topics: Schema.optionalKey(Topics),
  mediaTypes: Schema.optionalKey(Schema.Array(MediaType).check(Schema.isUnique())),
  maxUploadBytes: Schema.optionalKey(UploadBytes),
  allowFormatting: Schema.optionalKey(Schema.Boolean),
  allowUrls: Schema.optionalKey(Schema.Boolean),
  templates: Schema.optionalKey(Templates),
  templateNames: Schema.optionalKey(TemplateNames),
}

export interface Inspection {
  readonly formatting: boolean
  readonly markup: boolean
  readonly urls: boolean
  readonly reply: boolean
  readonly media: readonly MediaType[]
  // A Telegram file ID or URL has no verifiable byte count.
  readonly uploadBytes: number | null
  readonly template?: {
    readonly name: string
    readonly disableNotification?: boolean
    readonly protectContent?: boolean
    readonly variables: Readonly<Record<string, string>>
  }
}
