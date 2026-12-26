# Telegram Notification Gateway

Run one service on a host that can reach Telegram. Existing notification helpers can keep their Telegram SDK. Administrators grant access, restrict destinations and review activity through a dedicated Telegram bot.

| Use case | Client configuration |
| --- | --- |
| Relay with an approved Telegram token | Change the API root. Keep the bot token. An administrator must explicitly enable token-only access. |
| Relay with a required key | Use a private API root containing the key, or supply a bearer header. Keep the approved bot token. |
| Shared managed bot | Use the gateway API root and an issued virtual token. The gateway holds the real bot token. |

All three modes support `getMe`, `sendMessage`, `sendRichMessage`, `sendPhoto`, `sendDocument` and `sendMediaGroup`. Owners can enable `editMessageText` for a caller's own recent text messages. The [client contract](./SPEC.md#client-contract) lists payload and authorization rules. The gateway blocks file downloads, arbitrary methods and general bot updates.

## Receive button clicks

Callbacks start **off**. Stop other pollers for the notification bot. In the private controller, open its **Callbacks** menu and confirm [Telegram setup](./deploy/intake.md). The gateway refuses to replace an unfamiliar webhook. Leave the separate controller bot running.

Open **Callback delivery** on a credential or **Delivery** on a token-only relay. Choose who may click and how long buttons last. Choose one delivery method.

- **Long polling** lets a backend behind a firewall use [`getUpdates`](./deploy/buttons.md#poll-for-clicks) at the gateway. Grant the method on both the bot and credential.
- **Signed webhook** delivers clicks to a public HTTPS endpoint. Use the [verification guide and Bun receiver](./deploy/push.md) to check the signature and deduplicate events.

Send a [keyboard](./deploy/buttons.md#send-a-keyboard) with the existing notification credentials. The gateway routes clicks to that sender. For optional custom feedback or keyboard edits, grant `answerCallbackQuery` or `editMessageReplyMarkup`.

**Trust limitation** — A signature authenticates delivery from a holder of the webhook key. A compromised gateway can fabricate a click or change a user ID. Authorize each action in the consumer. Use independent confirmation when an action requires proof of user intent.

## Operator guides

- [Update the Sayan deployment](./deploy/sayan.md) with `bun run deploy`. Preview the release with `bun run deploy --dry-run`.
- [Controller screens](./deploy/controller-design.md) cover guided setup, members and permission presets.
- [Diagnostics](./deploy/diagnostics.md) covers safe Telegram checks, delivery tests and alert filtering.
- [Network restrictions](./deploy/networks.md) covers IP allowlists and trusted proxy configuration.
- [Rotation, lockdown and recovery](./deploy/reliability.md) covers persistent limits, private metrics and encrypted backups.
- [Consumer integration](./deploy/developer.md) includes the [agent skill](./skills/telegram-notification-gateway/SKILL.md), [OpenAPI contract](./openapi.json), CI examples, local simulation, batches and incident updates.
- [Local Telegram pilot](./deploy/pilot.md) runs a private test group, two temporary callback tunnels and a signed receiver. Use `bun run pilot preflight` to check connectivity without bot tokens.
- [Telegram controller](./deploy/controller.md) covers owner, operator and viewer roles, private chat selection and native bot creation. Only configured accounts can open the controller. Owners grant access.
- [Permissions and templates](./deploy/policies.md) covers topic, file and formatting restrictions. **Check permissions** explains a decision without consuming quota or sending a message.
- [Delivery](./deploy/delivery.md) covers idempotency keys, encrypted receipts, optional queued text delivery and recovery. Existing clients remain synchronous by default.
- [Reports and alerts](./deploy/controller.md#reports-and-alerts) covers UTC usage reports, incident notifications and expiry reminders. Subscriptions start off.

## Run the tests

Use Bun 1.4.3 from the repository root. The CI example checks also use Bash, curl and jq. The default suite runs without Telegram credentials or external network access. It starts short-lived loopback listeners and uses disposable SQLite databases.

```sh
bun install --frozen-lockfile
bun run check
```

The same command exercises grammY and an independent Bun Fetch client in all four configurations.

## Start a private deployment

Follow the [deployment and recovery guide](./deploy/README.md) for Docker Compose, Caddy, backups, restore and key handling. For development, copy [.env.example](./.env.example) to an untracked `.env`. Supply a dedicated controller token, numeric administrator IDs, two independent base64-encoded 32-byte keys and the public HTTPS origin. The controller needs direct access to Telegram and sole ownership of its polling stream.

Run `bun start` or `bun run dev` after configuring the environment. The local listener defaults to `127.0.0.1:3000`. Put it behind HTTPS before sending any credentials. The default database path is `./data/gateway.sqlite`. Keep one process per database. Stop it with Ctrl+C or SIGTERM.

### Register a bot

For a new managed bot, owners can also use [Create a new bot](./deploy/controller.md#register-a-managed-bot). For an existing bot, follow these steps.

1. Send `/start` to the controller in a private chat from a configured owner account.
2. Choose **Connect your first bot** or **Add a bot**. Select **Connect an existing bot** for managed access or **Advanced connection → Register a relay bot**. Never paste real bot tokens in chat.
3. Tap **Connect securely** and enter the token in the Mini App. Choose **Verify bot**. Alternatively, select **Use CLI or share code**, copy the one-time code and run `bun run tng enroll --origin https://telegram.example.com` with your own origin or use the HTTP exchange below.
4. Select **Review bot**. Inspect the verified bot username, ID and submission. Approve only the expected bot. Candidates expire after 15 minutes.
5. After approval, use **Pick a chat**, **Pick users** or enter numeric **Chat IDs**. Selections accumulate until you remove or replace them. Choose **Continue**, then select what the bot can send. Use **Customize** for limits. Review and confirm the changes. New bots start with an empty destination allowlist.
6. A new relay requires a key. Select **Allow token only** and confirm if all holders of the approved bot token should have access without a key.

### Issue or rotate a credential

Choose **Connect an app** during setup. From Home, open **App access** and choose **Connect an app** or **Connect relay app**. Name the integration, select its bot bindings and set its limits, expiry and policy. Review the effective access. The bot's own policy caps every grant.

After confirmation, tap **Get app key → Reveal credential** and save the token or relay key in the caller's secret store. The [Mini App](./deploy/controller.md#private-mini-app) also copies the API root and .env configuration. For someone else to claim the credential, give them the one-time code privately instead. They can use the CLI or HTTPS. Use **App settings → Replace access key** to rotate. Rotation keeps the old credential active until the replacement is claimed. Revoke immediately if you suspect compromise.

### Use the Bun CLI

Run the commands below from this checkout. Each command prompts privately for the secrets it needs. Replace the example origin with your trusted HTTPS gateway. Use the bare origin, even with a relay key.

```sh
bun run tng enroll --origin https://telegram.example.com
bun run tng claim --origin https://telegram.example.com --output .env.gateway
bun run tng check --origin https://telegram.example.com
bun run tng check --origin https://telegram.example.com --keyed
bun run tng intake --origin https://telegram.example.com
bun run tng webhook --origin https://telegram.example.com --output .env.webhook
```

- **Enroll** takes an enrollment code and a real bot token. An owner still has to approve the verified identity in Telegram.
- **Claim** takes a claim code. It creates a new file with `TELEGRAM_API_ROOT` and either `TELEGRAM_TOKEN` or `TELEGRAM_RELAY_KEY`. It refuses to overwrite an existing file. The default path is `.env.gateway`. Use a private directory and check its permissions, especially on Windows where the file inherits directory ACLs. Keep it out of source control.
- **Check** calls `getMe`. Use the first check form for a virtual token or token-only relay. The keyed form takes the real relay token and a relay key. Neither form sends a message.
- **Intake** connects or disconnects an approved relay bot using its setup code and real token. Managed bots need only the controller action.
- **Webhook** exchanges the private delivery code and URL for a signing key. It creates a new file containing only `GATEWAY_SIGNING_KEY`. The default file is `.env.webhook`.

For automation, inject secrets from your secret store. Enroll and Intake read `TNG_CODE` and `TNG_BOT_TOKEN`. Claim reads `TNG_CODE`. Webhook reads `TNG_CODE` and `TNG_WEBHOOK_URL`. Check reads `TELEGRAM_TOKEN` and, with `--keyed`, `TELEGRAM_RELAY_KEY`. The commands use these variables before prompting. They never take secrets as command-line arguments. After an uncertain claim, inspect the destination privately and rotate or revoke the credential if you lost the response.

Run `bun run build:cli` for a standalone executable in `dist`. Use `tng` in place of `bun run tng` when the executable is on your path.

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

**Bun Fetch** clients can also call Telegram-compatible endpoints directly. See the [independent HTTP compatibility test](./tests/fetch.test.ts) for URL-encoded forms, bearer keys, multipart uploads and rate limits.

### Send a rich notification

For existing registrations, enable `sendRichMessage` on the bot and on each applicable credential. Use one of `html`, `markdown` or `blocks` in [Telegram’s rich message format](https://core.telegram.org/bots/api#inputrichmessage).

```ts
await bot.api.sendRichMessage(process.env.TELEGRAM_CHAT_ID!, {
  blocks: [
    { type: "heading", size: 2, text: "Backup completed" },
    { type: "paragraph", text: ["Verified ", { type: "bold", text: "12 files" }] },
  ],
})
```

For Fetch, send `{"chat_id":"-10012345","rich_message":{"markdown":"**Backup completed**"}}` as JSON. In forms, JSON-encode the `rich_message` field. Use explicit blocks when [content rules](./deploy/policies.md#content-rules) restrict media types or upload sizes. Rich sends support synchronous idempotency and callback keyboards.

## Delivery and troubleshooting

- Keep `getMe` enabled for SDKs that verify bot identity at startup. The bot itself must have permission to post in the destination.
- Prefer stable numeric chat IDs. A restricted grant rejects usernames. Send one destination per request.
- HTTP 401 indicates a credential failure. HTTP 403 covers denied methods, destinations and albums that exceed the entire configured quota. HTTP 409 indicates a conflict with an earlier idempotent request. For HTTP 429, honor `parameters.retry_after`.
- Check the response's `X-Request-Id` against **Activity** and structured logs. After a transport failure or timeout, delivery can be unknown. Check the destination before manually resending.
- Keep debug and URL logging disabled in SDKs, proxies, tracing tools and HTTP clients. Telegram request paths contain secrets. Authenticated activity is stored in SQLite. Anonymous failures appear in sanitized logs only.
- Rolling limits, policies and revocations survive restarts. The [specification](./SPEC.md) defines the service boundaries. The [checklist](./CHECKLIST.md) records the release gates.

## Code map

[Runtime composition](./src/runtime.ts) builds one Effect service graph. The [HTTP gateway](./src/gateway/http.ts) and [controller](./src/controller/index.ts) share the [registry](./src/services/registry.ts). [SQLite migrations](./src/database/migrations.ts), [credential protection](./src/security/vault.ts) and [Telegram transport](./src/telegram/transport.ts) are tested independently. See [AGENTS.md](./AGENTS.md) for repository conventions.
