import { Effect, Schema } from "effect"
import { GatewayError, Registry, type Target } from "../services/contracts.ts"
import { allows, Network, networkRules, setNetworks, validIp, type NetworkScope } from "../services/networks.ts"
import { administration } from "./administration.ts"
import { back, button, confirm, pageSize, pagination, prompt, type Button, type Render, type Step } from "./ui.ts"

const describe = (list: readonly string[] | null) => list === null ? "Disabled" : list.join(", ") || "Deny all"

export const networks = Effect.fn("controller.networks")(function* (
  scope: NetworkScope, target: Target, cancel: Step, index = 0, binding = 0,
): Render {
  const { actor, settings, db } = yield* administration
  const { bots, credentials } = yield* (yield* Registry).snapshot()
  const credential = scope === "credential" ? credentials.find((c) => c.id === target.id) : undefined
  const bot = bots.find((b) => b.id === (scope === "bot" ? target.id : credential?.botIds[binding]))
  const current = scope === "bot" ? bot : credential
  if (!current || current.revision !== target.revision) return yield* new GatewayError({ kind: "Conflict" })
  const rules = yield* networkRules(db.sql, bot?.id ?? null, credential?.id ?? null)
  const list = rules[scope]
  const self = networks(scope, target, cancel, index, binding)
  const name = credential?.label ?? "@" + bot?.username
  const change = (next: readonly string[] | null) => confirm(
    `${name} · ${scope} networks\nBefore · ${describe(list)}\nAfter · ${describe(next)}\n\nEvery enabled list must match. This affects open polls and queued work. Apply now?`,
    setNetworks(db, settings)(actor, scope, target, next).pipe(Effect.as({
      text: "Network policy saved. New checks apply immediately.", rows: [[back(cancel)]],
    })), self,
  )
  const rows: Button[][] = []
  const start = index * pageSize
  for (const item of list?.slice(start, start + pageSize) ?? []) {
    rows.push([button("Remove network · " + item, change(list!.filter((n) => n !== item)))])
  }
  rows.push(...pagination(index, start + pageSize < (list?.length ?? 0), (i) => networks(scope, target, cancel, i, binding)))
  const add = (): Step => prompt("Enter one IPv4 or IPv6 address or CIDR range.", self, (s) =>
    Schema.is(Network)(s) && !list?.includes(s) ? change([...(list ?? []), s]) : add())
  const test = (): Step => prompt("Enter one client IP address to simulate. No request is sent.", self, (ip) =>
    validIp(ip) ? Effect.gen(function* () {
      yield* administration
      const fresh = yield* (yield* Registry).snapshot()
      const latest = scope === "bot" ? fresh.bots.find((b) => b.id === target.id)
        : fresh.credentials.find((c) => c.id === target.id)
      if (latest?.revision !== target.revision) return yield* new GatewayError({ kind: "Conflict" })
      const rules = yield* networkRules(db.sql, bot?.id ?? null, credential?.id ?? null)
      return {
        text: [`Bot · ${allows(rules.bot, ip) ? "Pass" : "Denied"}`,
          credential && `Credential · ${allows(rules.credential, ip) ? "Pass" : "Denied"}`,
          bot && allows(rules.bot, ip) && allows(rules.credential, ip) ? "Network check passed." : "Access blocked.",
        ].filter(Boolean).join("\n"), rows: [[back(self)]],
      }
    }) : test())
  if ((list?.length ?? 0) < 64) rows.push([button("Add network", add())])
  rows.push([button("Test IP access", test())])
  if (list !== null) rows.push([button("Disable", change(null))])
  if (credential && credential.botIds.length > 1) rows.push([button("Next bot", networks(scope, target, cancel, 0,
    (binding + 1) % credential.botIds.length))])
  rows.push([back(cancel)])
  return {
    text: [`${name} · Networks`, bot ? `@${bot.username} · ${describe(rules.bot)}` : "No bot binding.",
      credential && "Credential · " + describe(rules.credential), "All enabled lists must match. Removing the last range blocks all IPs."].filter(Boolean).join("\n\n"),
    rows,
  }
})
