import { Effect, Schema } from "effect"
import { Registry } from "../services/contracts.ts"
import { MemberId, membership, type Assignment } from "../services/members.ts"
import { protect } from "../services/registry/schema.ts"
import { administration } from "./administration.ts"
import { back, button, confirm, pageSize, pagination, prompt, timestamp, type Button, type Render, type Step } from "./ui.ts"

const directory = Effect.gen(function* () {
  const { actor, db, settings } = yield* administration
  const service = membership(db, settings)
  return { actor, db, service, all: yield* service.list(actor) }
})
const describe = (m: Assignment) => `User ${m.id} · ${m.role} · ${m.status}` +
  (m.botIds ? "\nSelected bots · " + m.botIds.length : "\nAll bots")

export const members = Effect.fn("controller.members")(function* (cancel: Step, index = 0): Render {
  const { all } = yield* directory
  const list = all.filter((m) => m.status !== "removed")
  const self = members(cancel, index)
  const start = index * pageSize
  const rows = list.slice(start, start + pageSize).map((m) => [
    button(m.id + " · " + m.role + (m.status === "suspended" ? " · paused" : ""), detail(m.id, self)),
  ])
  const add = (id: string) => Schema.is(MemberId)(id) ? detail(id, self) : manual()
  const manual = (): Step => prompt("Send a positive numeric Telegram user ID. Verify it before granting access.", self, add)
  rows.push(...pagination(index, start + pageSize < list.length, (page) => members(cancel, page)))
  rows.push([button("Choose user", Effect.succeed({
    text: "Select one Telegram user to review. Access requires confirmation.",
    rows: [], picker: { kind: "user", cancel: self, add },
  })), button("Enter user ID", manual())], [back(cancel)])
  return {
    text: `Members · ${list.length}\n\nMembers administer this gateway. Removing someone leaves application credentials active. Deployment roles are read-only here.`,
    rows,
  }
})

const save = Effect.fn("controller.saveMember")(function* (row: Assignment, cancel: Step): Render {
  const { actor, db, settings } = yield* administration
  yield* membership(db, settings).change(actor, row)
  return {
    text: `Member updated.\n${describe(row)}\nPrior menus and pending exchanges expired. Consumer access is unchanged.`,
    rows: [[back(cancel)]],
  }
})

const history = Effect.fn("controller.memberActivity")(function* (id: string, cancel: Step, index = 0): Render {
  const { db: { sql } } = yield* administration
  const items = yield* sql<{ at: number; actor: string; action: string; target: string }>`
    SELECT at,actor,action,target FROM audit WHERE actor = ${id} OR (action LIKE 'member.%' AND target = ${id})
    ORDER BY at DESC,id DESC LIMIT ${pageSize + 1} OFFSET ${index * pageSize}`.pipe(protect)
  return {
    text: "Administrative activity · " + id + "\n\n" + (items.slice(0, pageSize).map((row) =>
      `${timestamp(row.at)} · ${row.actor}\n${row.action} · ${row.target}`).join("\n\n") || "No actions recorded."),
    rows: [...pagination(index, items.length > pageSize, (i) => history(id, cancel, i)), [back(cancel)]],
  }
})

const detail = Effect.fn("controller.member")(function* (
  id: string, cancel: Step, selected?: readonly string[], page = 0,
): Render {
  const { all } = yield* directory
  const current = all.find((m) => m.id === id)
  const existing = current?.status !== "removed" ? current : undefined
  const self = detail(id, cancel)
  const rows: Button[][] = []
  const text = [existing ? describe(existing) : "New member · Telegram ID " + id]
  const bots = (yield* (yield* Registry).snapshot()).bots.filter((b) => b.status === "active" || b.status === "disabled")
  const names = (ids: readonly string[]) => ids.map((botId) => "@" + (bots.find((b) => b.id === botId)?.username ?? "retired")).join(", ")
  const review = (label: string, row: Assignment) => button(label, confirm(
    `Confirm member change?\n${describe(row)}\n${row.botIds ? names(row.botIds) : ""}\nConsumer credentials stay active. Pending exchanges will expire.`,
    save(row, cancel), self,
  ))
  const revision = current?.revision ?? 0
  if (existing?.revision === 0) text.push("Deployment role. Change the environment and restart to update it.")
  else if (selected) {
    text.push("Operators can suspend selected bots and disable credentials bound only to those bots.",
      bots.length ? "Select at least one bot." : "Connect a bot first.")
    const start = page * pageSize
    for (const b of bots.slice(start, start + pageSize)) {
      const active = selected.includes(b.id)
      rows.push([button((active ? "✓ " : "") + "@" + b.username,
        detail(id, cancel, active ? selected.filter((item) => item !== b.id) : [...selected, b.id], page))])
    }
    rows.push(...pagination(page, start + pageSize < bots.length, (n) => detail(id, cancel, selected, n)))
    if (selected.length) rows.push([review("Review operator", { id, revision, role: "operator", status: "active", botIds: selected })])
    rows.push([back(self)])
    return { text: text.join("\n\n"), rows }
  } else {
    if (existing?.botIds) text.push(names(existing.botIds))
    text.push("Owners can grant full access. Operators can contain incidents. Viewers can inspect all bots.")
    rows.push([
      review("Owner", { id, revision, role: "owner", status: "active", botIds: null }),
      button("Operator", detail(id, cancel, existing?.botIds?.filter((x) => bots.some((b) => b.id === x)) ?? [])),
      review("Viewer", { id, revision, role: "viewer", status: "active", botIds: null }),
    ])
    if (existing) rows.push([
      existing.status === "active" ? review("Suspend", { ...existing, status: "suspended" })
        : review("Restore", { ...existing, status: "active" }),
      review("Remove", { ...existing, status: "removed" }),
    ])
  }
  if (existing) rows.push([button("Member activity", history(id, self))])
  rows.push([back(cancel)])
  return { text: text.join("\n\n"), rows }
})
