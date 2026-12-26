const root = "/api/service-instances/{serviceInstanceId}"
const main = "/app/release/main.js"

export class DeployError extends Error {}

export type Target = {
  instanceId: number
  executable?: string
  baseline?: { bundle: string, migrations: string }
}

export async function loadTarget(file: Blob = Bun.file(".sayan.local.json")): Promise<Target> {
  const target: Target | null = await file.json().catch(() => null)
  if (!target || !Number.isSafeInteger(target.instanceId) || target.instanceId < 1) {
    throw new DeployError("Set a positive numeric instanceId in .sayan.local.json.")
  }
  return target
}

// Only report our own diagnostics. CLI responses can contain credentials and request paths.
export function cli(target: Target) {
  const executable = target.executable ?? Bun.which("sayan")
  if (!executable) throw new DeployError("Install the Sayan CLI and make sure sayan is on PATH.")

  return async <T>(path: string, body?: object, query: string[] = []): Promise<T> => {
    const method = body ? "post" : "get"
    const args = [executable, method, root + path, "--service-instance-id", String(target.instanceId), "--json"]
    for (const item of query) args.push("--query", item)
    if (body) args.push("--body", "-", "--no-confirm")
    try {
      const process = Bun.spawn(args, {
        stdin: body ? Buffer.from(JSON.stringify(body)) : "ignore",
        stdout: "pipe", stderr: "ignore", timeout: 60_000,
      })
      const [reply, exit] = await Promise.all([
        new Response(process.stdout).json() as Promise<{ success: boolean, data: T }>, process.exited,
      ])
      if (exit === 0 && reply.success === true) return reply.data
    } catch {
      // A timeout can mean the write succeeded. Never repeat it blindly.
    }
    throw new DeployError(`Sayan ${method.toUpperCase()} ${path} failed. Check login and instance access.`)
  }
}

export function sha256(text: string) {
  return new Bun.CryptoHasher("sha256").update(text).digest("hex")
}

type Overview = {
  product: { id: string }
  details: { record: { parameters: { startCommand: string } }, status: { phase: string, startedAt: string } }
}
type FileContent = { text: string, contentVersion: string, truncated: boolean, binary: boolean }

export function gateway(request: ReturnType<typeof cli>) {
  async function read() {
    const file = await request<FileContent>("/docker/files/content", undefined, [`path=${main}`])
    if (file.truncated || file.binary || !file.text || !file.contentVersion) {
      throw new DeployError("Cannot safely back up the entire running bundle.")
    }
    return { text: file.text, version: file.contentVersion, hash: sha256(file.text) }
  }

  async function exec(command: string) {
    const result = await request<{ exitCode: number }>("/docker/exec", { command, main: true })
    if (result.exitCode !== 0) throw new DeployError("The in-container deployment check failed.")
  }

  return {
    read,
    async status() {
      const { product, details } = await request<Overview>("/docker")
      if (product.id !== "telegram-bot-nodejs" ||
          details.record.parameters.startCommand !== "/bin/sh\n/app/launch.sh") {
        throw new DeployError("Unexpected product or startup command. Check the deployment target.")
      }
      return { running: details.status.phase === "RUNNING", started: Date.parse(details.status.startedAt) }
    },
    async snapshot() {
      // Keep one verified pre-deploy snapshot outside the live SQLite directory.
      const code = `import {Database} from "bun:sqlite";
        import {renameSync,rmSync} from "node:fs";
        const path="/app/pre-deploy.sqlite", tmp=path+"."+crypto.randomUUID();
        try {
          const db=new Database("/app/data/gateway.sqlite",{readonly:true});
          db.query("VACUUM INTO ?").run(tmp);
          db.close();
          const copy=new Database(tmp,{readonly:true});
          const ok=copy.query("PRAGMA integrity_check").get().integrity_check==="ok";
          copy.close();
          if(!ok)throw Error();
          renameSync(tmp,path)
        } finally {rmSync(tmp,{force:true})}`
      await exec(`umask 077; /app/release/bun --no-env-file -e '${code}' >/dev/null 2>&1`)
    },
    async install(text: string, expectedVersion: string) {
      await request("/docker/files/upload", {
        path: main, expectedVersion, contentBase64: Buffer.from(text).toString("base64"),
      })
      if ((await read()).hash !== sha256(text)) throw new DeployError("Bundle verification failed.")
    },
    restart: () => request("/actions", { action: "RESTART" }),
    async healthy(started: number) {
      const logs = await request<{ lines: string }>("/docker/logs", undefined, ["tail=200"])
      const polling = logs.lines.split("\n").some(line => {
        try {
          const entry = JSON.parse(line)
          return entry.message === "Controller polling started" && Date.parse(entry.timestamp) >= started
        } catch { return false }
      })
      if (!polling) return false
      await exec(`/app/release/bun --no-env-file -e 'const r=await fetch("http://127.0.0.1:3100/health/ready",{signal:AbortSignal.timeout(4000)});process.exit(r.status===200?0:1)' >/dev/null 2>&1`)
      return true
    },
  }
}

export type Gateway = ReturnType<typeof gateway>
