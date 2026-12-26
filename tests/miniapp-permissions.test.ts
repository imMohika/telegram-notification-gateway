import { expect, test } from "bun:test"
import { Clock, Effect } from "effect"
import { TestClock } from "effect/testing"
import { permissions, type PermissionTarget } from "../src/gateway/miniapp-permissions.ts"
import { Registry, type GatewayError } from "../src/services/contracts.ts"
import { fixture, fixtureTokens } from "./http.fixture.ts"
import { headers, launch } from "./miniapp.fixture.ts"
import { actor, approve, issue, policy, run, secret, target } from "./registry.fixture.ts"

const draft = { action: "review", methods: ["getMe", "sendMessage"], destinations: "allowlist", chats: ["-100"], limit: 17 }
const open = Effect.fnUntraced(function* (ref: PermissionTarget) {
  const registry = yield* Registry
  registry.toolSessions.set(actor, {
    id: "form", expires: (yield* Clock.currentTimeMillis) + 300_000, revision: 0, role: "owner",
    tool: { purpose: "permissions", target: ref },
  })
})
const check = Effect.fnUntraced(function* (ref: PermissionTarget, body: unknown, launch = "form") {
  const response = yield* permissions(actor, ref, body, launch)
  const data = yield* Effect.promise(() => response.json() as Promise<{ result: {
    reviewId: string; effective: { name: string; details: string }[]; saved: boolean
  } }>)
  return data.result
})
const denied = Effect.fnUntraced(function* (
  attempt: ReturnType<typeof permissions>, kind: GatewayError["kind"],
) {
  expect((yield* Effect.flip(attempt)).kind).toBe(kind)
})

test("the signed permission route saves once and rejects cross-owner and superseded sessions", () =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const fx = yield* fixture
    const now = yield* Clock.currentTimeMillis
    const bot = yield* approve("managed", secret(fixtureTokens.managed)).pipe(Effect.provideContext(fx.context))
    const id = crypto.randomUUID()
    fx.registry.toolSessions.set(actor, {
      id, expires: now + 300_000, revision: 0, role: "owner",
      tool: { purpose: "permissions", target: { kind: "bot", ...target(bot) } },
    })
    const path = "/miniapp/permissions/" + id
    const post = (values: object, owner = actor) => fx.call(path, {
      method: "POST", headers, body: JSON.stringify({ initData: launch(now, owner), ...values }),
    })
    const page = yield* fx.call(path)
    const html = yield* Effect.promise(() => page.text())
    expect(html.includes("Confirm and save") && html.includes("tgWebAppData") && !html.includes("{{bridge}}")).toBeTrue()
    expect((yield* post({ action: "load" }, "100")).status).toBe(401)
    expect((yield* post({ action: "load" })).status).toBe(200)
    const response = yield* post(draft)
    expect(response.status).toBe(200)
    const data = yield* Effect.promise(() => response.json() as Promise<{ result: { reviewId: string } }>)
    const save = { action: "save", reviewId: data.result.reviewId }
    expect((yield* post(save)).status).toBe(200)
    expect((yield* post(save)).status).toBe(409)
    fx.registry.toolSessions.delete(actor)
    expect((yield* post({ action: "load" })).status).toBe(401)
    expect((yield* fx.registry.snapshot()).bots[0]!.policy.limit).toBe(draft.limit)
  }))))

test("permission forms limit the editable fields and save only the reviewed bot policy", () =>
  run(Effect.gen(function* () {
    const registry = yield* Registry
    const bot = yield* approve("managed", secret("101:test"))
    const extras = {
      allowFormatting: false, topics: ["-100:5"], templates: [{ name: "Build", text: "PRIVATE_TEMPLATE" }],
    }
    yield* registry.admin(actor, { op: "botPolicy", target: target(bot), policy: { ...bot.policy, ...extras } })
    const ref: PermissionTarget = { kind: "bot", ...target((yield* registry.snapshot()).bots[0]!) }
    yield* open(ref)
    const loaded = yield* check(ref, { action: "load" })
    expect(JSON.stringify(loaded).includes("PRIVATE_TEMPLATE")).toBeFalse()
    yield* denied(permissions("100", ref, { action: "load" }, "form"), "Forbidden")
    for (const body of [
      { ...draft, allowFormatting: true }, { ...draft, destinations: "inherit", chats: [] },
      { ...draft, destinations: "any" }, { ...draft, methods: ["setWebhook"] }, { ...draft, limit: 0 },
      { ...draft, chats: ["-100", "-100"] }, { ...draft, chats: ["9007199254740992"] },
    ]) yield* denied(permissions(actor, ref, body, "form"), "BadRequest")
    const first = yield* check(ref, draft)
    expect(JSON.stringify(first).includes("PRIVATE_TEMPLATE")).toBeFalse()
    const review = yield* check(ref, { ...draft, limit: 19 })
    const save = { action: "save", reviewId: review.reviewId }
    yield* denied(permissions(actor, ref, { ...save, limit: 37 }, "form"), "BadRequest")
    yield* denied(permissions(actor, ref, { ...save, reviewId: first.reviewId }, "form"), "Conflict")
    yield* denied(permissions(actor, ref, save, "other"), "Conflict")
    yield* denied(permissions(actor, { ...ref, kind: "credential" }, save, "form"), "Conflict")
    expect((yield* registry.snapshot()).bots[0]!.revision).toBe(ref.revision)
    expect((yield* check(ref, save)).saved).toBeTrue()
    yield* denied(permissions(actor, ref, save, "form"), "Conflict")
    yield* denied(permissions(actor, ref, { action: "load" }, "form"), "Conflict")
    const updated = (yield* registry.snapshot()).bots[0]!
    expect(updated.revision).toBe(ref.revision + 1)
    expect(updated.policy.limit).toBe(19)
    expect(updated.policy.chats).toEqual(["-100"])
    expect(updated.policy.allowFormatting).toBeFalse()
    expect(updated.policy.topics).toEqual(extras.topics)
    expect(updated.policy.templates?.[0]?.text === extras.templates[0]?.text).toBeTrue()
  })))

test("shared relay review intersects every bot, preserves expiry and bindings and affects the next request", () =>
  run(Effect.gen(function* () {
    const registry = yield* Registry
    const one = secret("201:test")
    const two = secret("202:test")
    for (const [token, chat] of [[one, "-100"], [two, "-200"]] as const) {
      const bot = yield* approve("relay", token)
      yield* registry.admin(actor, {
        op: "botPolicy", target: target(bot),
        policy: { ...policy, destinations: "allowlist", chats: [chat], limit: 12, allowFormatting: false },
      })
    }
    const { bots } = yield* registry.snapshot()
    const { row, value } = yield* issue("relay", bots, 3_600_000)
    const ref: PermissionTarget = { kind: "credential", ...target(row) }
    yield* open(ref)
    const review = yield* check(ref, draft)
    expect(review.effective.length).toBe(2)
    expect(review.effective.every((item) => item.details.includes("Limit · 12") && item.details.includes("Plain text only"))).toBeTrue()
    expect(review.effective.find((item) => item.name === "@test_202")?.details.includes("No destinations")).toBeTrue()
    const access = (token: typeof value, chat: string) => registry.authorize({ token, key: value }, "sendMessage", chat)
    yield* access(two, "-200")
    yield* check(ref, { action: "save", reviewId: review.reviewId })
    yield* access(one, "-100")
    expect((yield* Effect.flip(access(two, "-200"))).kind).toBe("Forbidden")
    const saved = (yield* registry.snapshot()).credentials[0]!
    expect(saved.expiresAt).toBe(row.expiresAt)
    expect(saved.botIds).toEqual(row.botIds)
    expect(saved.policy.methods).toEqual(["getMe", "sendMessage"])
  })))

test("reviewed exceptions preserve inheritance and cannot override the bot", () =>
  run(Effect.gen(function* () {
    const registry = yield* Registry
    const bot = yield* approve("managed", secret("501:synthetic"))
    const { row, value } = yield* issue("virtual", [bot])
    const ref: PermissionTarget = { kind: "credential", ...target(row) }
    yield* open(ref)
    const input = {
      action: "review", methods: ["editMessageText"], deniedMethods: ["sendPhoto"],
      destinations: "inherit", chats: [], limit: "inherit", formatting: "deny",
    }
    yield* denied(permissions(actor, ref, { ...input, deniedMethods: input.methods }, "form"), "BadRequest")
    const review = yield* check(ref, input)
    const details = review.effective[0]!.details
    expect(details).toContain("sendMessage")
    expect(details).toContain("sendRichMessage blocked")
    expect(details).not.toContain("sendPhoto")
    expect(details).not.toContain("editMessageText")
    yield* check(ref, { action: "save", reviewId: review.reviewId })
    const auth = { token: value, key: null }
    expect((yield* registry.authenticate(auth, "sendMessage")).credentialLimit).toBeNull()
    for (const method of ["sendPhoto", "editMessageText"] as const) {
      expect((yield* Effect.flip(registry.authenticate(auth, method))).kind).toBe("Forbidden")
    }
    const saved = (yield* registry.snapshot()).credentials[0]!
    const next: PermissionTarget = { kind: "credential", ...target(saved) }
    yield* open(next)
    yield* denied(permissions(actor, next, draft, "form"), "BadRequest")
    const rate = yield* check(next, { ...input, limit: 25 })
    yield* check(next, { action: "save", reviewId: rate.reviewId })
    const limited = (yield* registry.snapshot()).credentials[0]!
    expect(limited.policy).toEqual({ ...saved.policy, limit: 25 })
    const final: PermissionTarget = { kind: "credential", ...target(limited) }
    yield* open(final)
    const clear = yield* check(final, { ...input, formatting: "inherit" })
    yield* check(final, { action: "save", reviewId: clear.reviewId })
    expect((yield* registry.snapshot()).credentials[0]!.policy.allowFormatting).toBeUndefined()
  })))

test("confirmation fails after review expiry or a policy change on a bound bot", () =>
  run(Effect.gen(function* () {
    const registry = yield* Registry
    const bot = yield* approve("managed", secret("301:test"))
    const { row } = yield* issue("virtual", [bot])
    const ref: PermissionTarget = { kind: "credential", ...target(row) }
    yield* open(ref)
    const expired = yield* check(ref, draft)
    yield* TestClock.adjust("5 minutes")
    yield* denied(permissions(actor, ref, { action: "save", reviewId: expired.reviewId }, "form"), "Conflict")
    yield* open(ref)
    yield* denied(permissions(actor, ref, { action: "save", reviewId: expired.reviewId }, "form"), "Conflict")
    const stale = yield* check(ref, draft)
    yield* registry.admin(actor, { op: "botPolicy", target: target(bot), policy: { ...bot.policy, limit: 9 } })
    const afterBotEdit = (yield* registry.snapshot()).credentials[0]!
    yield* denied(permissions(actor, ref, { action: "save", reviewId: stale.reviewId }, "form"), "Conflict")
    expect((yield* registry.snapshot()).credentials[0]!.revision).toBe(afterBotEdit.revision)
    expect(afterBotEdit.policy.limit).toBe(row.policy.limit)
  })))
