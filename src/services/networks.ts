import { isIP } from "node:net"
import { Clock, Effect, Schema } from "effect"
import type { SqlClient } from "effect/sql"
import type { Records } from "../database/records.ts"
import { GatewayError, type Settings, type Target } from "./contracts.ts"
import { requireOwner } from "./members.ts"
import { invalid, protect } from "./registry/schema.ts"

export type NetworkScope = "bot" | "credential"

// Parse IPv6 through the URL standard's canonical eight hex groups. Treat
// IPv4-mapped socket addresses exactly like their native IPv4 equivalents.
function address(value: string) {
  if (value.includes("%")) return
  const family = isIP(value)
  if (family === 4) {
    return { width: 32, bits: value.split(".").reduce((n, octet) => (n << 8n) | BigInt(octet), 0n) }
  }
  if (family !== 6) return
  const host = URL.parse("http://[" + value + "]/")?.hostname.slice(1, -1)
  if (!host) return
  const [a, b] = host.split("::")
  const left = a ? a.split(":") : []
  const right = b ? b.split(":") : []
  const groups = [...left, ...Array<string>(8 - left.length - right.length).fill("0"), ...right]
  const bits = groups.reduce((n, group) => (n << 16n) | BigInt("0x" + group), 0n)
  return bits >> 32n === 65535n ? { width: 32, bits: bits & 0xffffffffn } : { width: 128, bits }
}

function range(input: string) {
  const [host, prefix, extra] = input.split("/")
  if (!host || extra !== undefined || (prefix !== undefined && !/^(?:0|[1-9]\d{0,2})$/.test(prefix))) return
  const ip = address(host)
  if (!ip) return
  // Mapped IPv6 literals are accepted as hosts only, avoiding ambiguous prefixes.
  if (prefix !== undefined && ip.width === 32 && host.includes(":")) return
  const length = prefix === undefined ? ip.width : Number(prefix)
  if (length <= ip.width) return { ...ip, shift: BigInt(ip.width - length) }
}

export const Network = Schema.String.check(Schema.isMaxLength(64), Schema.makeFilter((s) => !!range(s)))
export const Networks = Schema.Array(Network).check(Schema.isUnique(), Schema.isMaxLength(64))
export const validIp = Schema.is(Schema.String.check(Schema.makeFilter((s) => !!address(s))))
export function allows(cidrs: readonly string[] | null, ip?: string) {
  if (cidrs === null) return true
  const client = ip && address(ip)
  return !!client && cidrs.some((entry) => {
    const network = range(entry)
    return network && network.width === client.width && (client.bits >> network.shift) === (network.bits >> network.shift)
  })
}

// Trusted hops are ordered nearest to farthest. Ignore untrusted forwarding
// data entirely. A broken chain cannot satisfy an enabled allowlist.
export function clientAddress(peer: string | undefined, headers: Headers, trusted: readonly string[] = []) {
  if (!peer || !validIp(peer)) return
  if (!trusted.length || !allows([trusted[0]!], peer)) return peer
  const chain = headers.get("x-forwarded-for")?.split(",").map((s) => s.trim())
  if (!chain || chain.length !== trusted.length || !chain.every(validIp)) return
  for (let i = 1; i < trusted.length; i++) {
    if (!allows([trusted[i]!], chain[chain.length - i])) return
  }
  return chain[0]
}

const rows = Schema.decodeUnknownEffect(Schema.Array(Schema.Struct({
  scope: Schema.Literals(["bot", "credential"]), cidrs: Schema.fromJsonString(Networks),
})))
export const networkRules = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient, botId: string | null, credentialId: string | null,
) {
  const saved = yield* sql`SELECT scope, cidrs FROM networks WHERE
    (scope = 'bot' AND id = ${botId}) OR (scope = 'credential' AND id = ${credentialId})`.pipe(Effect.flatMap(rows))
  return {
    bot: saved.find((r) => r.scope === "bot")?.cidrs ?? null,
    credential: saved.find((r) => r.scope === "credential")?.cidrs ?? null,
  }
}, protect)

export const checkNetworks = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient, botId: string, credentialId: string | null, ip?: string,
) {
  const rules = yield* networkRules(sql, botId, credentialId)
  if (!allows(rules.bot, ip) || !allows(rules.credential, ip)) return yield* new GatewayError({ kind: "Forbidden" })
})

export const setNetworks = (db: Records, settings: Settings["Service"]) =>
  Effect.fn("Networks.save")(function* (
    actor: string, scope: NetworkScope, target: Target, cidrs: readonly string[] | null,
  ) {
    const { sql } = db
    yield* requireOwner(sql, settings, actor)
    if (!Schema.is(Schema.NullOr(Networks))(cidrs)) return yield* invalid()
    const { id, revision } = target
    const now = yield* Clock.currentTimeMillis
    const changed = scope === "bot"
      ? yield* sql`UPDATE bots SET revision = revision + 1, updatedAt = ${now}
        WHERE id = ${id} AND revision = ${revision} AND status <> 'retired' RETURNING id`
      : yield* sql`UPDATE credentials SET revision = revision + 1, updatedAt = ${now}
        WHERE id = ${id} AND revision = ${revision} AND status <> 'revoked' RETURNING id`
    if (!changed.length) return yield* new GatewayError({ kind: "Conflict" })
    if (cidrs === null) yield* sql`DELETE FROM networks WHERE scope = ${scope} AND id = ${id}`
    else yield* sql`INSERT OR REPLACE INTO networks(scope,id,cidrs) VALUES (${scope},${id},${JSON.stringify(cidrs)})`
    yield* db.audit(actor, "networks." + scope, id, { count: cidrs?.length ?? null, revision: revision + 1 })
  }, db.sql.withTransaction, protect)
