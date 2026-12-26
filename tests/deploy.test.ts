import { expect, test } from "bun:test"
import { deploy } from "../scripts/deploy.ts"
import { gateway, loadTarget, sha256 } from "../scripts/sayan.ts"

const migrations = "a".repeat(64)
const marker = "\n// gateway-migrations " + migrations + "\n"
const current = "old build" + marker
const bundle = { text: "new build", migrations }
const next = bundle.text + marker

function fixture(initial = current) {
  let text = initial
  let start = Date.UTC(2026, 11, 1)
  const calls: string[] = []
  const failures = new Set<string>()
  const api = gateway(async <T>(path: string, body?: object, query?: string[]) => {
    switch (path) {
      case "/docker":
        return {
          product: { id: "telegram-bot-nodejs" },
          details: {
            record: { parameters: { startCommand: "/bin/sh\n/app/launch.sh" } },
            status: { phase: "RUNNING", startedAt: new Date(start).toISOString() },
          },
        } as T
      case "/docker/files/content":
        expect(query).toEqual(["path=/app/release/main.js"])
        return { text, contentVersion: sha256(text), binary: false, truncated: false } as T
      case "/docker/files/upload": {
        const upload = body as { expectedVersion: string, path: string, contentBase64: string }
        expect(upload.expectedVersion).toBe(sha256(text))
        expect(upload.path).toBe("/app/release/main.js")
        text = Buffer.from(upload.contentBase64, "base64").toString()
        calls.push(text === next ? "install" : "restore")
        if (text === next && failures.has("upload")) throw new Error("lost upload receipt")
        return {} as T
      }
      case "/actions":
        expect(body).toEqual({ action: "RESTART" })
        calls.push("restart")
        if (text !== next || !failures.has("stale")) start += 10000
        if (failures.has("receipt")) throw new Error("lost restart receipt")
        return {} as T
      case "/docker/logs": {
        const time = text === next && failures.has("poll") ? start - 10000 : start
        return { lines: JSON.stringify({ timestamp: new Date(time), message: "Controller polling started" }) } as T
      }
      case "/docker/exec": {
        const snapshot = (body as { command: string }).command.includes("VACUUM INTO")
        calls.push(snapshot ? "snapshot" : "ready")
        if (!snapshot && failures.has("concurrent")) text = "unrelated build"
        const failed = snapshot ? failures.has("snapshot") :
          failures.has("concurrent") || (text === next && failures.has("ready"))
        return { exitCode: failed ? 1 : 0 } as T
      }
      default: throw new Error("Unexpected operation")
    }
  })
  const options = {
    target: { instanceId: 12345 },
    dryRun: false, timeout: 0, confirm: () => true, report: () => {},
    save: async (before: string) => { expect(before).toBe(current); calls.push("backup") },
  }
  return { api, options, calls, failures, remote: () => text }
}

test("deploy requires an explicit local instance ID and has no default target", async () => {
  for (const input of ["", "{}", '{"instanceId":0}', '{"instanceId":"12345"}']) {
    await expect(loadTarget(new Blob([input]))).rejects.toThrow("instanceId")
  }
  const target = await loadTarget(new Blob(['{"instanceId":12345}']))
  expect(target.instanceId).toBe(12345)
})

test("unmarked releases require an exact match with the local baseline", async () => {
  const { api, options, calls } = fixture("old build")
  await expect(deploy(api, bundle, options)).rejects.toThrow("Unknown release")
  const target = { instanceId: 12345, baseline: { bundle: sha256("old build"), migrations } }
  await deploy(api, bundle, { ...options, target, dryRun: true })
  expect(calls).toEqual([])
})

test("dry run, same build, declined restart and incompatible migrations leave the instance alone", async () => {
  const { api, options, calls } = fixture()
  await deploy(api, bundle, { ...options, dryRun: true })
  await deploy(api, { ...bundle, text: "old build" }, options)
  await expect(deploy(api, bundle, { ...options, confirm: () => false })).rejects.toThrow("cancelled")
  await expect(deploy(api, { ...bundle, migrations: "b".repeat(64) }, options)).rejects.toThrow("migration")
  expect(calls).toEqual([])
})

test("verified backup precedes replacement and a lost restart receipt does not repeat the restart", async () => {
  const { api, options, calls, failures, remote } = fixture()
  failures.add("receipt")
  await deploy(api, bundle, options)
  expect(remote()).toBe(next)
  expect(calls).toEqual(["backup", "snapshot", "install", "restart", "ready"])
})

test("snapshot failure blocks the upload", async () => {
  const { api, options, calls, failures } = fixture()
  failures.add("snapshot")
  await expect(deploy(api, bundle, options)).rejects.toThrow("in-container")
  expect(calls).toEqual(["backup", "snapshot"])
})

test("ambiguous upload is reconciled without restarting the running process", async () => {
  const { api, options, calls, failures, remote } = fixture()
  failures.add("upload")
  await expect(deploy(api, bundle, options)).rejects.toThrow("Restored")
  expect(calls).toEqual(["backup", "snapshot", "install", "restore"])
  expect(remote()).toBe(current)
})

for (const reason of ["poll", "ready", "stale"]) {
  test(`failed ${reason} check restores and verifies the previous release`, async () => {
    const { api, options, calls, failures, remote } = fixture()
    failures.add(reason)
    await expect(deploy(api, bundle, options)).rejects.toThrow("Restored")
    expect(calls.slice(-3)).toEqual(["restore", "restart", "ready"])
    expect(remote()).toBe(current)
  })
}

test("rollback never overwrites a different deployment", async () => {
  const { api, options, calls, failures, remote } = fixture()
  failures.add("concurrent")
  await expect(deploy(api, bundle, options)).rejects.toThrow("Rollback unverified")
  expect(calls).not.toContain("restore")
  expect(remote()).toBe("unrelated build")
})
