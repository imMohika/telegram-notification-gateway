# Receive Telegram button clicks

Inbound callbacks are off by default. A gateway owner can dedicate a registered bot's Telegram webhook to callback queries. The controller keeps its own bot and polling session. Each consumer still needs a [callback channel and permission to use it](./buttons.md).

**Trust boundary.** The gateway checks a private webhook path and Telegram's secret header. A consumer must trust the gateway to report the action and user ID accurately. Anyone controlling the gateway could change or fabricate a click. Authorize each action in your backend and reject duplicate events. Require independent confirmation for sensitive operations.

## Before enabling intake

1. Verify that Telegram can reach `PUBLIC_ORIGIN` over HTTPS. Use a publicly trusted certificate. [Telegram supports webhook ports 443, 80, 88 and 8443](https://core.telegram.org/bots/api#setwebhook). Keep request URLs, bodies and headers out of proxy and tracing logs.
2. Stop every process calling Telegram's `getUpdates` for this bot. Drain any updates the previous application needs. Leave the dedicated controller running.
3. Coordinate with everyone who can reconfigure this bot. The gateway checks [getWebhookInfo](https://core.telegram.org/bots/api#getwebhookinfo) and refuses to replace an unfamiliar webhook. An empty URL cannot tell it whether a poller is running. Telegram provides no atomic way to check and change the URL in one call. Keep other administrators and automation from changing it during setup.
4. In a private controller chat, open the active bot. Choose **Bot settings → Callbacks** and **Enable callbacks**. Verify the bot identity and confirm that direct pollers have stopped. For a managed bot, the gateway uses its encrypted bot token. For a relay, complete the exchange below and choose **Refresh status**.

The gateway registers an opaque HTTPS URL with an independent secret token. It requests only `callback_query` updates and sets `drop_pending_updates` to `false`. Telegram may still send older update types. The gateway ignores unrelated updates, inline-mode callbacks, games, and callbacks with inaccessible messages. It does not forward the original message text.

## Exchange a relay intake code

An owner confirmation issues a single-use code for one exact bot and operation. An unredeemed code leaves the installed webhook in place. A new code supersedes the previous one. Choose **Connect callbacks** or **Disconnect callbacks** and enter the approved token in the Mini App. Alternatively, pass the code privately to the holder of the approved relay token.

Use `bun run tng intake --origin https://telegram.example.com` and follow the hidden prompts. For a direct HTTP exchange, within five minutes send this request to the gateway over HTTPS. Disable redirects and request logging. Supply the values from protected inputs. Keep the bot token out of Telegram chat and shell history.

```http
POST /exchange/intake HTTP/1.1
Host: telegram.example.com
Authorization: Bearer <single-use-intake-code>
Content-Type: application/json

{"token":"<approved-real-relay-token>"}
```

A successful setup returns HTTP 200 and `{"ok":true,"result":{"enabled":true}}`. Removal uses the same endpoint with a removal code and returns `enabled: false`. The gateway compares the full token fingerprint before contacting Telegram. It never saves a recoverable copy of the relay token. A syntactically valid submission consumes the code even if the token fails that check. A bot change or removal of the issuing owner invalidates an outstanding code.

## Remove, rotate or recover a webhook

- Choose **Bot settings → Callbacks** and **Disconnect** while the bot is active, before retiring it or handing it back. The gateway calls [deleteWebhook](https://core.telegram.org/bots/api#deletewebhook) only when Telegram reports the exact URL it recorded. A different URL stays untouched. Removal preserves pending Telegram updates. When resuming another integration, explicitly choose its `allowed_updates` so Telegram does not reuse the callback-only filter.
- Suspension blocks intake locally. Token replacement invalidates the previous registration. Confirm setup again with the newly approved token. Changing or removing the installed webhook clears the bot's callback channels, button bindings and queued callback deliveries. Configure fresh channels after setup.
- A failed inspection leaves the current registration intact. If Telegram loses a reply during a change, the gateway marks intake pending and stops forwarding clicks. The service never changes a webhook on startup. Choose **Retry setup** or **Disconnect** and confirm. The gateway can recognize both the previous and proposed URL using their keyed fingerprints. Relay recovery requires a fresh code.
- After a backup restore or key change, the gateway may no longer recognize the installed URL. Verify ownership directly with the bot administrator. Have them remove an obsolete webhook at Telegram before attempting setup again. Never paste the result of `getWebhookInfo` into chat or a ticket.
