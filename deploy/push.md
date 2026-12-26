# Deliver button clicks to a consumer webhook

A gateway owner enables [Telegram intake](./intake.md) for the bot and selects webhook delivery for the [button recipient](./buttons.md). The consumer runs a public HTTPS endpoint. Each accepted click triggers a signed JSON POST.

**Trust boundary.** The signature authenticates the sender as someone who holds the webhook key. Both the gateway and the consumer hold that key. A compromised gateway can invent a click or change the reported user ID. Telegram provides no independent proof to the consumer in this flow. Authorize each operation in the consumer. Require separate confirmation for sensitive actions.

## Register the endpoint

The owner issues a single-use webhook code in the private controller chat. Choose **Set up webhook**, enter the receiver URL and save the signing key before closing the Mini App. Alternatively, send the code privately to the intended consumer. Anyone with the code can choose where that recipient's events go. Exchange the code within five minutes over TLS. Disable redirects and keep both request and response out of logs.

Use `bun run tng webhook --origin https://telegram.example.com --output .env.webhook` and follow the hidden prompts. The CLI writes `GATEWAY_SIGNING_KEY` to a new file. For a direct HTTP exchange use the following request.

```http
POST /exchange/webhooks HTTP/1.1
Host: telegram.example.com
Authorization: Bearer <one-time-code>
Content-Type: application/json

{"url":"https://hooks.example.net/clicks"}
```

The gateway returns the signing key once.

```json
{"ok":true,"result":{"signing_key":"<webhook-signing-key>"}}
```

Keep the entire key, including its `wh_` prefix, in a secret store. Each endpoint exchange creates an independent key. Never use the Telegram token or gateway credential as a webhook key. If a key is lost or exposed, disable the destination, issue a fresh code and repeat the exchange. Replacing a destination removes its outstanding events and invalidates existing button bindings. Send new buttons after replacement.

Use an HTTPS DNS name on port 443 and a publicly trusted certificate. The URL can be up to 2,048 characters. Use ASCII hostnames or their Punycode form. Omit user information, IP literals, fragments and secrets in the URL. The gateway validates DNS during exchange and before each attempt. All answers must be public addresses. It connects to one checked IP and uses the original hostname for TLS verification, SNI and the HTTP Host header. It ignores proxy environment variables and never follows redirects. Operators should also restrict outbound traffic at the network boundary, especially where public IP ranges route to internal services.

## Verify the delivery

The request body is a [callback update](./buttons.md) of at most 64 KiB. The gateway restores the original button data, supplies a recipient-specific update sequence and replaces Telegram's query ID with an opaque event ID.

| Header | Meaning |
| --- | --- |
| `X-Gateway-Event-Id` | A stable opaque ID, also available as `callback_query.id`. |
| `X-Gateway-Timestamp` | Decimal Unix seconds at the time of this attempt. |
| `X-Gateway-Signature` | `v1=` followed by 64 lowercase hexadecimal characters. |

Compute HMAC-SHA-256 with the complete signing key as UTF-8 text. Sign the timestamp, a period, the event ID, another period and the **original request bytes** in that order. Use no separators after the body. Parsing and reformatting JSON before verification can change those bytes.

Reject missing, malformed or duplicate headers. Compare signatures in constant time. Accept only timestamps within five minutes of the receiver's clock. Keep clocks synchronized. The timestamp limits replay time. It cannot prevent another delivery within that window. Keep a durable unique record of each event ID for at least 24 hours plus clock tolerance, and commit it atomically with the action or a queue entry. Use the event ID for idempotency in any downstream system.

### Bun receiver example

Copy [the standalone TypeScript verifier](../src/inbound/push-signature.ts) beside the receiver. It requires only `node:crypto` and Web headers. Set `GATEWAY_SIGNING_KEY`, `ACK_USER_ID` and `ACK_CHAT_ID`. Put the listener behind a TLS reverse proxy with a matching body limit. Store its SQLite file on private persistent storage.

This example accepts the `ack` action from one user in one chat. The single insert records the acknowledgement and deduplicates retries. For a real workflow, check the message against the operation and its current state before acting.

```ts
import { Database } from "bun:sqlite"
import { pushBodyLimit, pushKeyPattern, verifyPush } from "./push-signature.ts"

const key = process.env.GATEWAY_SIGNING_KEY ?? ""
const user = process.env.ACK_USER_ID
const chat = process.env.ACK_CHAT_ID
if (!pushKeyPattern.test(key) || !user || !chat) throw new Error("Missing receiver settings")

const db = new Database("callbacks.sqlite", { create: true })
db.run(`CREATE TABLE IF NOT EXISTS acknowledgements (
  eventId TEXT PRIMARY KEY, chatId TEXT NOT NULL, messageId INTEGER NOT NULL, userId TEXT NOT NULL
) STRICT`)
const record = db.query(`INSERT INTO acknowledgements VALUES (?, ?, ?, ?)
  ON CONFLICT(eventId) DO NOTHING`)

Bun.serve({
  hostname: "127.0.0.1",
  maxRequestBodySize: pushBodyLimit,
  async fetch(request) {
    if (request.method !== "POST" || new URL(request.url).pathname !== "/clicks") {
      return new Response(null, { status: 404 })
    }
    const body = new Uint8Array(await request.arrayBuffer())
    const id = verifyPush(key, request.headers, body)
    if (!id) return new Response(null, { status: 401 })

    const query = JSON.parse(new TextDecoder().decode(body))?.callback_query
    const messageId = query?.message?.message_id
    if (query?.id !== id || query?.data !== "ack" ||
        !Number.isSafeInteger(query?.from?.id) || String(query.from.id) !== user ||
        !Number.isSafeInteger(query?.message?.chat?.id) || String(query.message.chat.id) !== chat ||
        !Number.isSafeInteger(messageId) || messageId < 1) {
      return new Response(null, { status: 403 })
    }
    record.run(id, chat, messageId, user)
    return new Response(null, { status: 204 })
  },
  error: () => new Response(null, { status: 500 }),
})
```

## Recover failed deliveries

Return a 2xx response once the action or queue entry is durable. Return 2xx for a verified duplicate you already processed. A webhook response body has no effect. Use the gateway's `answerCallbackQuery` method separately if the grant permits it.

- Four workers can deliver events concurrently. Timing is best effort. A busy queue can delay delivery. Each attempt has a ten-second deadline including DNS and authorization. The gateway aborts the response stream after reading the status and retry delay.
- Connection errors, timeouts, interruptions, HTTP 408, 425, 429 and 5xx responses trigger retries. The delays are 5, 10, 20, 40, 80, 160 and 300 seconds. An integer `Retry-After` header can extend a delay.
- A redirect, a permanent refusal or a failed policy check ends delivery. After eight attempts, or if the next attempt would reach the event's expiry, the gateway marks the event dead. Events expire 24 hours after the click.
- Fix the receiver before retrying dead events through the controller. An owner can restart delivery for unexpired dead events on that destination. The gateway rechecks authorization on each attempt and preserves the event ID and original bytes across retries and restarts. A new attempt gets a fresh timestamp and signature.

An interrupted connection can leave the gateway uncertain whether your receiver committed an action. Expect duplicates and out-of-order arrivals. Avoid logging request bodies, query IDs, URLs, signatures or secrets.
