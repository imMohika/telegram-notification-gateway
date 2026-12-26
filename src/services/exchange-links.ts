import { Effect, Redacted } from "effect"
import type { ExchangeProof, Vault } from "./contracts.ts"
import { unauthorized } from "./registry/schema.ts"

// Each service owns its own references. Only the authenticated controller
// supplies a random ID at issuance. SQLite still decides expiry, revocation
// and which of the Mini App or bearer requests consumes the exchange.
export function exchangeLinks(vault: Vault["Service"], purpose: "callback" | "intake-code" | "code") {
  const links = new Map<string, { actor: string; fingerprint: string; expiresAt: number }>()
  function issue(actor: string, now: number, id?: string) {
    const code = vault.generate("code")
    const fingerprint = vault.fingerprint(purpose, code)
    const expiresAt = now + 300_000
    if (id) {
      for (const [key, link] of links) if (link.expiresAt <= now) links.delete(key)
      links.set(id, { actor, fingerprint, expiresAt })
    }
    return { code, fingerprint, expiresAt }
  }

  const resolve = Effect.fnUntraced(function* (proof: ExchangeProof, now: number) {
    if (Redacted.isRedacted(proof)) return vault.fingerprint(purpose, proof)
    const link = links.get(proof.exchangeId)
    if (!link || link.expiresAt <= now || link.actor !== proof.actor) return yield* unauthorized()
    return link.fingerprint
  })
  return { issue, resolve }
}
