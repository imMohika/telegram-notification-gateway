import type { AdminCommand, Settings } from "./contracts.ts"

export type Role = "owner" | "operator" | "viewer"

export function roleFor(settings: Settings["Service"], actor: string): Role | undefined {
  if (settings.admins.has(actor)) return "owner"
  if (settings.operators?.has(actor)) return "operator"
  if (settings.viewers?.has(actor)) return "viewer"
  return undefined
}

// Operators can contain an incident. Only an owner can expand access or
// perform irreversible actions, including issuing an exchange code.
export function permits(role: Role | undefined, op: AdminCommand["op"]): boolean {
  return role === "owner" || (role === "operator" && (op === "disable" || op === "suspend"))
}
