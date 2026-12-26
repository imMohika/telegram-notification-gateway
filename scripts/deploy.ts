import { mkdir, readFile, writeFile } from "node:fs/promises"
import { cli, DeployError, gateway, type Gateway, loadTarget, sha256, type Target } from "./sayan.ts"

const marker = "// gateway-migrations "

export async function build() {
  const migrations = new Bun.CryptoHasher("sha256")
  for (const path of [...new Bun.Glob("src/database/*migration*.ts").scanSync()].sort()) {
    migrations.update((await Bun.file(path).text()).replaceAll("\r\n", "\n"))
  }
  const result = await Bun.build({ entrypoints: ["./src/main.ts"], target: "bun" })
  if (!result.success || result.outputs.length !== 1) throw new DeployError("Expected a single Bun bundle.")
  const text = await result.outputs[0]!.text()
  return { text, migrations: migrations.digest("hex") }
}

async function backup(text: string) {
  const directory = ".cache/sayan-deploy"
  await mkdir(directory, { recursive: true, mode: 0o700 })
  const file = `${directory}/${sha256(text)}.js`
  if (!await Bun.file(file).exists()) await writeFile(file, text, { flag: "wx", mode: 0o600 })
  if (await readFile(file, "utf8") !== text) throw new DeployError("Could not verify the local backup.")
  console.log(`Saved the previous bundle in ${file}`)
}

async function restart(api: Gateway, previousStart: number, hash: string, timeout: number) {
  try {
    await api.restart()
  } catch {
    // A lost receipt does not establish that the restart failed. Check the new process.
  }
  const deadline = Date.now() + timeout
  do {
    try {
      const state = await api.status()
      if (state.running && state.started > previousStart && await api.healthy(state.started)) {
        if ((await api.read()).hash === hash) return
        break
      }
    } catch {
      // The container and its log stream may briefly disappear during a restart.
    }
    if (Date.now() >= deadline) break
    await Bun.sleep(3000)
  } while (Date.now() < deadline)
  throw new DeployError("Could not verify the restarted gateway and controller.")
}

type Options = {
  target: Target
  dryRun: boolean
  confirm: () => boolean
  save?: typeof backup
  timeout?: number
  report?: (message: string) => void
}

export async function deploy(api: Gateway, bundle: Awaited<ReturnType<typeof build>>, options: Options) {
  const report = options.report ?? console.log
  const { instanceId, baseline } = options.target
  const state = await api.status()
  if (!state.running || !Number.isFinite(state.started)) throw new DeployError("Instance is not running.")
  const current = await api.read()
  // A verified local baseline can identify a release built before migration markers.
  const migrations = baseline && current.hash === baseline.bundle ? baseline.migrations :
    current.text.match(/\n\/\/ gateway-migrations ([a-f0-9]{64})\n$/)?.[1]
  if (migrations !== bundle.migrations) {
    throw new DeployError("Unknown release or database migration change. Review compatibility and deploy manually.")
  }

  const next = bundle.text + "\n" + marker + bundle.migrations + "\n"
  if (Buffer.byteLength(next) > 2 * 1024 * 1024) throw new DeployError("Bundle exceeds the file verification limit.")
  if (current.text === next || current.text === bundle.text) {
    report("The deployed bundle matches this build. No changes needed.")
    return
  }
  const hash = sha256(next)
  report(`Instance #${instanceId} · ${current.hash.slice(0, 12)} → ${hash.slice(0, 12)}`)
  if (options.dryRun) {
    report("Dry run complete. No files uploaded or services restarted.")
    return
  }
  if (!options.confirm()) throw new DeployError("Deployment cancelled before any writes.")
  await (options.save ?? backup)(current.text)
  report("Taking a verified SQLite snapshot…")
  await api.snapshot()
  const timeout = options.timeout ?? 120_000
  let restartRequested = false
  try {
    report("Uploading and verifying the new bundle…")
    await api.install(next, current.version)
    restartRequested = true
    report("Restarting and checking gateway readiness and controller polling…")
    await restart(api, state.started, hash, timeout)
    report("Deployment verified. Gateway ready and controller polling started.")
  } catch {
    report("Deployment failed. Checking the remote bundle before rollback.")
    try {
      const live = await api.read()
      if (live.hash === current.hash && !restartRequested) throw new DeployError("Original bundle remains in place.")
      if (live.hash !== hash) throw new DeployError("Remote bundle changed. Refusing to overwrite it.")
      const before = restartRequested ? await api.status() : state
      await api.install(current.text, live.version)
      if (restartRequested) {
        await restart(api, Math.max(state.started, before.started || 0), current.hash, timeout)
      }
    } catch (error) {
      if (!restartRequested && error instanceof DeployError) throw error
      throw new DeployError(`Rollback unverified. Inspect instance #${instanceId} and the saved bundle before retrying.`)
    }
    throw new DeployError("Deployment failed. Restored the previous bundle.")
  }
}

async function main() {
  const args = Bun.argv.slice(2)
  if (args.length > 1 || (args.length === 1 && args[0] !== "--dry-run")) {
    throw new DeployError("Usage: bun run deploy [--dry-run]")
  }
  if (Bun.version !== "1.4.3") throw new DeployError("Use Bun 1.4.3 to match the deployed runtime.")
  const target = await loadTarget()
  console.log("Running offline checks…")
  const check = Bun.spawn([process.execPath, "run", "check"], { stdout: "ignore", stderr: "ignore" })
  if (await check.exited !== 0) throw new DeployError("Checks failed. Run bun run check for details.")
  console.log("Checks passed. Building and inspecting the Sayan release…")
  await deploy(gateway(cli(target)), await build(), {
    target,
    dryRun: args.includes("--dry-run"),
    confirm: () => process.stdin.isTTY && prompt(
      `Replace the pre-deploy SQLite snapshot and bundle on Sayan #${target.instanceId}? This briefly interrupts service and may restart again for rollback. Type ${target.instanceId} to deploy.`,
    ) === String(target.instanceId),
  })
}

if (import.meta.main) {
  try {
    await main()
  } catch (error) {
    console.error(error instanceof DeployError ? error.message : "Deployment interrupted. Check the release before retrying.")
    process.exitCode = 1
  }
}
