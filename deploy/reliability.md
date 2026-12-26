# Rotation, lockdown and recovery

## Plan a credential replacement

In a private controller chat, open **App access → an app → App settings → Replace access key**. Confirm to retire the old version on claim, or choose **Set overlap** and enter 1–10,080 whole minutes (up to seven days). Review the credential and interval, then confirm. Exchange the code privately over HTTPS within five minutes. Abandoning a claim leaves existing versions unchanged.

The interval starts when the recipient redeems the code. A second redemption against a newer rotation replaces the previous overlap. At most the current and immediately preceding versions work. The initial deadline is capped by credential expiry. Both versions use the current bindings, network rules, methods, destinations, quota and expiry. Disabling the credential blocks both. **Remove access** permanently blocks both. Use revocation immediately for an incident.

- The app settings and key replacement screens show when each version last passed authentication and method authorization. A timestamp does not prove that a send succeeded. Rotation and the replacement's first use generate incidents. Enable credential alerts under **Settings → Notifications** to receive them.
- Edits and callback ownership follow the credential. Either version can consume the same polling inbox during overlap. Keep only one poller running. The signed destination and its signing key are unchanged.
- [Idempotency and queue receipts](./delivery.md) follow the exact secret. Retrying under the replacement may duplicate a send. A queued job submitted with the prior version can run only while that version is still authorized. Choose an overlap long enough for scheduled work or cancel and reconcile pending jobs before switching.
- Telegram bot tokens have a separate replacement procedure. Rotating a relay key cannot prevent someone holding the real bot token from reaching Telegram independently.

## Emergency lockdown

An owner can open **Emergency stop** in **Settings** for the whole gateway, **Bot settings → Access controls** for all callers of a bot or **App settings** for every binding of an app. Token-only relays use bot and gateway controls. Review the reference, choose **Start lockdown** and confirm. The controller checks owner status and the displayed lock revision inside the audit transaction.

Matching consumer requests, open polls on their next check, new button intake and callback delivery fail authorization. Already dispatched traffic may finish. Pending sends, including scheduled sends, are permanently failed with status 403 and their encrypted bodies removed. A confirmed flood refusal from an in-flight job cannot schedule a retry after recovery. Polling events already accepted remain subject to normal expiry. Withheld webhook attempts may enter the dead queue. Inspect events before manually retrying.

Owner management, one-time administrative exchanges, runtime health, backups and notices stay available. Review affected bots, credentials, network policies and Activity. Cancel compromised access and reconcile uncertain deliveries. Return to the same **Emergency stop** screen, choose **End lockdown** and confirm. Other locks remain active. Ending a lock does not re-enable disabled bots or credentials. Start and end are independently audited and persist across restarts.

## Rolling limits and private metrics

SQLite keeps the previous 60 seconds of reservations across restarts. Bot, credential, destination and exchange windows count units atomically. Each album item costs one unit. Destination counters use keyed fingerprints. Expired entries no longer count at the exact boundary and maintenance prunes old rows. If storage is unavailable, the gateway refuses the reservation. Upload concurrency is process-local.

Set a separate **METRICS_TOKEN** to enable the private `GET /metrics` endpoint. Use at least 32 random bearer-token characters, for example a separately provisioned 32-byte base64 secret. Configure the scraper to use a protected bearer credential file. Keep the listener private. Caddy excludes this route. Disabled scraping returns 404, and a missing or incorrect bearer value returns 401.

Prometheus text format 0.0.4 provides `tng_requests_total` by fixed outcome and `tng_request_duration_seconds` as a histogram. The measurements cover client requests, including upload and polling time. They exclude control endpoints and internal worker attempts. The counters restart with the process. No caller identifiers appear in labels.

## Encrypted snapshots

Automatic backups are opt-in. Assign each gateway a dedicated directory and an independent 32-byte base64 key. Keep recoverable copies of the backup key, HMAC key and bot encryption key outside the database and archive volumes. Provision the key through a secret manager or protected environment. Keep shell tracing off.

| Variable | Meaning |
| --- | --- |
| `BACKUP_DIRECTORY` | Writable private destination. In Compose, use a protected mount such as `/backups` or `/data/archives` on the persistent data volume. |
| `BACKUP_KEY_BASE64` | Independent key for authenticated AES-256-GCM encryption. Set together with the directory. |
| `BACKUP_INTERVAL_HOURS` | 1–168 hours. Default 24. |
| `BACKUP_RETENTION` | 1–365 completed archives. Default 7. |

Check available space for one temporary SQLite snapshot next to the database and one new archive in addition to retained backups. Copy archives off-host. A second file on the same host cannot protect against loss of the host.

On startup and every hour, the gateway checks the latest completed archive. When due, a separate SQLite connection runs `VACUUM INTO` in a private staging directory and checks database integrity. The gateway encrypts the snapshot with a fresh nonce and authenticates the version header. It syncs the archive before publishing it under an exclusive name. The destination must support hard links and directory sync. Retention runs after publication. An interrupted cycle leaves the prior archives intact. The next check removes abandoned staging files. Backup errors generate an incident with a log reference and failure stage. Enable backup alerts in the controller.

### Rehearse an isolated restore

Use a fresh private directory and the matching backup key supplied as `BACKUP_KEY_BASE64`. Keep the old deployment intact. Stop all workers and pollers that could access the restored copy. Run this from the repository root with `ARCHIVE` set to the encrypted file and `RESTORE_DIR` to an empty directory.

```sh
umask 077
bun src/backup/restore.ts "$ARCHIVE" "$RESTORE_DIR/gateway.sqlite"
```

The command checks authentication, SQLite integrity, foreign keys and schema version 9 or 10. It rejects an existing output or leftover SQLite journal. It runs offline and publishes only a reconciled file. An invalid key or altered archive leaves no output. Use the [manual restore procedure](./delivery.md#reconcile-a-restored-queue) for older, unencrypted snapshots.

A restored gateway begins under a global lockdown. The restore disables active bots and credentials, retires previous secrets, suspends database-managed members and clears subscriptions, pending registrations, unclaimed codes and diagnostic results. Pending sends become unknown. Callback destinations and events are removed, and active Telegram intake requires recovery. Existing network restrictions and other policy settings remain in place. The audit records a system restore.

Before restarting, verify the deployment-configured owners and matching application keys. Stop the original instance before starting another poller. Start the recovered gateway privately with Caddy stopped. Review changes made since the snapshot, including revocations and trusted proxy hops. Re-enroll compromised bots and retire stale grants. Reconcile sends and restore access one bot and credential at a time. End global lockdown only after review. Reconnect [Telegram intake](./intake.md) and authorized callback destinations, then restore subscriptions and public traffic. Keep the previous volume until recovery is verified.
