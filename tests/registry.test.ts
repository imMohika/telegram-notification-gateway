import { expect, test } from "bun:test"
import { Clock, Effect, Exit, Redacted } from "effect"
import { SqlClient } from "effect/sql"
import { TestClock } from "effect/testing"
import { Registry, type Activity, type AdminCommand } from "../src/services/contracts.ts"
import { actor, approve, issue, policy, rejects, request, run, secret, stage, target } from "./registry.fixture.ts"

test("enrollment verifies one exact token only once and never contacts Telegram for invalid inputs", async () => {
  let calls = 0
  await run(Effect.gen(function* () {
    const reg = yield* Registry
    const code = yield* request({ op: "enroll", mode: "relay" })
    const token = secret("888:fixture")
    for (const input of [" :s", "abc:foo", "888:x#y", "888:x%2Fy", "888:x?y", "888:x/y", "888:x\n"]) {
      yield* rejects(reg.enroll(code, secret(input)), "BadRequest")
    }
    yield* rejects(reg.claim(code))
    yield* rejects(reg.enroll(secret("bad-code"), token))
    const controller = yield* request({ op: "enroll", mode: "relay" })
    yield* rejects(reg.enroll(controller, secret("555:wrong")), "BadRequest")
    expect(calls).toBe(0)
    const results = yield* Effect.all([0, 1].map(() => Effect.exit(reg.enroll(code, token))), { concurrency: 2 })
    expect(results.filter(Exit.isSuccess)).toHaveLength(1)
    expect(calls).toBe(1)
    yield* rejects(reg.authenticate({ token, key: null }, "getMe"))
    const candidate = (yield* reg.snapshot()).bots[0]!
    yield* reg.admin(actor, { op: "deny", target: target(candidate) })
    yield* rejects(reg.admin(actor, { op: "approve", target: target(candidate) }), "BadRequest")
    expect((yield* reg.snapshot()).bots).toHaveLength(0)
  }), ":memory:", () => { calls++ })
})

test("token-only relay is opt-in, defaults to no chats and fails closed after replacement or suspension", () =>
  run(Effect.gen(function* () {
    const reg = yield* Registry
    const token = secret("100:original")
    const first = yield* approve("relay", token)
    const auth = { token, key: null }
    yield* rejects(reg.authenticate(auth, "getMe"))
    const toggle: AdminCommand = { op: "auth", target: target(first), auth: "token_only" }
    yield* reg.admin(actor, toggle)
    yield* rejects(reg.admin(actor, toggle), "BadRequest")
    expect((yield* reg.authorize(auth, "getMe", null)).botLimit).toBe(120)
    yield* rejects(reg.authorize(auth, "sendMessage", "101"), "Forbidden")
    yield* rejects(reg.authenticate({ token, key: secret("invalid") }, "getMe"))
    yield* rejects(reg.authenticate({ token: secret("100:variant"), key: null }, "getMe"))
    const bot = (yield* reg.snapshot()).bots[0]!
    const next = { token: secret("100:replacement"), key: null }
    const second = yield* approve("relay", next.token, bot)
    yield* rejects(reg.authenticate(auth, "getMe"))
    yield* reg.authenticate(next, "getMe")
    yield* reg.admin(actor, { op: "suspend", target: target(second) })
    yield* rejects(reg.authenticate(next, "getMe"))
    const disabled = (yield* reg.snapshot()).bots[0]!
    yield* reg.admin(actor, { op: "activate", target: target(disabled) })
    yield* reg.authenticate(next, "getMe")
    const third = (yield* reg.snapshot()).bots[0]!
    yield* reg.admin(actor, { op: "retire", target: target(third) })
    yield* rejects(reg.authenticate(next, "getMe"))
  })))

test("a relay key spans only its own approved revisions, with explicit rebinding after replacement", () =>
  run(Effect.gen(function* () {
    const reg = yield* Registry
    const one = yield* approve("relay", secret("101:one"))
    const two = yield* approve("relay", secret("102:two"))
    yield* approve("relay", secret("103:three"))
    const { value: key } = yield* issue("relay", [one, two])
    for (const token of ["101:one", "102:two"]) {
      yield* reg.authenticate({ token: secret(token), key }, "getMe")
    }
    yield* rejects(reg.authenticate({ token: secret("103:three"), key }, "getMe"))
    yield* rejects(reg.authenticate({ token: secret("101:one"), key: secret("other") }, "getMe"))
    const next = secret("101:next")
    const replaced = yield* approve("relay", next, one)
    yield* rejects(reg.authenticate({ token: next, key }, "getMe"))
    yield* rejects(reg.authenticate({ token: secret("101:one"), key }, "getMe"))
    yield* reg.authenticate({ token: secret("102:two"), key }, "getMe")
    const row = (yield* reg.snapshot()).credentials[0]!
    expect(row.botIds).toEqual([two.id])
    yield* reg.admin(actor, { op: "credentialPolicy", target: target(row), policy,
      expiresAt: null, bots: [target(two), target(replaced)] })
    yield* reg.authenticate({ token: next, key }, "getMe")
  })))

test("virtual credentials hide actual managed tokens and still work after a managed token swap", () =>
  run(Effect.gen(function* () {
    const reg = yield* Registry
    const token = secret("104:managed")
    const bot = yield* approve("managed", token)
    const grant = yield* issue("virtual", [bot])
    const auth = { token: grant.value, key: null }
    yield* rejects(reg.authenticate({ token, key: null }, "getMe"))
    yield* rejects(reg.authenticate({ token: grant.value, key: secret("extraneous") }, "getMe"))
    expect(Redacted.value(grant.value).startsWith("104:")).toBe(true)
    const next = secret("104:replacement")
    yield* approve("managed", next, bot)
    const access = yield* reg.authenticate(auth, "getMe")
    expect(Redacted.value(access.token) === Redacted.value(next)).toBe(true)
    const code = yield* request({ op: "enroll", mode: "relay" })
    yield* rejects(reg.enroll(code, secret("104:duplicate")), "BadRequest")
    const second = yield* approve("managed", secret("105:second"))
    yield* rejects(reg.admin(actor, {
      op: "credentialPolicy", target: target(grant.row), bots: [target(second)], policy, expiresAt: null,
    }), "BadRequest")
  })))

test("bot and credential restrictions intersect, including opt-in editing and empty allowlists", () =>
  run(Effect.gen(function* () {
    const reg = yield* Registry
    const initial = yield* approve("managed", secret("111:test"))
    yield* reg.admin(actor, { op: "botPolicy", target: target(initial),
      policy: { ...policy, destinations: "any", methods: [...policy.methods, "editMessageText"] } })
    const bot = (yield* reg.snapshot()).bots[0]!
    const { value, row } = yield* issue("virtual", [bot])
    const auth = { token: value, key: null }
    yield* reg.authorize(auth, "sendMessage", "@public")
    yield* rejects(reg.authorize(auth, "sendMessage", null), "Forbidden")
    yield* rejects(reg.authorize(auth, "editMessageText", "42"), "Forbidden")
    yield* reg.admin(actor, { op: "credentialPolicy", target: target(row), bots: [target(bot)],
      policy: { ...policy, destinations: "allowlist", chats: ["-123"], methods: ["editMessageText"] }, expiresAt: null })
    yield* rejects(reg.authorize(auth, "sendMessage", "-123"), "Forbidden")
    yield* rejects(reg.authorize(auth, "editMessageText", "@public"), "Forbidden")
    yield* reg.authorize(auth, "editMessageText", "-123")
    yield* reg.admin(actor, { op: "botPolicy", target: target(bot),
      policy: { ...bot.policy, destinations: "allowlist", chats: [] } })
    yield* rejects(reg.authorize(auth, "editMessageText", "-123"), "Forbidden")
  })))

test("forged grants, invalid policies and stale changes fail without creating any credentials", () =>
  run(Effect.gen(function* () {
    const reg = yield* Registry
    const bot = yield* approve("managed", secret("112:test"))
    const grant = {
      op: "issue", kind: "virtual", bots: [target(bot)], label: "fixture", expiresAt: null, policy,
    } as const
    for (const bad of [
      { ...grant, kind: "relay" }, { ...grant, label: "   " },
      { ...grant, label: "rk_" + "a".repeat(43) },
      { ...grant, label: "ex_" + "b".repeat(43) },
      { ...grant, label: "x rk_" + "c".repeat(43) },
      { ...grant, bots: [] }, { ...grant, bots: [target(bot), target(bot)] },
      { ...grant, bots: [{ id: bot.id, revision: bot.revision + 1 }] },
      { ...grant, expiresAt: 0 },
      { ...grant, policy: { ...policy, limit: 0 } },
      { ...grant, policy: { ...policy, chats: ["+01"] } },
      { ...grant, policy: { ...policy, chats: ["@bot"] } },
      { ...grant, policy: { ...policy, chats: ["123456789123456789123456789"] } },
      { op: "botPolicy", target: target(bot), policy },
    ] satisfies AdminCommand[]) {
      yield* rejects(reg.admin(actor, bad), "BadRequest")
    }
    yield* rejects(reg.admin("spoof", grant), "BadRequest")
    yield* rejects(reg.admin("74123", grant), "Forbidden")
    expect((yield* reg.snapshot()).credentials).toHaveLength(0)
  })))

test("rotations and simultaneous claims have exactly one winner", () =>
  run(Effect.gen(function* () {
    const reg = yield* Registry
    const bot = yield* approve("managed", secret("120:fixture"))
    const issueCode = yield* request({
      op: "issue", kind: "virtual", label: "race", bots: [target(bot)], expiresAt: null, policy,
    })
    const claims = yield* Effect.all([0, 1].map(() => Effect.exit(reg.claim(issueCode))), { concurrency: 2 })
    const granted = claims.filter(Exit.isSuccess)
    expect(granted).toHaveLength(1)
    const auth = { token: granted[0]!.value, key: null }
    const credential = (yield* reg.snapshot()).credentials[0]!
    const rotation = { op: "rotate", target: target(credential) } as const
    const first = yield* request(rotation)
    const second = yield* request(rotation)
    yield* reg.authenticate(auth, "getMe")
    const next = yield* reg.claim(first)
    yield* rejects(reg.claim(second))
    yield* rejects(reg.claim(first))
    yield* rejects(reg.authenticate(auth, "getMe"))
    yield* reg.authenticate({ token: next, key: null }, "getMe")
    expect((yield* reg.snapshot()).credentials).toHaveLength(1)
  })))

test("revision checks close the claim window after bot or credential changes", () =>
  run(Effect.gen(function* () {
    const reg = yield* Registry
    const initial = yield* approve("managed", secret("121:fixture"))
    yield* issue("virtual", [initial])
    const currentTarget = reg.snapshot().pipe(Effect.map((s) => target(s.credentials[0]!)))
    const rotate = () => currentTarget.pipe(Effect.flatMap((ref) => request({ op: "rotate", target: ref })))
    const duringSuspension = yield* rotate()
    yield* reg.admin(actor, { op: "suspend", target: target(initial) })
    const disabled = (yield* reg.snapshot()).bots[0]!
    yield* reg.admin(actor, { op: "activate", target: target(disabled) })
    yield* rejects(reg.claim(duringSuspension))

    const bot = (yield* reg.snapshot()).bots[0]!
    const duringReplacement = yield* rotate()
    const replaced = yield* approve("managed", secret("121:new"), bot)
    yield* rejects(reg.claim(duringReplacement))

    const duringPolicyChange = yield* rotate()
    yield* reg.admin(actor, { op: "botPolicy", target: target(replaced),
      policy: { ...policy, destinations: "any" } })
    yield* rejects(reg.claim(duringPolicyChange))

    const duringRevocation = yield* rotate()
    yield* reg.admin(actor, { op: "revoke", target: yield* currentTarget })
    yield* rejects(reg.claim(duringRevocation))
    const revoked = (yield* reg.snapshot()).credentials[0]!
    yield* rejects(reg.admin(actor, { op: "enable", target: target(revoked) }), "BadRequest")
  })))

test("expiration boundaries, disablement, revocation and expiry of an unclaimed rotation are independent", () =>
  run(Effect.gen(function* () {
    const reg = yield* Registry
    const bot = yield* approve("managed", secret("122:test"))
    const grant = yield* issue("virtual", [bot], 1000)
    const other = yield* issue("virtual", [bot])
    const auth = { token: grant.value, key: null }
    const separate = { token: other.value, key: null }
    yield* TestClock.adjust(999)
    yield* reg.authenticate(auth, "getMe")
    yield* TestClock.adjust(1)
    yield* rejects(reg.authenticate(auth, "getMe"))
    const code = yield* request({ op: "rotate", target: target(other.row) })
    yield* TestClock.adjust("5 minutes")
    yield* rejects(reg.claim(code))
    yield* reg.authenticate(separate, "getMe")
    yield* reg.admin(actor, { op: "disable", target: target(other.row) })
    yield* rejects(reg.authenticate(separate, "getMe"))
    const disabled = (yield* reg.snapshot()).credentials[0]!
    yield* reg.admin(actor, { op: "enable", target: target(disabled) })
    yield* reg.authenticate(separate, "getMe")
    const active = (yield* reg.snapshot()).credentials[0]!
    yield* reg.admin(actor, { op: "revoke", target: target(active) })
    yield* rejects(reg.authenticate(separate, "getMe"))
  })))

test("pending candidates expire and a change rolls back if its audit write fails", () =>
  run(Effect.gen(function* () {
    const reg = yield* Registry
    const sql = yield* SqlClient.SqlClient
    const pending = yield* stage("relay", secret("125:test"))
    yield* TestClock.adjust("15 minutes")
    yield* rejects(reg.admin(actor, { op: "approve", target: target(pending) }), "BadRequest")
    expect((yield* reg.snapshot()).bots).toBeEmpty()
    const one = yield* approve("relay", secret("126:test"))
    yield* sql`CREATE TRIGGER reject_audit BEFORE INSERT ON audit BEGIN SELECT RAISE(ABORT, 'fixture'); END`
    yield* rejects(reg.admin(actor, { op: "suspend", target: target(one) }), "Unavailable")
    expect((yield* reg.snapshot()).bots[0]?.status).toBe("active")
    yield* sql`DROP TABLE activity`
    yield* rejects(reg.ready(), "Unavailable")
  })))

test("activity filtering, ordering, last use, audit history and separate retention windows", () =>
  run(Effect.gen(function* () {
    const reg = yield* Registry
    yield* reg.ready()
    const one = yield* approve("managed", secret("130:first"))
    const two = yield* approve("managed", secret("131:second"))
    const grant = yield* issue("virtual", [one])
    const at = yield* Clock.currentTimeMillis
    const record: Activity = { requestId: "first", botId: one.id, credentialId: grant.row.id,
      at, method: "sendMessage", durationMs: 5, status: 200, outcome: "accepted", category: null }
    yield* reg.record(record)
    yield* reg.record({ ...record, requestId: "second", botId: two.id, credentialId: null,
      status: 504, outcome: "unknown", category: "Timeout", at: at + 1 })
    yield* TestClock.adjust(1)
    const page = { offset: 0, limit: 1 }
    const state = yield* reg.snapshot()
    expect(state.today).toBe(1)
    expect(state.failed).toBe(1)
    expect(state.credentials[0]!.lastUsed).toBe(at)
    expect((yield* reg.history(page))[0]?.outcome).toBe("unknown")
    expect((yield* reg.history({ ...page, offset: 1 }))[0]?.requestId).toBe("first")
    expect(yield* reg.history({ ...page, credentialId: grant.row.id })).toEqual([record])
    expect(yield* reg.history({ ...page, botId: one.id })).toEqual([record])
    expect((yield* reg.audits(0, 1))[0]?.action).toBe("issue")
    yield* TestClock.adjust("31 days")
    yield* reg.prune()
    expect(yield* reg.history(page)).toBeEmpty()
    expect(yield* reg.audits(0, 1)).toHaveLength(1)
    yield* TestClock.adjust("60 days")
    yield* reg.prune()
    expect(yield* reg.audits(0, 1)).toBeEmpty()
  })))

test("bot changes invalidate pending credential confirmations without revoking the grant", async () => {
  await run(Effect.gen(function* () {
    const reg = yield* Registry
    const bot = yield* approve("managed", secret("901:testfixture"))
    const { row, value } = yield* issue("virtual", [bot])
    const switchTo = (destinations: "any" | "allowlist", revision: number) => reg.admin(actor, {
      op: "botPolicy", target: { id: bot.id, revision }, policy: { ...bot.policy, destinations },
    })
    yield* switchTo("any", bot.revision)
    yield* rejects(reg.admin(actor, { op: "rotate", target: target(row) }), "BadRequest")
    yield* reg.authenticate({ token: value, key: null }, "getMe")
    const current = (yield* reg.snapshot()).credentials[0]!
    yield* reg.admin(actor, { op: "disable", target: target(current) })
    const disabled = (yield* reg.snapshot()).credentials[0]!
    yield* switchTo("allowlist", bot.revision + 1)
    yield* rejects(reg.admin(actor, { op: "enable", target: target(disabled) }), "BadRequest")
    yield* rejects(reg.authenticate({ token: value, key: null }, "getMe"))
  }))
})
