import { Registry } from "../src/services/contracts.ts"
import { expect, test } from "bun:test"
import { Clock, Effect, Redacted } from "effect"
import { TestClock } from "effect/testing"
import { fixture, fixtureTokens } from "./http.fixture.ts"
import { actor, approve, policy, rejects, request, run, secret, target } from "./registry.fixture.ts"
import { headers, launch } from "./miniapp.fixture.ts"

test("Mini App verifies launch, purpose and owner before enrollment and consumes the HTTPS exchange once", () =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const fx = yield* fixture
    const now = yield* Clock.currentTimeMillis
    const code = yield* request({ op: "enroll", mode: "managed" }).pipe(Effect.provideContext(fx.context))
    const path = "/miniapp/enroll/" + (yield* fx.registry.exchangeId(code))
    const page = yield* fx.call(path)
    expect(page.status).toBe(200)
    expect(page.headers.get("content-type")?.startsWith("text/html")).toBe(true)
    expect(page.headers.get("cache-control")).toBe("no-store")
    expect(page.headers.get("referrer-policy")).toBe("no-referrer")
    const html = yield* Effect.promise(() => page.text())
    const nonce = /<script nonce="([^"]+)">/.exec(html)?.[1]
    expect(!!nonce && page.headers.get("content-security-policy")?.includes("script-src 'nonce-" + nonce + "'")).toBe(true)
    expect(html.includes(Redacted.value(code))).toBe(false)
    const initData = launch(now)
    const post = (data: string, origin = headers.origin) => fx.call(path, {
      method: "POST", headers: { ...headers, origin }, body: JSON.stringify({ initData: data, token: fixtureTokens.managed }),
    })
    for (const bad of [launch(now, "100"), launch(now - 300_000), launch(now + 60_000),
      initData + "&user=other", initData.replace("Synthetic", "Forged"), "hash=invalid"]) {
      expect((yield* post(bad)).status).toBe(401)
    }
    expect((yield* post(initData, "https://other.invalid")).status).toBe(400)
    expect((yield* fx.call(path.replace("/enroll/", "/claim/"), {
      method: "POST", headers, body: JSON.stringify({ initData }),
    })).status).toBe(401)
    expect(fx.upstream.calls).toBe(0)
    expect((yield* post(initData)).status).toBe(202)
    expect((yield* post(initData)).status).toBe(401)
    yield* rejects(fx.registry.enroll(code, secret(fixtureTokens.managed)))
    expect(fx.upstream.calls).toBe(1)
    expect((yield* fx.registry.snapshot()).bots[0]?.status).toBe("pending")
    const telemetry = JSON.stringify([fx.logs, fx.spans.map((span) => Object.fromEntries(span.attributes))])
    for (const raw of [initData, "Synthetic", fixtureTokens.managed, Redacted.value(code)]) {
      expect(telemetry.includes(raw)).toBe(false)
    }
  }))))

test("Mini App claims and rotations compete with bearer redemption and never replay the response", () =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const fx = yield* fixture
    const bot = yield* approve("managed", secret(fixtureTokens.managed)).pipe(Effect.provideContext(fx.context))
    const claim = yield* request({ op: "issue", kind: "virtual", label: "App", bots: [target(bot)], policy, expiresAt: null })
      .pipe(Effect.provideContext(fx.context))
    const initData = launch(yield* Clock.currentTimeMillis)
    const redeem = (id: string) => fx.call("/miniapp/claim/" + id, {
      method: "POST", headers, body: JSON.stringify({ initData }),
    })
    const id = yield* fx.registry.exchangeId(claim)
    const response = yield* redeem(id)
    expect(response.status).toBe(200)
    expect(response.headers.get("cache-control")).toBe("no-store")
    const data = yield* Effect.promise(() => response.json() as Promise<{ result: { token: string } }>)
    const token = secret(data.result.token)
    yield* fx.registry.authenticate({ token, key: null }, "getMe")
    expect((yield* redeem(id)).status).toBe(401)
    yield* rejects(fx.registry.claim(claim))
    const current = (yield* fx.registry.snapshot()).credentials[0]!
    const rotation = yield* request({ op: "rotate", target: target(current) }).pipe(Effect.provideContext(fx.context))
    const ref = yield* fx.registry.exchangeId(rotation)
    const results = yield* Effect.all([redeem(ref), fx.call("/exchange/credentials", {
      method: "POST", headers: { authorization: "Bearer " + Redacted.value(rotation) },
    })], { concurrency: "unbounded" })
    expect(results.map((r) => r.status).sort()).toEqual([200, 401])
    yield* rejects(fx.registry.authenticate({ token, key: null }, "getMe"))
    expect(JSON.stringify(fx.logs).includes(data.result.token)).toBe(false)
  }))))

test("a fresh launch cannot redeem an expired exchange", () =>
  run(Effect.gen(function* () {
    const registry = yield* Registry
    const code = yield* request({ op: "enroll", mode: "relay" })
    const exchangeId = yield* registry.exchangeId(code)
    yield* TestClock.adjust("5 minutes")
    yield* rejects(registry.enroll({ actor, exchangeId }, secret(fixtureTokens.keyed)))
  })))
