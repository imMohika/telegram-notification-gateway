import { join, resolve } from "node:path"
import { Context, Effect, FileSystem, Stream } from "effect"
import { Multipart } from "effect/http"
import { GatewayError } from "../services/contracts.ts"
import { invalid, oversized, requestStream, textLimit } from "./json.ts"

export const UploadDirectory = Context.Reference<string>("gateway/UploadDirectory", {
  defaultValue: () => resolve("data", "uploads"),
})

const uploadLimit = 64 * 1024 * 1024
const prefix = "gateway-upload-"
const unavailable = () => new GatewayError({ kind: "Unavailable" })

const storage = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const directory = resolve(yield* UploadDirectory)
  yield* fs.makeDirectory(directory, { recursive: true, mode: 0o700 }).pipe(Effect.mapError(unavailable))
  return { fs, directory }
})

// The host calls this once before listening. A normal request owns its files
// through the entire dispatch scope, including cancellation and deadlines.
export const clearAbandonedUploads = Effect.gen(function* () {
  const { fs, directory } = yield* storage
  const entries = yield* fs.readDirectoryEntries(directory).pipe(Effect.mapError(unavailable))
  for (const entry of entries) {
    if (entry.type === "Directory" && /^gateway-upload-[a-z0-9]{6}$/i.test(entry.name)) {
      yield* fs.remove(join(directory, entry.name), { recursive: true }).pipe(Effect.mapError(unavailable))
    }
  }
})

function multipartFailure(error: Multipart.MultipartError) {
  switch (error.reason._tag) {
    case "Parse": return invalid()
    case "InternalError": return unavailable()
    default: return oversized()
  }
}

export interface Upload {
  readonly blob: Blob
  readonly name: string
}

export const readMultipart = Effect.fnUntraced(function* (request: Request) {
  if (Number(request.headers.get("content-length")) > uploadLimit) return yield* oversized()
  if (!request.body) return yield* invalid()
  const { fs, directory } = yield* storage
  const folder = yield* fs.makeTempDirectoryScoped({ directory, prefix }).pipe(Effect.mapError(unavailable))
  const files = new Map<string, Upload>()
  const fields = new Map<string, string>()
  const headers = { "content-type": request.headers.get("content-type") ?? "" }
  const parts = requestStream(request.body).pipe(
    Stream.pipeThroughChannel(Multipart.makeChannel<GatewayError>(headers)),
    Stream.mapError((error) => Multipart.isMultipartError(error) ? multipartFailure(error) : error),
  )
  let textBytes = 0
  yield* Stream.runForEach(parts, Effect.fnUntraced(function* (part) {
    if (files.has(part.key) || fields.has(part.key) || !/^[A-Za-z0-9_.-]{1,128}$/.test(part.key)) {
      return yield* invalid()
    }
    if (part._tag === "Field") {
      textBytes += Buffer.byteLength(part.value)
      if (textBytes > textLimit) return yield* oversized()
      fields.set(part.key, part.value)
      return
    }
    // No user-controlled field or filename participates in a local path.
    const path = join(folder, String(files.size))
    yield* Stream.run(part.content, fs.sink(path, { flag: "wx", mode: 0o600 })).pipe(
      Effect.mapError((error) => Multipart.isMultipartError(error) ? multipartFailure(error) : unavailable()),
    )
    const name = part.name.replace(/[\x00-\x1f\x7f"\\/]/g, "_").slice(-180)
    const type = /^[\w.+-]+\/[\w.+-]+$/.test(part.contentType) ? part.contentType : "application/octet-stream"
    if (name === "" || name === "." || name === "..") return yield* invalid()
    files.set(part.key, { name, blob: new File([Bun.file(path)], name, { type }) })
  })).pipe(Effect.provide(Multipart.limitsServices({
    maxParts: 40,
    maxFieldSize: textLimit,
    maxFileSize: uploadLimit,
    maxTotalSize: uploadLimit,
    fieldMimeTypes: [],
  })))
  return { fields, files }
})
