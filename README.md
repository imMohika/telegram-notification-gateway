# Telegram Notification Gateway

Run one service on a host that can reach Telegram. Existing notification helpers can keep their Telegram SDK. Administrators grant access, restrict destinations and review activity through a dedicated Telegram bot.

| Use case | Client configuration |
| --- | --- |
| Relay with an approved Telegram token | Change the API root. Keep the bot token. An administrator must explicitly enable token-only access. |
| Relay with a required key | Use a private API root containing the key, or supply a bearer header. Keep the approved bot token. |
| Shared managed bot | Use the gateway API root and an issued virtual token. The gateway holds the real bot token. |

All three modes support `getMe`, `sendMessage`, `sendPhoto`, `sendDocument` and `sendMediaGroup`. Administrators can opt into chat-based `editMessageText`. The [client contract](./SPEC.md#client-contract) lists payload and authorization rules. File downloads, arbitrary methods, webhooks and access to bot updates are outside this API.

## Run the tests

Use Bun 1.4.3 from the repository root. The default suite runs without Telegram credentials or external network access. It starts short-lived loopback listeners and uses disposable SQLite databases.

```sh
bun install --frozen-lockfile
bun run check
```

The optional Python compatibility suite needs a separate virtual environment. Run the first and third commands on either platform. On Windows, use `.venv/Scripts/python.exe` for the second command.

```sh
python -m venv .venv
.venv/bin/python -m pip install python-telegram-bot==22.8
bun run test:python
```

## Start a private deployment

Follow the [deployment and recovery guide](./deploy/README.md) for Docker Compose, Caddy, backups, restore and key handling. For development, copy [.env.example](./.env.example) to an untracked `.env`. Supply a dedicated controller token, numeric administrator IDs, two independent base64-encoded 32-byte keys and the public HTTPS origin. The controller needs direct access to Telegram and sole ownership of its polling stream.

Run `bun start` or `bun run dev` after configuring the environment. The local listener defaults to `127.0.0.1:3000`. Put it behind HTTPS before sending any credentials. The default database path is `./data/gateway.sqlite`. Keep one process per database. Stop it with Ctrl+C or SIGTERM.

### Register a bot

1. Send `/start` to the controller in a private chat from an allowed administrator account.
2. Choose **Relay allowlist** or **Managed bots**. Select **Add bot**. Copy the one-time enrollment code. Do not paste real bot tokens in chat.
3. Submit the token to the gateway through the HTTP exchange shown below. The gateway checks the code before asking Telegram for the bot identity.
4. Select **Review registrations**. Inspect the verified bot username, ID and submission. Approve only the expected bot. Candidates expire after 15 minutes.
5. Open **Permissions**. Set numeric **Chat IDs**, methods and limits. Review and confirm the changes. New bots start with an empty destination allowlist.
6. A new relay requires a key. Select **Allow token only** and confirm if all holders of the approved bot token should have access without a key.

### Issue or rotate a credential

Open **Credentials**. Choose **New relay key** or **New virtual token**. Name the integration, select its bot bindings and set its limits, expiry and policy. Review the effective access. The bot's own policy caps every grant.

Confirm to obtain a one-time claim code. Give the intended recipient that code privately. Redeem it over HTTPS and put `result.token` directly into the caller's secret store. Rotation keeps the old credential active until the replacement is claimed. Revoke immediately if you suspect compromise.

### Exchange secrets

Both operations require a purpose-specific code as a bearer credential. A code expires in five minutes. Do not save codes or tokens in chat, shell history, shared API clients or request logs. The following examples show the wire format with placeholders.

```http
POST /exchange/bots HTTP/1.1
Host: telegram.example.com
Authorization: Bearer <enrollment-code>
Content-Type: application/json

{"token":"<real-bot-token>"}
```

Expect HTTP 202 with a pending registration. Redeem an issuance or rotation using an empty POST.

```http
POST /exchange/credentials HTTP/1.1
Host: telegram.example.com
Authorization: Bearer <claim-code>
Content-Length: 0
```

Expect HTTP 200 with `{"ok":true,"result":{"token":"<issued-secret>"}}`. A lost response cannot be replayed. Rotate or revoke the affected credential through the controller.

## Configure a client

Use the base HTTPS origin for a token-only relay or a managed bot. For a keyed relay, append `/r/<relay-key>` to the origin if the helper only supports a base URL. Treat the resulting URL as a password. Store it without a trailing slash in `TELEGRAM_API_ROOT`. Use the caller's real relay token or the issued virtual token as `TELEGRAM_TOKEN`.

**grammY** appends `/bot` itself. For an optional bearer key, see the transport hook in [the grammY compatibility test](./tests/grammy.test.ts).

```ts
import { Bot } from "grammy"

const bot = new Bot(process.env.TELEGRAM_TOKEN!, {
  client: { apiRoot: process.env.TELEGRAM_API_ROOT! },
})
await bot.api.sendMessage(process.env.TELEGRAM_CHAT_ID!, "Backup completed.")
```

**python-telegram-bot** expects `/bot` in the base URL. Its [compatibility test](./tests/python-smoke.py) shows the optional bearer header with `HTTPXRequest`.

```python
import asyncio
import os
from telegram import Bot

async def main():
    base = os.environ["TELEGRAM_API_ROOT"] + "/bot"
    async with Bot(os.environ["TELEGRAM_TOKEN"], base_url=base) as bot:
        await bot.send_message(os.environ["TELEGRAM_CHAT_ID"], "Backup completed.")

asyncio.run(main())
```

## Delivery and troubleshooting

- Keep `getMe` enabled for SDKs that verify bot identity at startup. The bot itself must have permission to post in the destination.
- Prefer stable numeric chat IDs. A restricted grant rejects usernames. Send one destination per request.
- HTTP 401 indicates a credential failure. HTTP 403 covers denied methods, destinations and albums that exceed the entire configured quota. For HTTP 429, honor `parameters.retry_after`.
- Check the response's `X-Request-Id` against **Activity** and structured logs. After a transport failure or timeout, delivery can be unknown. Check the destination before manually resending.
- Keep debug and URL logging disabled in SDKs, proxies, tracing tools and HTTP clients. Telegram request paths contain secrets. Authenticated activity is stored in SQLite. Anonymous failures appear in sanitized logs only.
- Rolling limits reset when the process restarts. Policies and revocations survive restarts. The [specification](./SPEC.md) defines the service boundaries. The [checklist](./CHECKLIST.md) records the release gates.

## Code map

[Runtime composition](./src/runtime.ts) builds one Effect service graph. The [HTTP gateway](./src/gateway/http.ts) and [controller](./src/controller/index.ts) share the [registry](./src/services/registry.ts). [SQLite migrations](./src/database/migrations.ts), [credential protection](./src/security/vault.ts) and [Telegram transport](./src/telegram/transport.ts) are tested independently. See [AGENTS.md](./AGENTS.md) for repository conventions.
