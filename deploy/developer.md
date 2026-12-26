# Consumer integration

Use the repository's [agent skill](../skills/telegram-notification-gateway/SKILL.md) when adding a notification to an application or pipeline. Its references and examples are self-contained. Copy the helper and merge the relevant job fragment into an existing trusted deployment workflow. Bash, curl and jq are required by the examples and their local tests. The private controller also offers a placeholder request in **Settings → Examples**.

The [OpenAPI document](../openapi.json) describes the public HTTP surface and the private health and metrics routes. It includes the request schemas used by the gateway after form normalization. Keep the token's colon literal. Generated clients that percent-encode this delimiter or log URLs need a custom transport. The [specification](../SPEC.md#client-contract) covers cross-field constraints, quota decisions and caller isolation.

After changing a route, update [the generator](../scripts/openapi.ts), the corresponding skill reference and the integration tests. Run `bun scripts/openapi.ts` to regenerate the document, then `bun run check`. The offline suite compares the file to the generator, validates it with Swagger Parser without external resolution and runs the actual example shell commands against the local Telegram double.

## Rehearse signed callbacks locally

Run `bun run tng simulate` to exercise a private loopback receiver with a disposable signing key. It checks a deliberate 503, a successful retry and a duplicate. The simulator sends no Telegram traffic. The signed body includes `synthetic: true`, the ID starts with `sim_` and the request sets `X-Gateway-Synthetic: 1`. The live pilot rejects these markers.

To exercise your own local receiver, listen on IPv4 loopback at `/clicks`. Set `TNG_SIMULATOR_KEY` privately to a **disposable** signing key in the gateway format, `wh_` followed by 43 URL-safe base64 characters. Configure that key only in your development receiver. Run `bun run tng simulate --port 8080`. It submits one signed synthetic click and expects a 2xx reply. Redirects fail. Never route synthetic events into production actions.

## Send a batch

Supply the caller's `TELEGRAM_TOKEN` through the environment or hidden prompt. For a required relay key also supply `TELEGRAM_RELAY_KEY` and add `--keyed`. Use a private working directory and restrict the JSON input file to the caller. Keep the receipt database and its SQLite sidecars private, durable and outside source control.

```json
{"id":"deploy-141","items":[
  {"chat_id":"-1001234567890","text":"Deployment succeeded"},
  {"chat_id":"-1001234567891","text":"Deployment succeeded"}
]}
```

```sh
bun run tng batch --origin "$TELEGRAM_API_ROOT" --input ./private/batch.json --state ./private/receipts.sqlite
```

Use a stable event ID of 1–40 ASCII letters, digits, underscores or hyphens and 1–100 unique numeric destinations. Each item runs through the normal synchronous gateway checks, including independent authorization and rate limits. The CLI reports one result per input position, starting at 1, and exits nonzero for partial success. It never echoes the payload or credentials.

Keep the same state file, ID, content, origin and caller credentials on retries. After correcting denials or waiting for the rate limit, rerun the command. Confirmed successes remain complete even beyond the gateway's 24-hour deduplication window. A crash or uncertain reply leaves a reservation marked unknown. Inspect Activity and reconcile the destination manually. The CLI refuses to resend such items automatically. Changing the event ID, losing the state file or using a separate state file can produce duplicates.

## Manage an incident

Use a dedicated caller with permission to send and edit text in the selected numeric chat. Configure [signed delivery](./push.md) and permitted clickers for this caller. The private incident configuration includes the actor allowlist, checked independently on every click.

```json
{"id":"db-141","chat_id":"-1001234567890","text":"Database down","users":[12345678,87654321]}
```

```sh
bun run tng incident --origin "$TELEGRAM_API_ROOT" --input ./private/db.json --state ./private/receipts.sqlite
```

The first invocation sends a notification with **Acknowledge**. Save the original configuration and state database. On each webhook, securely pass a new private JSON event file containing four string fields to the same command with `--event ./private/click.json`.

| Field | Source |
| --- | --- |
| `event_id` | X-Gateway-Event-Id |
| `timestamp` | X-Gateway-Timestamp |
| `signature` | X-Gateway-Signature |
| `body` | Exact UTF-8 request body as a JSON string, preserving whitespace and escapes |

Supply `GATEWAY_SIGNING_KEY` privately. Process promptly within the five-minute freshness window. Delete the temporary event file after processing. Use a private, bounded spool if your HTTPS handler acknowledges before invoking the CLI. Keep a durable record of any processing failure. The CLI verifies the signature, freshness, ID, actor, chat, original message, allowed transition and incident action. Acknowledgement edits the original message to identify the Telegram user and replaces its button with **Resolve**. Resolution identifies the actor and clears the keyboard. Duplicate clicks cannot repeat an edit. A notice of inactive buttons means the message was delivered. Inspect callback setup and repair the original message separately.

A signature establishes that the gateway signed the event. It cannot prove that Telegram originated the event or preserved the user's intent. Use another authorization mechanism for actions that require independent proof.

## Relay diagnostics

After an owner reviews an inspection or test send in the private controller, use `bun run tng diagnostics --origin "$TELEGRAM_API_ROOT"` with the one-use code and the exact approved relay token. Use the hidden prompts or `TNG_CODE` and `TNG_BOT_TOKEN`. Review the result in the private controller. The gateway discards the relay token after the approved operation.
