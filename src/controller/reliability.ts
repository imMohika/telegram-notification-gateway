import { Clock, Effect, Schema } from "effect"
import { GatewayError, Registry, Settings, type CredentialRecord, type Secret } from "../services/contracts.ts"
import { back, button, confirm, Operator, prompt, target, timestamp, type Render, type Step } from "./ui.ts"

type Scope = "gateway" | "bot" | "credential"

export const lockdown = Effect.fn("controller.lockdown")(function* (
  scope: Scope, id: string, previous: Step,
): Render {
  const registry = yield* Registry
  const actor = yield* Operator
  const { active, revision } = yield* registry.lockdown(actor, scope, id)
  const name = scope === "gateway" ? "Entire gateway" : `${scope} · ${id.slice(0, 8)}`
  const verb = active ? "End lockdown" : "Start lockdown"
  const consequences = active
    ? "Allow requests again under current policies and any other lockdowns. Cancelled sends stay cancelled."
    : "Block consumer requests and button delivery. Cancel queued sends in this scope permanently. In-flight requests may finish. Owner controls stay available."
  const apply = Effect.gen(function* () {
    yield* registry.lockdown(actor, scope, id, { active: !active, revision })
    return {
      text: name + (active ? "\nLockdown ended. Check Activity before resending." : "\nLockdown active. Review access before recovery."),
      rows: [[button("Review lockdown", lockdown(scope, id, previous))], [back(previous)]],
    }
  })
  return {
    text: `${name}\nLockdown · ${active ? "Active" : "Off"}\n\n${consequences}`,
    rows: [
      [button(verb, confirm(`${verb}?\n${name}\n\n${consequences}`, apply, previous))],
      [back(previous)],
    ],
  }
})

// Menu navigation refreshes the session timer, never the one-time exchange.
export const exchangeOpen = (code: Secret) => Registry.use((registry) => registry.exchangeId(code)).pipe(
  Effect.as(true),
  Effect.catchTag("GatewayError", (error) =>
    error.kind === "Unauthorized" ? Effect.succeed(false) : Effect.fail(error)),
)

export const credentialClaim = Effect.fnUntraced(function* (
  code: Secret, next: Step, note: string, home?: Step, open?: (id: string) => Step,
): Render {
  const { publicOrigin } = yield* Settings
  const id = yield* (yield* Registry).exchangeId(code)
  const endpoint = (publicOrigin + "/exchange/credentials").replaceAll("'", "'\\''")
  const expires = timestamp((yield* Clock.currentTimeMillis) + 300_000)
  const unavailable: Step = Effect.gen(function* () {
    const { credentials } = yield* (yield* Registry).snapshot()
    if (open && credentials.some((item) => item.id === id)) return yield* open(id)
    return {
      text: "This link expired or was used. Check app access before requesting another key.",
      rows: [[button("View apps", next)]],
    }
  })
  const cli: Step = Effect.gen(function* () {
    if (!(yield* exchangeOpen(code))) return yield* unavailable
    return {
      code,
      miniApp: { text: "🔑 Claim credential", url: publicOrigin + "/miniapp/claim/" + id },
      text: [
        "One-time credential claim",
        `Redeem once within 5 minutes. Expires by ${expires}. Keep the code private.`,
        note,
        "Tap Claim credential to reveal it once. Save it securely. Never paste it in chat.",
        "For another recipient, share the code privately instead. They can run this in Bash and paste the code when prompted.",
      ].join("\n\n"),
      command: [
        "(",
        "  read -rsp 'Claim code: ' code &&",
        `  curl -sS -X POST '${endpoint}' -H @- <<< "Authorization: Bearer $code"`,
        ")",
      ].join("\n"),
      rows: [[back(main)], [button("View apps", next)]],
    }
  })
  const check: Step = Effect.gen(function* () {
    if (!(yield* exchangeOpen(code))) return yield* unavailable
    return { text: "The key has not been claimed yet. Open the secure form and save the key before continuing.", rows: [[back(main), button("View apps", next)]] }
  })
  const main: Step = Effect.gen(function* () {
    if (!(yield* exchangeOpen(code))) return yield* unavailable
    return {
      sensitive: true,
      miniApp: { text: "Get app key", url: publicOrigin + "/miniapp/claim/" + id },
      text: ["Save your app key", "Open the secure form within five minutes. Copy the key or configuration before closing it. You can only reveal it once.", note].join("\n\n"),
      rows: [
        ...(open ? [[button("I saved the key", check)]] : []),
        [button("Use CLI or share code", cli)],
        [button("View apps", next), ...(home ? [button("Home", home)] : [])],
      ],
    }
  })
  return yield* main
})

const issue = Effect.fn("controller.rotate")(function* (
  credential: CredentialRecord, previous: Step, overlapMinutes: number,
): Render {
  const code = yield* (yield* Registry).admin(yield* Operator, {
    op: "rotate", target: target(credential), overlapMinutes,
  })
  if (!code) return yield* new GatewayError({ kind: "Unavailable" })
  return yield* credentialClaim(code, previous, overlapMinutes
    ? `The old credential stays valid for ${overlapMinutes} minutes after redemption, subject to expiry and revocation.`
    : "The old credential stops working on redemption. Revoke it immediately if compromised.")
})

const minutes = Schema.is(Schema.String.check(Schema.isPattern(/^[1-9]\d{0,4}$/)))

export const rotateCredential = Effect.fn("controller.rotateCredential")(function* (
  credential: CredentialRecord, previous: Step, overlapMinutes = 0,
): Render {
  const now = yield* Clock.currentTimeMillis
  const existing = (credential.previousUntil ?? 0) > now
  const custom = prompt("Send the overlap in whole minutes, from 1 to 10080 (7 days).",
    previous, (value) => minutes(value) && Number(value) <= 10_080
      ? rotateCredential(credential, previous, Number(value))
      : Effect.fail(new GatewayError({ kind: "BadRequest" })))
  return {
    text: [
      `Rotate ${credential.label}? · ${credential.id.slice(0, 8)}`,
      "Current version last authorized · " + timestamp(credential.currentUsed ?? null),
      credential.previousUntil != null && "Previous version last authorized · " + timestamp(credential.previousUsed ?? null),
      existing && "Prior overlap ends " + timestamp(credential.previousUntil!) + ". Another claim will end it early.",
      overlapMinutes ? `On claim, allow both versions for ${overlapMinutes} minutes, subject to expiry. Permissions, limits and callbacks are shared.`
        : "Replace the credential immediately on claim. Pending sends using retired versions will fail.",
      "For a suspected leak, revoke immediately. A rotation code alone changes nothing.",
    ].filter(Boolean).join("\n\n"),
    rows: [
      [button("Confirm", issue(credential, previous, overlapMinutes)), button("Cancel", previous)],
      [button("Set overlap", custom), ...(overlapMinutes ? [button("No overlap", rotateCredential(credential, previous))] : [])],
    ],
  }
})
