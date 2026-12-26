# Idempotency and queued delivery

Normal Telegram clients keep synchronous behavior. By default each request makes at most one upstream attempt. A transport failure may leave delivery uncertain. The gateway never retries an uncertain send.

## Prevent duplicate sends

Set `Idempotency-Key` to a new random identifier for each logical send or edit. A UUID works. Keep the key, caller credentials, method and payload identical across retries. Omit this header for `getMe`.

```http
POST /bot<virtual-token>/sendMessage HTTP/1.1
Host: telegram.example.com
Content-Type: application/json
Idempotency-Key: 320a33d2-2e6e-440d-9f8c-e7a712dba8f0

{"chat_id":"-1001234567890","text":"Backup completed."}
```

All relay transports and virtual tokens support synchronous idempotency. A key accepts 1 to 128 ASCII letters, digits or characters from `._~:-`. Do not put credentials in keys. The gateway binds the key to the exact caller credentials and bot. For multipart requests it compares validated fields, filenames, media types and file contents. New multipart boundaries and randomly generated `attach://` identifiers make no difference.

- Replaying an authorized request returns its original Telegram status and body with a fresh request ID. A replay consumes no additional send quota.
- HTTP 409 means the payload, method or delivery mode changed, the first request is still running, or delivery is unknown. Wait for an in-flight request to settle. If the conflict persists, inspect Activity and the destination before sending anything else.
- A local denial before dispatch releases the reservation. A Telegram 429 with a valid flood response expires after the retry delay. Respect that delay before retrying.
- Keep retries within **24 hours**. After that window, or after credential rotation, the gateway can treat the same key as a new send.

## Queue a managed text notification

Use a virtual token, a JSON `POST` to `sendMessage`, an idempotency key and `Prefer: respond-async`. Templates work too. Other asynchronous methods and relay requests fail with HTTP 400. The gateway stores the validated job and returns HTTP 202 before Telegram receives it.

```http
POST /bot<virtual-token>/sendMessage HTTP/1.1
Host: telegram.example.com
Content-Type: application/json
Idempotency-Key: 64e20bd7-2578-4437-be67-0cadba9ccb97
Prefer: respond-async

{"chat_id":"-1001234567890","text":"Backup completed."}
```

```json
{"ok":true,"result":{"delivery_id":"d143ecb5-42cb-450e-aa63-3a65d1eef8b1","state":"queued","attempts":0,"status":null}}
```

To check progress, repeat the same authenticated request and **replace** the preference with `Prefer: status-only`. This lookup never creates a job. HTTP 404 means the receipt is absent or expired. Repeating the original enqueue command can create a new job if the first receipt has expired. Both operations recheck current permissions.

| HTTP | Receipt state | Meaning |
| --- | --- | --- |
| 202 | `queued` or `sending` | Pending, possibly waiting for a rate limit. |
| 200 | `delivered` | Telegram accepted the message. |
| 200 | `rejected` | Telegram refused it. |
| 200 | `failed` | A local policy, credential, deadline, capacity or storage check failed. |
| 200 | `unknown` | The gateway cannot establish delivery. Check the destination manually. |
| 200 | `cancelled` | Withdrawn before dispatch. Ciphertext removed. |

`ok` reports successful receipt lookup. Inspect `result.state` for delivery. The first request ID is the delivery ID. Each worker attempt has a distinct request ID and activity record. The worker logs both IDs. A receipt's status records the last attempt, when available. An expired pending job records 408. An interrupted attempt can record 499.

[Keyboards](./buttons.md) stay bound to the original callback destination. A destination change before dispatch blocks the queued send. Check `X-Gateway-Callbacks: inactive` on both synchronous responses and completed receipts. This warning means Telegram accepted the send but the gateway could not activate its buttons. Do not repeat the send.

## Worker and storage

One scoped worker claims due jobs in SQLite. Each attempt checks the original credential fingerprint, current bot permissions, template definition, destination and rate limits. Retirement of the original credential version, expiry, revocation or a newly blocked destination prevent further dispatch. The worker retries only explicit local or Telegram 429 refusals. It honors the longer delay from Telegram's response body and HTTP header. Without an explicit delay, Telegram retries use exponential backoff. A job allows at most five attempts within one hour. Transport failures, interruptions and process crashes during dispatch never trigger a retry.

SQLite retains receipts for 24 hours. The gateway uses keyed fingerprints for lookup and encrypts queued content and cached replies with separate authenticated contexts. It discards queued content on completion. A restart preserves pending work and marks previously in-flight attempts unknown. Protect backups and use a single process per database. Restoring an older snapshot can restore pending jobs or lose recent idempotency records. **Keep the restored process offline until you have reconciled pending work** to avoid duplicate notifications.

The ledger admits up to 20,000 records with a 128 MiB encrypted-content budget. Each active synchronous send reserves 8 MiB until its response is stored. At most 1,000 asynchronous jobs may wait or run, with a maximum of 100 per credential. Exhausting capacity returns HTTP 429 without evicting a live record. Let pending work drain or receipts expire before retrying.

## Reconcile a restored queue

Run this after importing a snapshot into a **fresh** project following the [restore guide](./README.md#consistent-sqlite-backup). Keep the original snapshot intact. Check that the project name matches the restored copy. Leave both the gateway and Caddy stopped.

This conservative recovery procedure treats every previously queued or in-flight dispatch as uncertain. A job that appears pending in a snapshot might already have been delivered after the backup. The procedure keeps the receipt and original expiry, clears the pending payload and prevents automatic dispatch. It preserves completed replies and other unexpired reservations. For callback-enabled snapshots, the procedure also invalidates outstanding setup codes, removes callback destinations and their pending events, and marks connected Telegram webhooks for owner review. This prevents delivery to an obsolete endpoint. The original snapshot remains available for investigation. The one-off container runs only SQLite maintenance.

```sh
(
  set -eu
  project=gateway-restore
  running=$(docker compose -p "$project" ps -q gateway)
  if [ -n "$running" ]; then
    echo "Stop the restored gateway before reconciling jobs." >&2
    exit 1
  fi
  docker compose -p "$project" run --rm -T --no-deps gateway bun - <<'BUN'
import { Database } from "bun:sqlite"
const db = new Database("/data/gateway.sqlite", { readwrite: true, create: false })
try {
  db.run("PRAGMA foreign_keys = ON")
  const update = db.transaction(() => {
    if (db.query("PRAGMA integrity_check").get().integrity_check !== "ok") throw Error("Invalid snapshot")
    const { version } = db.query("SELECT MAX(migration_id) AS version FROM effect_sql_migrations").get()
    const table = db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'deliveries'").get()
    if (![2, 3, 4, 5, 6, 7, 8, 9, 10].includes(version) || Boolean(table) !== (version >= 3)) {
      throw Error("Unexpected delivery schema")
    }
    db.run("DELETE FROM exchanges")
    db.run("DELETE FROM candidates")
    db.run("UPDATE bots SET status = 'disabled', revision = revision + 1 WHERE status = 'active'")
    db.run("UPDATE credentials SET status = 'disabled', revision = revision + 1 WHERE status = 'active'")
    if (version === 2) return 0
    if (version >= 4) db.run("DELETE FROM subscriptions")
    if (version >= 5) db.run("DELETE FROM telegram_intake_codes")
    if (version >= 6) {
      db.run("DELETE FROM callback_codes")
      db.run("DELETE FROM callback_channels")
      db.run("UPDATE telegram_intake SET state = 'pending', revision = revision + 1 WHERE state = 'active'")
    }
    if (version >= 7) {
      db.run("DELETE FROM diagnostic_codes")
      db.run("DELETE FROM diagnostic_results")
      db.run("UPDATE members SET status = 'suspended', revision = revision + 1 WHERE status = 'active'")
    }
    if (version >= 9) {
      db.run("UPDATE credentials SET previousFingerprint = NULL, previousUntil = NULL, previousUsed = NULL")
      db.run(`INSERT INTO lockdowns(scope,target,revision,active) VALUES ('gateway','',1,1)
        ON CONFLICT(scope,target) DO UPDATE SET active = 1, revision = revision + 1`)
    }
    db.run("INSERT INTO audit(at, actor, action, target) VALUES (unixepoch() * 1000, 'system', 'restore', 'gateway')")
    return db.query(`UPDATE deliveries SET state = 'unknown', status = NULL, ciphertext = NULL, reserved = 0
      WHERE state IN ('queued', 'sending')`).run().changes
  })
  console.log("Deliveries marked unknown", update.immediate())
} finally {
  db.close()
}
BUN
)
```

Do not start the restored deployment if the command fails. A zero count is normal for an empty queue or a snapshot from before the queue existed. Review all uncertain sends manually before issuing new keys. Reconcile [Telegram intake](./intake.md#remove-rotate-or-recover-a-webhook) and configure new callback destinations before sending buttons. A restore never extends the original deduplication window. The snapshot has no record of requests first seen after the backup. Disable client retries and reconcile those requests against their destinations before reopening access.

The script discards pending candidates, outstanding exchanges and subscriptions. It suspends active SQLite members and disables all active bots and credentials for individual review. Verify current environment roles, including the recovery owner, before starting the private controller. Version 9 and 10 snapshots also retire overlapping old secrets and enter gateway lockdown. Reconcile post-snapshot revocations, permissions, credentials, networks, members and subscriptions with independent records before lifting lockdown and reopening the proxy.

## Schedule and cancel

Add `X-Deliver-At` with an absolute integer Unix timestamp in seconds (UTC) to an asynchronous managed request. Choose a future instant up to 30 days ahead. The worker starts no earlier than this instant. Its one-hour retry window and 24-hour receipt retention begin then. Pending jobs consume queue capacity immediately. The gateway encrypts the original client address with the job and checks current bot and credential network restrictions at dispatch alongside the ordinary permission checks.

Repeat the **same** credentials, body, idempotency key and scheduling header with `Prefer: status-only` to inspect the receipt. A queued receipt includes `next_at` in UTC Unix seconds, updated after a flood refusal. A new send with an old timestamp fails. An existing receipt remains accessible after the scheduled instant. Altering the schedule with the same key returns 409.

Use `Prefer: cancel` instead to withdraw a queued job, including an immediate job pending a retry. The gateway clears its ciphertext and returns HTTP 200 with receipt state `cancelled` and status 410. Repeating the cancellation or original submission returns that receipt. The worker and cancellation compete for the same queued row. Once the worker claims it, cancellation fails with 409. Inspect the receipt and reconcile any unknown outcome before sending again. A missing or expired job returns 404 for inspection and cancellation. Neither operation creates a job.
