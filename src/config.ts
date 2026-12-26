import { Network } from "./services/networks.ts"
import { timingSafeEqual } from "node:crypto"
import { Config, Effect, Layer, Redacted, Schema } from "effect"
import { validToken } from "./security/vault.ts"
import { Settings, type Secret } from "./services/contracts.ts"

export class InvalidSetting extends Schema.TaggedError<InvalidSetting>()("InvalidSetting", {
  field: Schema.String,
}) {}

const invalid = (field: string) => new InvalidSetting({ field })
const required = (name: string) => Config.String(name).pipe(Effect.mapError(() => invalid(name)))
const secret = (name: string) => Config.Redacted(name).pipe(Effect.mapError(() => invalid(name)))

const readKey = Effect.fnUntraced(function* (name: string) {
  const key = yield* secret(name)
  const raw = Redacted.value(key)
  const bytes = Buffer.from(raw, "base64")
  if (bytes.length !== 32 || bytes.toString("base64") !== raw) return yield* invalid(name)
  return key
})

const equalKeys = (a: Secret, b: Secret) =>
  timingSafeEqual(Buffer.from(Redacted.value(a)), Buffer.from(Redacted.value(b)))

const optionalSecret = (name: string) => Config.Redacted(name).pipe(
  Config.withDefault(Redacted.make("")), Effect.mapError(() => invalid(name)),
)

const bounded = Effect.fnUntraced(function* (name: string, fallback: number, maximum: number) {
  const value = yield* Config.Int(name).pipe(Config.withDefault(fallback), Effect.mapError(() => invalid(name)))
  if (value < 1 || value > maximum) return yield* invalid(name)
  return value
})

const operations = Effect.fnUntraced(function* (encryptionKey: Secret, hmacKey: Secret) {
  const settings: Pick<Settings["Service"], "backup" | "metricsToken"> = {}
  const metrics = yield* optionalSecret("METRICS_TOKEN")
  const token = Redacted.value(metrics)
  if (token) {
    if (!Schema.is(Schema.String.check(Schema.isPattern(/^[a-zA-Z0-9._~+\/-]{32,128}={0,2}$/)))(token)
      || [encryptionKey, hmacKey].some((key) => token === Redacted.value(key))) return yield* invalid("METRICS_TOKEN")
    settings.metricsToken = metrics
  }
  const directory = yield* Config.String("BACKUP_DIRECTORY").pipe(
    Config.withDefault(""), Effect.mapError(() => invalid("BACKUP_DIRECTORY")),
  )
  const supplied = yield* optionalSecret("BACKUP_KEY_BASE64")
  if (directory || Redacted.value(supplied)) {
    if (!directory.trim() || directory.includes("\0")) return yield* invalid("BACKUP_DIRECTORY")
    const key = yield* readKey("BACKUP_KEY_BASE64")
    if (equalKeys(key, encryptionKey) || equalKeys(key, hmacKey) || Redacted.value(key) === token) {
      return yield* invalid("BACKUP_KEY_BASE64")
    }
    settings.backup = {
      directory, key, intervalHours: yield* bounded("BACKUP_INTERVAL_HOURS", 24, 168),
      retention: yield* bounded("BACKUP_RETENTION", 7, 365),
    }
  }
  return settings
})

const UserIds = Schema.Array(Schema.String.check(
  Schema.isPattern(/^[1-9][0-9]{0,15}$/),
  Schema.makeFilter((id) => Number.isSafeInteger(Number(id))),
)).check(Schema.isNonEmpty(), Schema.isUnique())

const readIds = Effect.fnUntraced(function* (name: string, excluded: ReadonlySet<string> = new Set()) {
  const required = name === "ADMIN_USER_IDS"
  const raw = yield* (required ? Config.String(name) : Config.String(name).pipe(Config.withDefault("")))
    .pipe(Effect.mapError(() => invalid(name)))
  if (!required && raw === "") return new Set<string>()
  const ids = raw.split(",").map((id) => id.trim())
  if (!Schema.is(UserIds)(ids) || ids.some((id) => excluded.has(id))) return yield* invalid(name)
  return new Set(ids)
})
const Host = Schema.String.check(Schema.isPattern(/^[a-zA-Z0-9.:-]+$/))

export const SettingsLive = Layer.effect(Settings, Effect.gen(function* () {
  const controllerToken = yield* secret("CONTROLLER_BOT_TOKEN")
  if (!validToken(Redacted.value(controllerToken))) return yield* invalid("CONTROLLER_BOT_TOKEN")
  const admins = yield* readIds("ADMIN_USER_IDS")
  const operators = yield* readIds("OPERATOR_USER_IDS", admins)
  const viewers = yield* readIds("VIEWER_USER_IDS", new Set([...admins, ...operators]))
  const encryptionKey = yield* readKey("BOT_ENCRYPTION_KEY_BASE64")
  const hmacKey = yield* readKey("TOKEN_HMAC_KEY_BASE64")
  if (equalKeys(encryptionKey, hmacKey)) return yield* invalid("TOKEN_HMAC_KEY_BASE64")
  const origin = yield* required("PUBLIC_ORIGIN")
  const url = URL.parse(origin)
  if (!url || url.protocol !== "https:" || (origin !== url.origin && origin !== url.origin + "/")) {
    return yield* invalid("PUBLIC_ORIGIN")
  }
  const host = yield* Config.String("LISTEN_HOST").pipe(
    Config.withDefault("127.0.0.1"), Effect.mapError(() => invalid("LISTEN_HOST")),
  )
  if (!Schema.is(Host)(host)) return yield* invalid("LISTEN_HOST")
  const port = yield* Config.Port("LISTEN_PORT").pipe(
    Config.withDefault(3000), Effect.mapError(() => invalid("LISTEN_PORT")),
  )
  if (port < 1) return yield* invalid("LISTEN_PORT")
  const databasePath = yield* Config.String("DATABASE_PATH").pipe(
    Config.withDefault("./data/gateway.sqlite"), Effect.mapError(() => invalid("DATABASE_PATH")),
  )
  if (!databasePath.trim() || databasePath === ":memory:" || databasePath.includes("\0")) {
    return yield* invalid("DATABASE_PATH")
  }
  const proxies = yield* Config.String("TRUSTED_PROXIES").pipe(
    Config.withDefault(""), Effect.mapError(() => invalid("TRUSTED_PROXIES")),
  )
  const trustedProxies = proxies === "" ? [] : proxies.split(",").map((entry) => entry.trim())
  if (trustedProxies.length > 8 || !trustedProxies.every(Schema.is(Network))) return yield* invalid("TRUSTED_PROXIES")
  return Settings.of({
    ...yield* operations(encryptionKey, hmacKey),
    controllerToken, admins, operators, viewers, publicOrigin: url.origin,
    host, port, databasePath, encryptionKey, hmacKey, trustedProxies,
  })
}))
