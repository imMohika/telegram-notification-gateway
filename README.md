# Telegram Notification Gateway

A self-hosted gateway for notification helpers that cannot reach Telegram directly, and for teams that need to send through a shared bot without receiving its real token. A separate Telegram bot handles administration.

**Status** — The repository contains the project scaffold, [specification](./SPEC.md) and [implementation checklist](./CHECKLIST.md). The gateway and controller have no runtime entry point yet.

## Check the scaffold

Use Bun 1.4.3, the version pinned in [package.json](./package.json). From the repository root, run these commands.

```sh
bun install --frozen-lockfile
bun run check
```

The check runs strict TypeScript and two offline smoke tests. It opens an in-memory SQLite database and loads the Effect HTTP and grammY adapters. It needs no Telegram credentials, server, or local configuration.

## Planned interfaces

| Caller | What changes in the helper |
| --- | --- |
| Allowlisted relay | Point the API root at the gateway. Keep the real bot token. |
| Relay with a required key | Use a private API root containing the key, or supply a bearer header. Keep the real bot token. |
| Managed bot client | Point the API root at the gateway. Use a revocable virtual token. |
| Administrator | Use the controller bot in a private Telegram chat. |

The [client contract](./SPEC.md#client-contract) defines supported methods and SDK URL conventions. A private API root is a credential. Keep it out of logs and screenshots.

## Development

The planned service uses Bun, TypeScript, Effect v4, SQLite and grammY. The [architecture](./SPEC.md#architecture) describes the source directories. The [configuration template](./.env.example) reserves runtime settings for the implementation phase. Never put real secrets in the template.
