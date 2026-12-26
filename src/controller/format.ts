import type { MessageEntity } from "grammy/types"

// Telegram measures spans in UTF-16 code units, as do JS string offsets.
// Keep dynamic labels literal. Never feed controller data to a markup parser.
export function controllerEntities(text: string, example?: string): MessageEntity[] {
  const entities: MessageEntity[] = []
  const exampleStart = example ? text.indexOf(example) : -1
  const exampleEnd = exampleStart >= 0 ? exampleStart + (example?.length ?? 0) : -1
  let offset = 0
  let afterResponse = false
  for (const line of text.split("\n")) {
    if (entities.length >= 96) break // Leave room for an appended command and exchange code.
    if (offset >= exampleStart && offset < exampleEnd) {
      if (offset === exampleStart) entities.push({ type: "pre", language: "http", offset, length: exampleEnd - offset })
    } else if (offset === 0 && line.length > 0 && line.length <= 100) {
      entities.push({ type: "bold", offset, length: line.length })
    } else if ((afterResponse && /^[a-zA-Z0-9_-]{1,128}$/.test(line)) || /^POST https:\/\//.test(line)) {
      entities.push({ type: "code", offset, length: line.length })
    } else {
      for (const match of line.matchAll(/(?:^| {3})([^·\n]{1,40}?) · (.+?)(?= {3}|$)/g)) {
        const label = match[1]!
        const value = match[2]!
        const start = offset + match.index + match[0].indexOf(label)
        entities.push({ type: "bold", offset: start, length: label.length })
        if (/^(Telegram ID|Reference|Submission|API root|Latest incident|Methods|Current IDs)$/.test(label) ||
          (label === "Destinations" && /^-?\d+(, -?\d+)*$/.test(value))) {
          entities.push({ type: "code", offset: start + label.length + 3, length: value.length })
        }
        if (entities.length >= 96) break
      }
    }
    afterResponse = line.includes(" · HTTP ")
    offset += line.length + 1
  }
  return entities
}
