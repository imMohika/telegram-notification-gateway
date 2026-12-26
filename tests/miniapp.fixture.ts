import { createHmac } from "node:crypto"
import { Redacted } from "effect"
import { actor, syntheticSettings } from "./registry.fixture.ts"

const settings = syntheticSettings(":memory:")
export const headers = { origin: settings.publicOrigin, "content-type": "application/json" }

export function launch(now: number, id = actor) {
  const values = {
    auth_date: String(Math.floor(now / 1000)), query_id: "offline+session/1", signature: "signed-field",
    user: JSON.stringify({ id: Number(id), first_name: "Synthetic & private" }),
  }
  const key = createHmac("sha256", "WebAppData").update(Redacted.value(settings.controllerToken)).digest()
  const check = Object.entries(values).map(([k, v]) => k + "=" + v).join("\n")
  const hash = createHmac("sha256", key).update(check).digest("hex")
  return new URLSearchParams({ hash, ...values }).toString()
}
