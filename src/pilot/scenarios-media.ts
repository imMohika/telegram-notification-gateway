import { crc32, deflateSync } from "node:zlib"

// Generate a tiny, metadata-free PNG in memory. The pilot never reads a photo
// from the user's disk or asks Telegram to fetch a third-party URL.
function photo() {
  const chunk = (name: string, data: Buffer) => {
    const record = Buffer.alloc(12 + data.length)
    record.writeUInt32BE(data.length)
    record.write(name, 4, "ascii")
    data.copy(record, 8)
    record.writeUInt32BE(crc32(record.subarray(4, -4)), record.length - 4)
    return record
  }
  const width = 192
  const height = 128
  const header = Buffer.alloc(13)
  header.writeUInt32BE(width)
  header.writeUInt32BE(height, 4)
  header[8] = 8
  header[9] = 2
  const stride = 1 + width * 3
  const pixels = Buffer.alloc(stride * height)
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const start = y * stride + 1 + x * 3
      pixels[start] = 32
      pixels[start + 1] = 80 + y
      pixels[start + 2] = 63 + x
    }
  }
  return new Blob([Buffer.concat([
    Buffer.from("89504e470d0a1a0a", "hex"), chunk("IHDR", header),
    chunk("IDAT", deflateSync(pixels)), chunk("IEND", Buffer.alloc(0)),
  ])], { type: "image/png" })
}

const document = (n: number) => new Blob(["Notification gateway pilot. Test document " + n + ".\n"], {
  type: "text/plain",
})

export function mediaForm(chatId: string, method: "sendDocument" | "sendPhoto" | "sendMediaGroup") {
  const form = new FormData()
  form.set("chat_id", chatId)
  form.set("disable_notification", "true")
  if (method === "sendMediaGroup") {
    const album = [1, 2].map((n) => {
      const slot = "part" + n
      form.set(slot, document(n), "pilot-" + n + ".txt")
      return { type: "document", media: "attach://" + slot, caption: "Pilot album · " + n + " of 2" }
    })
    form.set("media", JSON.stringify(album))
  } else if (method === "sendPhoto") {
    form.set("photo", photo(), "pilot.png")
    form.set("caption", "Pilot photo · blue gradient")
  } else {
    form.set("document", document(1), "pilot.txt")
    form.set("caption", "Pilot document")
  }
  return form
}
