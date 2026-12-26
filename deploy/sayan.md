# Update the Sayan gateway

Run these commands from the repository root with Bun 1.4.3. Use `bun install --frozen-lockfile` on a fresh checkout or after a dependency change. Sign in with the official Sayan CLI.

For an existing gateway, create `.sayan.local.json` in the repository root. Set `instanceId` to your numeric Sayan instance ID. Git ignores this file. The example uses a fictional ID.

```json
{ "instanceId": 12345 }
```

```sh
bun run deploy --dry-run
bun run deploy
```

Both commands run `bun run check`, build the current working tree, and compare it with the bundle on the configured instance. Uncommitted code is included. The dry run only reads Sayan metadata and code. An identical build skips the upload and restart. A Git push alone does nothing.

For a changed build, review the target and type the instance ID at the prompt. Expect a brief interruption to both the HTTP gateway and controller. Run one deployment at a time. Leave the terminal open until verification finishes.

## What changes

1. The script saves and verifies the current bundle in `.cache/sayan-deploy/<sha256>.js` on this computer.
2. It takes a consistent SQLite snapshot with `VACUUM INTO` and checks its integrity before replacing `/app/pre-deploy.sqlite`. Allow space for another database copy on the persistent volume. Keep separate off-host backups for disaster recovery.
3. It uploads `/app/release/main.js` with the previous file version as a precondition. It reads back the file and verifies its SHA-256 digest.
4. It restarts the existing instance. It checks for a newer process start time, a fresh controller polling startup record, private readiness on port 3100, and the expected bundle digest. It does not send a Telegram message.

The command leaves Bun, Caddy, the launcher, encrypted settings and resource allocation in place. The existing launcher starts both processes. The running database stays in `/app/data`. The CLI needs permission to read the Docker overview, files and logs, upload a file, execute commands, and restart this instance.

## If a release fails

A failed check before upload leaves the running bundle alone. A failed rollout attempts to restore the previous bundle only if the failed build is still on disk. After a restart request it also restarts and verifies the restored version. A rolled-back deployment exits with an error. The script never automatically restores SQLite, which could undo revocations or lose recent activity.

If rollback cannot be verified or the terminal closes mid-deploy, inspect the instance state, bundle digest and controller startup before retrying. A matching file alone cannot prove which code is in memory. Use the saved bundle for manual recovery if necessary. Keep service logs and file contents private.

This command is for compatible code updates. Review changes to data formats for backward compatibility. The script blocks unknown releases and changes to the tracked migration files under `src/database`. Plan database migrations, runtime upgrades and changes to the launcher or secrets separately. For a migration, follow the [backup and recovery procedure](./README.md#consistent-sqlite-backup) and validate the new rollback plan before establishing a new baseline.
