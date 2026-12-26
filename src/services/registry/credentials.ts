import { randomUUID } from "node:crypto"
import { Clock, Effect } from "effect"
import type { BotRow, Records } from "../../database/records.ts"
import type { AdminCommand, CredentialKind, ExchangeProof, Target, Vault } from "../contracts.ts"
import { incident } from "../incidents.ts"
import type { Exchanges } from "./exchanges.ts"
import { invalid, protect, unauthorized } from "./schema.ts"

type Issue = Extract<AdminCommand, { op: "issue" }>
type Edit = Extract<AdminCommand, { op: "credentialPolicy" }>

export const credentialOperations = (db: Records, vault: Vault["Service"], exchange: Exchanges) => {
  const { sql, audit } = db

  const targets = Effect.fnUntraced(function* (
    kind: CredentialKind,
    refs: readonly Target[],
    expiresAt: number | null,
  ) {
    if (expiresAt !== null && expiresAt <= (yield* Clock.currentTimeMillis)) return yield* invalid()
    if (!refs.length || (kind === "virtual" && refs.length !== 1)) return yield* invalid()
    return yield* Effect.forEach(refs, ({ id, revision }) =>
      db.bot(id, revision).pipe(Effect.filterOrFail(
        (bot) => bot.status === "active" && (
          kind === "virtual" ? bot.mode === "managed" : bot.mode === "relay" && bot.relayAuth === "key_required"
        ),
        invalid,
      )),
    )
  })

  const bind = Effect.fnUntraced(function* (id: string, bots: readonly BotRow[]) {
    yield* sql`DELETE FROM bindings WHERE credentialId = ${id}`
    for (const bot of bots) {
      const revision = bot.mode === "relay" ? bot.tokenRevision : null
      yield* sql`INSERT INTO bindings (credentialId, botId, tokenRevision) VALUES (${id}, ${bot.id}, ${revision})`
    }
  })

  const request = Effect.fnUntraced(function* (actor: string, command: Issue) {
    yield* targets(command.kind, command.bots, command.expiresAt)
    return yield* exchange.issueCode(actor, command)
  })

  const rotate = Effect.fnUntraced(function* (actor: string, target: Target, overlapMinutes = 0) {
    const current = yield* db.credential(target)
    if (current.status !== "active") return yield* invalid()
    const bots = yield* Effect.forEach(current.botIds, (id) =>
      db.bot(id).pipe(Effect.map((row) => ({ id: row.id, revision: row.revision }))),
    )
    yield* targets(current.kind, bots, current.expiresAt)
    return yield* exchange.issueCode(actor, { op: "rotate", target, bots, overlapMinutes })
  })

  // Validate against today's rows while holding the same write transaction as
  // redemption. Nothing changes for callers until the new secret is claimed.
  const claim = Effect.fn("Registry.claim")(function* (code: ExchangeProof) {
    const { actor, intent } = yield* exchange.consume(code, "claim")
    if (intent.op === "enroll") return yield* unauthorized()
    const current = intent.op === "rotate" ? yield* db.credential(intent.target) : null
    if (current && current.status !== "active") return yield* invalid()
    const grant = intent.op === "issue" ? intent : current
    if (!grant) return yield* invalid()
    const bots = yield* targets(grant.kind, intent.bots, grant.expiresAt)
    const secret = grant.kind === "virtual"
      ? vault.generate("virtual", bots[0]!.telegramId)
      : vault.generate("relay")
    const fingerprint = vault.fingerprint(grant.kind === "virtual" ? "token" : "relay", secret)
    const now = yield* Clock.currentTimeMillis
    if (intent.op === "issue") {
      const id = randomUUID()
      yield* sql`INSERT INTO credentials (id, kind, label, fingerprint, status, policy, createdAt, updatedAt, expiresAt)
        VALUES (${id}, ${intent.kind}, ${intent.label}, ${fingerprint}, 'active', ${JSON.stringify(intent.policy)},
          ${now}, ${now}, ${intent.expiresAt})`
      yield* bind(id, bots)
      yield* audit(actor, "issue", id, { bots: intent.bots, policy: intent.policy, expiresAt: intent.expiresAt })
    } else {
      const overlap = intent.overlapMinutes ?? 0
      const until = Math.min(now + overlap * 60_000, grant.expiresAt ?? Infinity)
      yield* sql`UPDATE credentials SET
        previousFingerprint = CASE WHEN ${overlap} > 0 THEN fingerprint ELSE NULL END,
        previousUntil = ${until}, previousUsed = currentUsed, currentUsed = NULL,
        fingerprint = ${fingerprint}, updatedAt = ${now},
        revision = revision + 1, lastUsed = NULL WHERE id = ${intent.target.id}`
      yield* audit(actor, "rotate", intent.target.id, { previousUntil: until })
      yield* incident(sql, "credential_rotated", null, intent.target.id)
    }
    return secret
  }, sql.withTransaction, protect, Effect.mapError((error) =>
    error.kind === "BadRequest" ? unauthorized() : error))

  const changeCredential = Effect.fnUntraced(function* (
    actor: string,
    command: Edit | { op: "enable" | "disable" | "revoke"; target: Target },
  ) {
    const current = yield* db.credential(command.target)
    const { id } = current
    const now = yield* Clock.currentTimeMillis
    if (command.op === "credentialPolicy") {
      if (current.kind === "virtual" && command.bots[0]?.id !== current.botIds[0]) return yield* invalid()
      const bots = yield* targets(current.kind, command.bots, command.expiresAt)
      yield* sql`UPDATE credentials SET policy = ${JSON.stringify(command.policy)},
        expiresAt = ${command.expiresAt}, updatedAt = ${now}, revision = revision + 1 WHERE id = ${id}`
      yield* bind(id, bots)
      for (const detached of current.botIds.filter((botId) => !bots.some((bot) => bot.id === botId))) {
        yield* sql`DELETE FROM callback_channels WHERE botId = ${detached} AND owner = ${id}`
        yield* sql`DELETE FROM callback_codes WHERE botId = ${detached} AND owner = ${id}`
      }
    } else {
      const status = { enable: "active", disable: "disabled", revoke: "revoked" }[command.op]
      if (current.status === status) return yield* invalid()
      yield* sql`UPDATE credentials SET status = ${status},
        previousFingerprint = CASE WHEN ${status} = 'revoked' THEN NULL ELSE previousFingerprint END,
        updatedAt = ${now}, revision = revision + 1 WHERE id = ${id}`
    }
    yield* audit(actor, command.op, id, command)
  })

  return { claim, request, rotate, changeCredential }
}
