import { Effect, Stream } from "effect"
import { GatewayError } from "../services/contracts.ts"

export const textLimit = 1024 * 1024
export const invalid = () => new GatewayError({ kind: "BadRequest" })
export const oversized = () => new GatewayError({ kind: "TooLarge" })
export const mediaType = (request: Request) =>
  request.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase()

// JSON.parse validates the grammar but discards duplicate keys. Check the original
// tokens, including escaped spellings, before passing its result to a schema.
function uniqueJson(text: string): unknown {
  const value: unknown = JSON.parse(text)
  const stack: Array<Set<string> | null> = []
  for (let i = 0; i < text.length; i++) {
    const token = text[i]
    if (token === "{" || token === "[") {
      if (stack.length >= 32) throw invalid()
      stack.push(token === "{" ? new Set() : null)
    } else if (token === "}" || token === "]") {
      stack.pop()
    } else if (token === '"') {
      const start = i
      while (text[++i] !== '"') {
        if (text[i] === "\\") i++
      }
      const end = i + 1
      while (/\s/.test(text[i + 1] ?? "")) i++
      const keys = stack.at(-1)
      if (keys && text[i + 1] === ":") {
        const key = JSON.parse(text.slice(start, end)) as string
        if (keys.has(key)) throw invalid()
        keys.add(key)
      }
    } else if (token === "." || token === "E" || (token === "e" && /\d/.test(text[i - 1] ?? ""))) {
      // Every supported numeric request parameter is an integer. A fractional
      // or exponential spelling can silently round to a different chat ID.
      throw invalid()
    }
  }
  return value
}

export const strictJson = (text: string) => Effect.try({ try: () => uniqueJson(text), catch: invalid })

export const requestStream = (body: ReadableStream<Uint8Array>) =>
  Stream.fromReadableStream({ evaluate: () => body, onError: invalid })

export const readText = Effect.fnUntraced(function* (request: Request) {
  if (Number(request.headers.get("content-length")) > textLimit) return yield* oversized()
  if (!request.body) return ""
  let size = 0
  const bytes = yield* requestStream(request.body).pipe(
    Stream.tap((chunk) => (size += chunk.byteLength) > textLimit ? Effect.fail(oversized()) : Effect.void),
    Stream.mkArrayBuffer,
  )
  return yield* Effect.try({
    try: () => new TextDecoder("utf-8", { fatal: true }).decode(bytes),
    catch: invalid,
  })
})

export const readJson = Effect.fnUntraced(function* (request: Request) {
  if (mediaType(request) !== "application/json") return yield* new GatewayError({ kind: "UnsupportedMedia" })
  return yield* strictJson(yield* readText(request))
})
