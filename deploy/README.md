# Single-host deployment

Use one host with a local Docker volume and outbound access to Telegram. Run the commands below in a POSIX shell from the repository root. Keep a single application replica. It owns controller polling, temporary upload cleanup and delivery workers.

## First start

1. Point a dedicated DNS name at the host. Allow TCP 80 and 443 for certificate issuance and HTTPS. UDP 443 enables HTTP/3. Keep port 3000 private.
2. Create a separate controller bot. Stop other pollers on that bot and remove any old webhook. Assign numeric IDs using the [role guide](./controller.md#assign-roles). Enable management through @BotFather only if the controller will create new bots.
3. Set `umask 077`. Copy [.env.example](../.env.example) to a new `.env` and fill the blank values privately. Generate **two independent** 32-byte keys with `openssl rand -base64 32` run twice. Keep recoverable copies outside the application volume.
4. Set `PUBLIC_ORIGIN` to the exact HTTPS origin, such as `https://telegram.example.com`. Omit the trailing slash, paths and credentials. Compose sets the internal listener and database path.
5. Run the commands below. Only Caddy publishes ports. Its container receives the public origin alone.

```sh
docker compose config --quiet
docker compose up -d --build
docker compose ps
docker compose exec -T gateway bun -e 'console.log((await fetch("http://127.0.0.1:3000/health/ready")).status)'
```

Expect a healthy gateway and HTTP 200 internally. Both `/health/live` and `/health/ready` return 404 through Caddy. Open the controller in a private chat and send `/start`. Use the [registration and issuance flow](../SPEC.md#secret-enrollment-and-issuance). Confirm one permitted send and one denial against a private test destination before granting access.

Deploy the updated Caddyfile with the gateway. The [controller Mini App](./controller.md#private-mini-app) uses HTTPS GET and POST on `/miniapp/<purpose>/<uuid>`. Allow only the purposes in the [Caddyfile](../Caddyfile). Preserve the browser's Origin header and the response security headers. Disable caching, request logging, script injection and retries for these paths. The forms ship with the gateway and require no separate frontend service.

## Operation and recovery

Use `docker compose stop caddy` to stop public traffic first. Use `docker compose stop gateway` to stop polling and drain active requests. The process waits up to 30 seconds. Compose allows it 40 seconds to exit. Effect reports an interruption as exit code 130. Check for the `Gateway stopped` log entry after an intentional stop. Treat interrupted sends as uncertain. Run `docker compose up -d` to start both services again. Never run `docker compose down -v` against data you intend to keep.

- Use `docker compose logs gateway` and the request ID for diagnostics. Paths contain credentials. Caddy discards its runtime log, including reverse proxy errors. Do not enable access logs, debug dumps or request capture in another proxy. Keep Docker access restricted. Full Compose configuration and container inspection can reveal secret environment values.
- Preserve all named volumes across updates. After a verified backup, run `docker compose up -d --build` to deploy. Recheck readiness. Rolling limits persist across restarts. See [rotation, lockdown and recovery](./reliability.md) for private metrics and encrypted backups. Caddy persists its TLS state in its own volumes.
- Revoke an exposed key through the controller immediately. If a real bot token leaks, replace it at Telegram. Register the replacement in the controller. Review relay bindings. Rotating a gateway key alone leaves a real bot token usable elsewhere.
- Preserve the original encryption and HMAC keys during restore. Changing the encryption key makes existing managed credentials unreadable. HMAC replacement invalidates fingerprint lookups. Plan re-enrollment and reissue before retiring either deployment key.
- If a restore rolls back revocations, keep the proxy stopped until you reconcile subsequent security changes. Run a restore rehearsal in isolation with no second poller.

## Optional button callbacks

The default deployment accepts no clicks. Before enabling [Telegram intake](./intake.md), confirm the notification bot can dedicate its update stream to the gateway. The [button guide](./buttons.md) covers the controller settings. Keep outbound DNS and public TCP 443 available for [consumer webhooks](./push.md). Restrict access to internal networks at the host firewall. A backend using polling needs no public listener.

## Consistent SQLite backup

For automated encrypted backups and offline reconciliation, follow the [encrypted snapshot guide](./reliability.md#encrypted-snapshots). The manual procedure below creates an unencrypted SQLite file.

The live database uses a WAL. Use SQLite's snapshot operation to include committed changes. Keep free space for a second database in the volume. Direct the output to a protected directory outside the repository and retain it only after a successful exit.

```sh
umask 077
backup="$HOME/gateway-$(date -u +%Y%m%dT%H%M%SZ).sqlite"
docker compose exec -T gateway bun -e '
import { Database } from "bun:sqlite"
import { createReadStream, rmSync } from "node:fs"
import { pipeline } from "node:stream/promises"
const db = new Database("/data/gateway.sqlite", { readwrite: true, create: false })
const snapshot = "/data/backup-" + crypto.randomUUID() + ".sqlite"
try {
  db.query("VACUUM INTO ?").run(snapshot)
  await pipeline(createReadStream(snapshot), process.stdout)
} finally {
  db.close()
  rmSync(snapshot, { force: true })
}
' > "$backup"
```

Test the snapshot in a fresh Compose project. The restore command refuses to overwrite an existing database. The temporary container runs the integrity check only. It never starts the controller or the proxy.

```sh
docker compose -p gateway-restore build gateway
docker compose -p gateway-restore run --rm -T --no-deps gateway bun -e '
import { Database } from "bun:sqlite"
import { createWriteStream } from "node:fs"
import { pipeline } from "node:stream/promises"
const path = "/data/gateway.sqlite"
await pipeline(process.stdin, createWriteStream(path, { flags: "wx", mode: 0o600 }))
const db = new Database(path, { readonly: true })
if (db.query("PRAGMA integrity_check").get().integrity_check !== "ok") throw Error("Invalid backup")
if (!db.query("SELECT 1 FROM sqlite_master WHERE type = ?").get("table")) throw Error("Empty backup")
db.close()
' < "$backup"
```

**Before starting a restored gateway**, [reconcile the restored delivery queue](./delivery.md#reconcile-a-restored-queue) offline. Both the Telegram queue and consumer webhook workers start with the process and can deliver pending jobs before Caddy starts. The reconciliation procedure removes restored callback destinations and puts active webhooks into recovery. Reconnect them only after verifying ownership. A snapshot can also roll back notification subscriptions. Check the current role configuration and subscription state before restoring access.

For an actual recovery, stop the old deployment first. Keep its volumes intact. Use a fresh project name and the matching secrets for the restored deployment. Start the gateway alone, reconcile access through the controller, and check readiness before starting Caddy. Keep the same Compose project name for subsequent operations.
