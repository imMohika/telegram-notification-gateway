import { createCipheriv, createDecipheriv, createHmac, randomBytes } from "node:crypto"
import { Effect, Layer, Redacted, Schema } from "effect"
import { GatewayError, Settings, Vault, type Secret } from "../services/contracts.ts"

export const BotToken = Schema.String.check(Schema.isPattern(/^[1-9][0-9]{0,18}:[A-Za-z0-9_-]{1,128}$/))
export const validToken = Schema.is(BotToken)

const unavailable = () => new GatewayError({ kind: "Unavailable" })
const aad = (id: string) => Buffer.from("gateway:managed:v1:" + id)

export const VaultLive = Layer.effect(Vault, Effect.gen(function* () {
  const settings = yield* Settings
  const key = Buffer.from(Redacted.value(settings.encryptionKey), "base64")
  const mac = Buffer.from(Redacted.value(settings.hmacKey), "base64")
  yield* Effect.addFinalizer(() => Effect.sync(() => {
    key.fill(0)
    mac.fill(0)
  }))

  const encrypt = Effect.fn("Vault.encrypt")((id: string, value: Secret) =>
    Effect.try({
      try: () => {
        const nonce = randomBytes(12)
        const cipher = createCipheriv("aes-256-gcm", key, nonce)
        cipher.setAAD(aad(id))
        const ciphertext = Buffer.concat([cipher.update(Redacted.value(value), "utf8"), cipher.final()])
        return "v1." + Buffer.concat([nonce, cipher.getAuthTag(), ciphertext]).toString("base64url")
      },
      catch: unavailable,
    }))

  const decrypt = Effect.fn("Vault.decrypt")((id: string, envelope: string) =>
    Effect.try({
      try: () => {
        const bytes = Buffer.from(envelope.slice(3), "base64url")
        if (bytes.length <= 28 || "v1." + bytes.toString("base64url") !== envelope) {
          throw new Error("Invalid encrypted record")
        }
        const decipher = createDecipheriv("aes-256-gcm", key, bytes.subarray(0, 12))
        decipher.setAAD(aad(id))
        decipher.setAuthTag(bytes.subarray(12, 28))
        const plain = Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()])
        try {
          return Redacted.make(plain.toString("utf8"))
        } finally {
          plain.fill(0)
        }
      },
      catch: unavailable,
    }))

  return Vault.of({
    controllerId: Redacted.value(settings.controllerToken).split(":")[0]!,
    fingerprint: (purpose, secret) => createHmac("sha256", mac)
      .update("gateway:v1:" + purpose + "\0").update(Redacted.value(secret)).digest("hex"),
    generate: (kind, telegramId) => {
      if (kind === "virtual") {
        if (!telegramId) throw new Error("Virtual credentials require a bot identity")
        return Redacted.make(telegramId + ":" + randomBytes(26).toString("base64url"))
      }
      return Redacted.make((kind === "relay" ? "rk_" : "ex_") + randomBytes(32).toString("base64url"))
    },
    encrypt,
    decrypt,
  })
}))
