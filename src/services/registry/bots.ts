import { Clock, Effect, Redacted } from "effect"
import type { BotRow, Records } from "../../database/records.ts"
import { validToken } from "../../security/vault.ts"
import type { AdminCommand, ExchangeProof, Secret, Target, Telegram, Vault } from "../contracts.ts"
import type { Exchanges } from "./exchanges.ts"
import { initialPolicy, invalid, protect, unauthorized } from "./schema.ts"

const candidateLifetime = 15 * 60_000
type Enrollment = Extract<AdminCommand, { op: "enroll" }>

export const botOperations = (
  db: Records,
  vault: Vault["Service"],
  telegram: Telegram["Service"],
  exchange: Exchanges,
) => {
  const { sql, audit } = db

  const replacement = Effect.fnUntraced(function* (intent: Enrollment) {
    if (!intent.replace) return null
    const old = yield* db.bot(intent.replace.id, intent.replace.revision)
    if (old.mode !== intent.mode) return yield* invalid()
    return old
  })

  const request = Effect.fnUntraced(function* (actor: string, intent: Enrollment) {
    yield* replacement(intent)
    return yield* exchange.issueCode(actor, intent)
  })

  // Commit code consumption before getMe. A failed lookup cannot turn one code
  // into an open-ended token verification endpoint or hold the database lock.
  const enroll = Effect.fn("Registry.enroll")(function* (code: ExchangeProof, token: Secret) {
    const raw = Redacted.value(token)
    if (!validToken(raw)) return yield* invalid()
    const { id, actor, intent, actorRevision } = yield* exchange.consume(code, "enroll")
    if (intent.op !== "enroll") return yield* unauthorized()
    if (raw.startsWith(vault.controllerId + ":")) return yield* invalid()
    const old = yield* replacement(intent)
    const identity = yield* telegram.verify(token)
    if (identity.id === vault.controllerId || !raw.startsWith(identity.id + ":") ||
      (old && old.telegramId !== identity.id)) return yield* invalid()

    const fingerprint = vault.fingerprint("token", token)
    const ciphertext = intent.mode === "managed" ? yield* vault.encrypt(old?.id ?? id, token) : null
    yield* sql.withTransaction(Effect.gen(function* () {
      yield* exchange.recheck(actor, actorRevision)
      const current = yield* replacement(intent)
      const now = yield* Clock.currentTimeMillis
      yield* sql`DELETE FROM candidates WHERE expiresAt <= ${now}`
      const duplicate = yield* sql`SELECT 1 FROM bots WHERE
        (telegramId = ${identity.id} AND status <> 'retired' AND id <> ${current?.id ?? ""})
        OR fingerprint = ${fingerprint}
        UNION ALL SELECT 1 FROM candidates WHERE fingerprint = ${fingerprint} LIMIT 1`
      if (duplicate.length) return yield* invalid()
      yield* sql`INSERT INTO candidates (id, telegramId, username, mode, relayAuth, fingerprint,
          ciphertext, replaceId, replaceRevision, expiresAt)
        VALUES (${id}, ${identity.id}, ${identity.username}, ${intent.mode}, ${current?.relayAuth ?? "key_required"},
          ${fingerprint}, ${ciphertext}, ${current?.id ?? null}, ${current?.revision ?? null},
          ${now + candidateLifetime})`
      yield* audit(actor, "enroll.submitted", id)
    }))
    return id
  }, protect)

  const detach = Effect.fnUntraced(function* (bot: BotRow, now: number) {
    yield* sql`UPDATE credentials SET revision = revision + 1, updatedAt = ${now},
        status = CASE WHEN kind = 'virtual' THEN 'revoked' ELSE status END
      WHERE id IN (SELECT credentialId FROM bindings WHERE botId = ${bot.id})`
    yield* sql`DELETE FROM bindings WHERE botId = ${bot.id}`
  })

  // A credential confirmation also approves the effective policies of its bots.
  // Invalidate old buttons and pending rotations whenever one of those changes.
  const refreshBindings = (id: string, now: number) =>
    sql`UPDATE credentials SET revision = revision + 1, updatedAt = ${now}
      WHERE status <> 'revoked' AND id IN (SELECT credentialId FROM bindings WHERE botId = ${id})`

  const review = Effect.fnUntraced(function* (actor: string, target: Target, approve: boolean) {
    const candidate = yield* db.takeCandidate(target)
    if (!approve) return yield* audit(actor, "deny", candidate.id)
    if (candidate.telegramId === vault.controllerId) return yield* unauthorized()

    const now = yield* Clock.currentTimeMillis
    if (candidate.replaceId && candidate.replaceRevision !== null) {
      const old = yield* db.bot(candidate.replaceId, candidate.replaceRevision)
      if (candidate.telegramId !== old.telegramId || candidate.mode !== old.mode) return yield* invalid()
      if (old.mode === "relay") yield* detach(old, now)
      else yield* refreshBindings(old.id, now)
      yield* sql`UPDATE bots SET username = ${candidate.username}, fingerprint = ${candidate.fingerprint},
        ciphertext = ${candidate.ciphertext}, revision = revision + 1,
        tokenRevision = tokenRevision + 1, updatedAt = ${now} WHERE id = ${old.id}`
      yield* audit(actor, "replace", old.id, { candidate: candidate.id })
    } else {
      const conflict = yield* sql`SELECT 1 FROM bots
        WHERE telegramId = ${candidate.telegramId} AND status <> 'retired'`
      if (conflict.length) return yield* invalid()
      yield* sql`INSERT INTO bots (id, telegramId, username, mode, relayAuth, fingerprint, ciphertext,
          status, policy, createdAt, updatedAt)
        VALUES (${candidate.id}, ${candidate.telegramId}, ${candidate.username}, ${candidate.mode},
          ${candidate.relayAuth}, ${candidate.fingerprint}, ${candidate.ciphertext}, 'active',
          ${JSON.stringify(initialPolicy)}, ${now}, ${now})`
      yield* audit(actor, "approve", candidate.id)
    }
  })

  const changeBot = Effect.fnUntraced(function* (
    actor: string,
    command: Extract<AdminCommand, { op: "botPolicy" | "auth" }> |
      { op: "suspend" | "activate" | "retire"; target: Target },
  ) {
    const current = yield* db.bot(command.target.id, command.target.revision)
    const now = yield* Clock.currentTimeMillis
    const { id } = current
    switch (command.op) {
      case "retire":
        yield* detach(current, now)
        yield* sql`DELETE FROM candidates WHERE replaceId = ${id}`
        yield* sql`UPDATE bots SET status = 'retired', ciphertext = NULL, fingerprint = NULL,
          revision = revision + 1, updatedAt = ${now} WHERE id = ${id}`
        break
      case "activate":
      case "suspend": {
        const status = command.op === "activate" ? "active" : "disabled"
        if (status === "active" && current.telegramId === vault.controllerId) return yield* unauthorized()
        if (current.status === status) return yield* invalid()
        yield* sql`UPDATE bots SET status = ${status}, revision = revision + 1,
          updatedAt = ${now} WHERE id = ${id}`
        break
      }
      case "auth":
        if (current.mode !== "relay" || command.auth === current.relayAuth) return yield* invalid()
        yield* sql`UPDATE bots SET relayAuth = ${command.auth}, revision = revision + 1,
          updatedAt = ${now} WHERE id = ${id}`
        break
      case "botPolicy":
        if (command.policy.destinations === "inherit" || command.policy.limit === "inherit" ||
          command.policy.deniedMethods !== undefined) return yield* invalid()
        yield* sql`UPDATE bots SET policy = ${JSON.stringify(command.policy)},
          revision = revision + 1, updatedAt = ${now} WHERE id = ${id}`
        break
    }
    if (command.op !== "retire") yield* refreshBindings(id, now)
    yield* audit(actor, command.op, id, command)
  })

  return { enroll, request, review, changeBot }
}
