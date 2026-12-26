import { expect, test } from "bun:test"
import { SqliteClient } from "@effect/sql-sqlite-bun"
import { ConfigProvider, Effect, Layer, Redacted } from "effect"
import { SettingsLive } from "../src/config.ts"
import { MigrationLive } from "../src/database/migrations.ts"
import { VaultLive } from "../src/security/vault.ts"
import { Registry, Settings, Telegram, type AdminCommand } from "../src/services/contracts.ts"
import { RegistryLive } from "../src/services/registry.ts"
import { actor, approve, issue, policy, rejects, request, secret, target } from "./registry.fixture.ts"

const configuration = (overrides: Record<string, string> = {}) => SettingsLive.pipe(
  Layer.provide(ConfigProvider.layer(ConfigProvider.fromUnknown({
    CONTROLLER_BOT_TOKEN: "555:offline",
    ADMIN_USER_IDS: actor,
    OPERATOR_USER_IDS: "44, 46",
    VIEWER_USER_IDS: "45",
    BOT_ENCRYPTION_KEY_BASE64: Buffer.alloc(32, 1).toString("base64"),
    TOKEN_HMAC_KEY_BASE64: Buffer.alloc(32, 2).toString("base64"),
    PUBLIC_ORIGIN: "https://example.invalid",
    ...overrides,
  }))),
)

test("role lists require owners, use disjoint numeric IDs and accept empty secondary roles", () =>
  Effect.runPromise(Effect.gen(function* () {
    const settings = yield* Effect.service(Settings).pipe(Effect.provide(configuration()))
    expect(settings.admins).toEqual(new Set([actor]))
    expect(settings.operators).toEqual(new Set(["44", "46"]))
    expect(settings.viewers).toEqual(new Set(["45"]))
    const empty = yield* Effect.service(Settings).pipe(Effect.provide(configuration({
      OPERATOR_USER_IDS: "", VIEWER_USER_IDS: "",
    })))
    expect(empty.operators?.size).toBe(0)
    expect(empty.viewers?.size).toBe(0)
    for (const [field, value] of [
      ["ADMIN_USER_IDS", ""],
      ["OPERATOR_USER_IDS", actor],
      ["OPERATOR_USER_IDS", "1,,2"],
      ["OPERATOR_USER_IDS", "0"],
      ["VIEWER_USER_IDS", "46"],
      ["VIEWER_USER_IDS", "9007199254740992"],
      ["VIEWER_USER_IDS", "45,45"],
    ] as const) {
      const failure = yield* Effect.service(Settings).pipe(
        Effect.provide(configuration({ [field]: value })), Effect.flip,
      )
      expect(failure.field).toBe(field)
    }
  })))

const db = MigrationLive.pipe(Layer.provideMerge(SqliteClient.layer({ filename: ":memory:" })))
const offline = Layer.succeed(Telegram, Telegram.of({
  verify: (token) => Effect.succeed({ id: Redacted.value(token).split(":")[0]!, username: "sample" }),
  send: () => Effect.die("Unexpected send"),
}))
const services = RegistryLive.pipe(
  Layer.provideMerge([db, VaultLive, offline]),
  Layer.provide(configuration()),
)

test("the registry enforces roles even if a caller bypasses controller menus", () =>
  Effect.runPromise(Effect.gen(function* () {
    const registry = yield* Registry
    const bot = yield* approve("managed", secret("678:offline"))
    const { row } = yield* issue("virtual", [bot])
    const restricted: AdminCommand[] = [
      { op: "enroll", mode: "relay" },
      { op: "approve", target: target(bot) },
      { op: "deny", target: target(bot) },
      { op: "retire", target: target(bot) },
      { op: "activate", target: target(bot) },
      { op: "auth", target: target(bot), auth: "token_only" },
      { op: "botPolicy", target: target(bot), policy: { ...policy, destinations: "any" } },
      { op: "credentialPolicy", target: target(row), policy, bots: [target(bot)], expiresAt: null },
      { op: "issue", kind: "virtual", label: "Denied", bots: [target(bot)], policy, expiresAt: null },
      { op: "enable", target: target(row) },
      { op: "rotate", target: target(row) },
      { op: "revoke", target: target(row) },
    ]
    for (const command of restricted) {
      for (const actor of ["44", "45", "88"]) {
        yield* rejects(registry.admin(actor, command), "Forbidden")
      }
    }
    const pause = { op: "disable", target: target(row) } as const
    const suspend = { op: "suspend", target: target(bot) } as const
    yield* rejects(registry.admin("45", pause), "Forbidden")
    yield* rejects(registry.admin("45", suspend), "Forbidden")
    yield* registry.admin("44", pause)
    yield* registry.admin("44", suspend)
    const { bots, credentials } = yield* registry.snapshot()
    expect(bots[0]?.status).toBe("disabled")
    expect(credentials[0]?.status).toBe("disabled")
    expect((yield* registry.audits(0, 2)).map((e) => [e.action, e.actor])).toEqual([
      ["suspend", "44"], ["disable", "44"],
    ])
    yield* registry.admin(actor, { op: "activate", target: target(bots[0]!) })
    const current = (yield* registry.snapshot()).credentials[0]!
    yield* registry.admin(actor, { op: "enable", target: target(current) })
    const code = yield* request({ op: "enroll", mode: "relay" })
    expect(Redacted.value(code).length).toBeGreaterThan(32)
  }).pipe(Effect.provide(services))))
