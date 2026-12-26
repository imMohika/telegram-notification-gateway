import { randomBytes } from "node:crypto"
import type { Button, Page } from "./ui.ts"
import widgetHtml from "./widget.html" with { type: "text" }

export { widgetHtml }

export const opaqueId = () => randomBytes(16).toString("base64url")

// Each render gets a new capability. The action list remains server-side.
// The escape button stays valid across edits to the same widget message.
export function widgetState(page: Page, escape?: string) {
  if (!page.widget || page.sensitive || page.miniApp || page.example || page.code || page.picker) return
  const { rows, ...content } = page.widget
  const key = opaqueId()
  const actions = new Map<string, Button>()
  const labels = rows.map((row) => row.map((item) => {
    actions.set(key + "." + actions.size, item)
    return item.text
  }))
  const data = JSON.stringify({ ...content, key, rows: labels })
  if (Buffer.byteLength(data) > 1024) return
  return { data, escape: escape ?? opaqueId(), actions }
}
