import { Effect, Layer, Schema } from "effect"
import { records } from "../database/records.ts"
import { GatewayError, Registry, Settings, Telegram, Vault, type AdminCommand } from "./contracts.ts"
import { activity } from "./registry/activity.ts"
import { authorization } from "./registry/authorization.ts"
import { botOperations } from "./registry/bots.ts"
import { credentialOperations } from "./registry/credentials.ts"
import { exchanges } from "./registry/exchanges.ts"
import { AdminRequest, invalid, protect } from "./registry/schema.ts"
import { permits, roleFor } from "./roles.ts"

const makeRegistry = Effect.gen(function* () {
  const db = yield* records
  const vault = yield* Vault
  const telegram = yield* Telegram
  const settings = yield* Settings
  const exchange = exchanges(db, vault, settings.admins)
  const bots = botOperations(db, vault, telegram, exchange)
  const credentials = credentialOperations(db, vault, exchange)

  const admin = Effect.fn("Registry.admin")(function* (actor: string, input: AdminCommand) {
    const { command } = yield* Schema.decodeUnknownEffect(AdminRequest)({ actor, command: input }).pipe(
      Effect.mapError(invalid),
    )
    if (!permits(roleFor(settings, actor), command.op)) return yield* new GatewayError({ kind: "Forbidden" })
    yield* Effect.annotateCurrentSpan({ operation: command.op })
    switch (command.op) {
      case "enroll": return yield* bots.request(actor, command)
      case "issue": return yield* credentials.request(actor, command)
      case "rotate": return yield* credentials.rotate(actor, command.target)
      case "approve":
      case "deny":
        yield* bots.review(actor, command.target, command.op === "approve")
        break
      case "suspend":
      case "activate":
      case "retire":
        yield* bots.changeBot(actor, { op: command.op, target: command.target })
        break
      case "botPolicy":
      case "auth":
        yield* bots.changeBot(actor, command)
        break
      case "enable":
      case "disable":
      case "revoke":
        yield* credentials.changeCredential(actor, { op: command.op, target: command.target })
        break
      case "credentialPolicy":
        yield* credentials.changeCredential(actor, command)
        break
    }
    return null
  }, db.sql.withTransaction, protect)

  return Registry.of({
    ...authorization(db, vault),
    ...activity(db),
    admin,
    enroll: bots.enroll,
    claim: credentials.claim,
  })
})

export const RegistryLive = Layer.effect(Registry, makeRegistry)
