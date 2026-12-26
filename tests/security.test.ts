import { describe, expect, test } from "bun:test"
import { ConfigProvider, Effect, Layer, Redacted } from "effect"
import { SettingsLive } from "../src/config.ts"
import { VaultLive, validToken } from "../src/security/vault.ts"
import { Settings, Vault } from "../src/services/contracts.ts"

const environment = {
  CONTROLLER_BOT_TOKEN: "1234:offline_fixture",
  ADMIN_USER_IDS: "17, 52",
  BOT_ENCRYPTION_KEY_BASE64: Buffer.alloc(32, 1).toString("base64"),
  TOKEN_HMAC_KEY_BASE64: Buffer.alloc(32, 2).toString("base64"),
  PUBLIC_ORIGIN: "https://relay.example.com/",
}

const settings = (changes: Record<string, string> = {}) =>
  SettingsLive.pipe(Layer.provide(ConfigProvider.layer(ConfigProvider.fromUnknown({ ...environment, ...changes }))))
const security = VaultLive.pipe(Layer.provide(settings()))

describe("runtime secrets", () => {
  test("reads typed configuration and keeps secrets redacted", async () => {
    const value = await Effect.runPromise(Effect.service(Settings).pipe(Effect.provide(settings())))
    expect(value.admins).toEqual(new Set(["17", "52"]))
    expect(value.publicOrigin).toBe("https://relay.example.com")
    expect(value.port).toBe(3000)
    expect(JSON.stringify(value)).not.toContain("offline_fixture")
    expect(JSON.stringify(value)).not.toContain(environment.TOKEN_HMAC_KEY_BASE64)
  })

  test("missing keys fail without falling back to the host environment", async () => {
    const layer = SettingsLive.pipe(Layer.provide(ConfigProvider.layer(ConfigProvider.fromUnknown({
      CONTROLLER_BOT_TOKEN: environment.CONTROLLER_BOT_TOKEN,
      ADMIN_USER_IDS: environment.ADMIN_USER_IDS,
    }))))
    const failure = await Effect.runPromise(Effect.service(Settings).pipe(Effect.provide(layer), Effect.flip))
    expect(failure.field).toBe("BOT_ENCRYPTION_KEY_BASE64")
    expect(JSON.stringify(failure)).not.toContain(environment.CONTROLLER_BOT_TOKEN)
  })

  for (const [field, value] of Object.entries({
    ADMIN_USER_IDS: "1,,2",
    BOT_ENCRYPTION_KEY_BASE64: "secret-invalid-key",
    TOKEN_HMAC_KEY_BASE64: environment.BOT_ENCRYPTION_KEY_BASE64,
    PUBLIC_ORIGIN: "https://user:secret@relay.example.com/",
    CONTROLLER_BOT_TOKEN: "123:bad/secret",
    LISTEN_PORT: "70000",
    DATABASE_PATH: " ",
  })) {
    test("invalid " + field + " identifies the field only", async () => {
      const error = await Effect.runPromise(Effect.service(Settings).pipe(
        Effect.provide(settings({ [field]: value })),
        Effect.flip,
      ))
      expect(error.field).toBe(field)
      expect(JSON.stringify(error)).not.toContain("secret")
    })
  }

  test("managed envelopes bind ciphertext to its row, nonce and key", () => Effect.runPromise(
    Effect.gen(function* () {
      const vault = yield* Vault
      const token = Redacted.make("12345:canary")
      const first = yield* vault.encrypt("one", token)
      const second = yield* vault.encrypt("one", token)
      expect(first).not.toEqual(second)
      expect(first).not.toContain("canary")
      expect(Redacted.value(yield* vault.decrypt("one", first))).toBe(Redacted.value(token))
      const modified = Buffer.from(first.slice(3), "base64url")
      modified[14] = modified[14]! ^ 1
      const wrongKey = Layer.fresh(VaultLive.pipe(Layer.provide(settings({
        BOT_ENCRYPTION_KEY_BASE64: Buffer.alloc(32, 3).toString("base64"),
      }))))
      const failures = [
        vault.decrypt("one", "v1." + modified.toString("base64url")),
        vault.decrypt("two", first),
        vault.decrypt("one", "v2." + first.slice(3)),
        Effect.flatMap(Effect.service(Vault), (v) => v.decrypt("one", first)).pipe(Effect.provide(wrongKey)),
      ]
      for (const [i, fail] of failures.entries()) {
        const result = yield* Effect.result(fail)
        expect(result._tag, "case " + i).toBe("Failure")
      }
    }).pipe(Effect.provide(security)),
  ))

  test("credentials are purpose-separated and virtual tokens fit Telegram clients", () => Effect.runPromise(
    Effect.gen(function* () {
      const vault = yield* Vault
      const token = vault.generate("virtual", "5678")
      expect(Redacted.value(token)).toMatch(/^5678:[\w-]{35}$/)
      expect(validToken(Redacted.value(token))).toBe(true)
      expect(vault.fingerprint("token", token)).not.toBe(vault.fingerprint("relay", token))
      expect(vault.fingerprint("code", token)).not.toBe(vault.fingerprint("relay", token))
      expect(vault.fingerprint("code", vault.generate("code")))
        .not.toBe(vault.fingerprint("code", vault.generate("code")))
      for (const malformed of ["0:a", "1:bad\n", "1:s%2Ft", "1:b/c", "1:b?c", "1:b#c", "1:a:b"]) {
        expect(validToken(malformed)).toBe(false)
      }
    }).pipe(Effect.provide(security)),
  ))
})
