# Telegram Notification Gateway specification

**Current scope** — v1.3.0 through v1.5.0. The [post-pilot contract](#6-post-pilot-contract--v130-through-v150) updates the v1.2 baseline below. The [live Telegram pilot](./deploy/pilot.md#live-pilot-record-26-december-2026) covers v1.2 only.

This document defines the intended behavior. [CHECKLIST.md](./CHECKLIST.md) tracks delivery. Examples use synthetic placeholders. The [operator guide](./deploy/README.md) covers deployment and recovery. The [README](./README.md) includes setup and SDK examples.

## 1. Executive summary

### Problem

Some notification helpers can reach an operator's server but cannot reach Telegram. Other callers need permission to send through the operator's bot without gaining control of it.

### Solution

Run one Telegram-compatible gateway on a host with access to Telegram. Accept approved caller-owned bot tokens in relay mode. Exchange revocable virtual tokens for managed bot credentials in managed mode. Use a dedicated Telegram controller bot for administration.

### Release criteria

1. Both grammY and a Bun Fetch client complete startup, a text send and a document upload in all three client modes against a local Telegram double.
2. Every denied gateway request in the acceptance suite produces zero upstream calls. Each ordinary send produces at most one outbound attempt. Only the opt-in queue may retry a confirmed 429 refusal.
3. Successful sends, Telegram errors and flood limits preserve the upstream HTTP status and Bot API result, including message IDs and `parameters.retry_after`.
4. Credential revocation and bot suspension affect the next authorization decision, including after a restart.
5. Automated scans find zero seeded secrets, message contents or attachments in operational logs, traces, audit records and temporary files left after a request.

## 2. User experience and functionality

### User stories

**R1 · Relay operator.** As the owner of a notification helper on a restricted network, I want to change only its API root so that I can keep its existing Telegram integration.

- An administrator approves my exact Telegram bot token. The gateway accepts only the approved token.
- An unregistered token, a replaced token and a disabled bot all fail locally.
- If my bot requires a relay key, I can put that key in the API root or send it in a bearer header.

**R2 · Shared bot owner.** As a bot owner, I want to issue a separate credential to each caller so that I can grant and withdraw access independently.

- A caller uses a virtual token with a standard Telegram SDK. The gateway never returns the real token.
- I can restrict a caller to specific methods and destinations, set an expiry, limit usage and revoke access.
- A caller cannot broaden the bot's permissions. Revoking one credential leaves unrelated credentials intact.

**R3 · Administrator.** As an administrator, I want to manage the service in a private Telegram chat so that I need no web panel.

- I can approve registrations, manage credentials, configure permissions and view activity through inline menus.
- The controller checks my numeric Telegram user ID and private chat on every interaction.
- Changes survive a restart. A stale button cannot override a newer decision.

**R4 · Operator.** As the person running the gateway, I want to distinguish access denials, Telegram failures and uncertain delivery so that I can investigate incidents without exposing notification content.

- Activity shows timing, method, bot, credential when applicable, outcome and a request ID.
- A timeout after dispatch records an unknown outcome. The gateway never resends that notification automatically. A caller can use an idempotency key to prevent an accidental second send.

**R5 · Consumer.** As a notification sender, I want to receive clicks on my own buttons without observing another caller's messages. I can use signed HTTPS delivery or authenticated long polling, answer a click and remove or replace the keyboard. I trust the gateway to report the action accurately and enforce authorization in my backend.

### Scope boundaries

The service supports outbound notifications and explicitly enabled button callbacks. It does not expose arbitrary Telegram methods, downloads, general bot updates, consumer-controlled Telegram webhooks, a general HTTP proxy, a web panel or other messaging providers. Access grants originate with configured owners. There are no public access requests or invitations. Paid broadcasts, billing, distributed workers and an analytics dashboard stay outside this release.

### Client contract

The gateway follows [Telegram's request format](https://core.telegram.org/bots/api#making-requests) for the subset below. Let `G` be the gateway origin, for example `https://telegram.example.com`. Placeholders in angle brackets stand for single path segments.

| Mode | Request path relative to G | Credential checks |
| --- | --- | --- |
| Token-only relay | `/bot<real-token>/<method>` | Exact active relay fingerprint. The bot explicitly permits token-only access. |
| Keyed relay | `/r/<relay-key>/bot<real-token>/<method>` | Active relay registration plus an active key bound to that approved token. |
| Keyed relay with header | `/bot<real-token>/<method>` | Same checks. Use `Authorization: Bearer <relay-key>`. |
| Managed | `/bot<virtual-token>/<method>` | Active virtual credential bound to one active managed bot. |

A keyed relay can keep the helper's code unchanged by using `G/r/<relay-key>` as its API root. Prefer a header where the helper supports one. Both path forms can expose credentials to client and proxy logs.

| Client | Plain or managed | Keyed relay with the key in the root |
| --- | --- | --- |
| [grammY](https://grammy.dev/ref/core/apiclientoptions) | `apiRoot = G` | `apiRoot = G + "/r/<relay-key>"` |
| Bun Fetch | `G + "/bot<token>/<method>"` | `G + "/r/<relay-key>/bot<token>/<method>"` |

Example request for a caller with a virtual token.

```http
POST /bot<virtual-token>/sendMessage HTTP/1.1
Host: telegram.example.com
Content-Type: application/json

{"chat_id":"-1001234567890","text":"Backup completed."}
```

#### Authentication rules

- Match full keyed fingerprints. A bot ID, username or token prefix never authenticates the caller.
- Keep the controller's identity separate. Reject its token and all real managed tokens on public gateway routes. A Telegram bot identity may have only one active registration mode.
- A relay registration has an explicit `token_only` or `key_required` setting. Default new relay registrations to `key_required` until an administrator chooses otherwise. Show a warning before switching to token-only access.
- A relay key may bind to several explicitly approved relay registrations. A virtual token binds to exactly one managed bot. Reject credentials of the wrong kind.
- Take the key from one source only. Reject duplicate headers, simultaneous path and header keys, and unexpected keys in managed or token-only mode. Never retry authentication under a different mode.
- If the caller has only the real relay token, activity and limits apply to the bot. Independent caller attribution and revocation require separate keys.
- An operator who holds a real relay token can use Telegram directly wherever it is reachable. Gateway policies govern traffic through this service only.

#### Methods and payloads

| Telegram method | Initial policy | Required checks |
| --- | --- | --- |
| `getMe` | Enabled | Authenticate and apply method and rate rules. No destination required. |
| `sendMessage` | Enabled | Validate the destination and text. Support formatting, entities, link preview options and silent delivery. |
| `sendRichMessage` | Enabled on new grants | Require one `rich_message` source. Validate nested formatting, blocks and media. |
| `sendPhoto`, `sendDocument` | Enabled | Validate the destination, media reference or upload, caption and formatting. |
| `sendMediaGroup` | Enabled | Validate the destination, every media entry and all attachment references together. |
| `editMessageText` | Explicit opt-in | Require an approved numeric chat ID and proof that this credential sent the text message within 30 days. Reject inline edits. |
| `editMessageReplyMarkup` | Explicit opt-in | Replace or clear buttons on the sender's own recent text, rich message, photo or document. |
| `getUpdates` | Explicit opt-in | Read the caller's local polling inbox only. |
| `answerCallbackQuery` | Explicit opt-in | Claim one pending query owned by this caller. Allow optional text and alert display. |
| All other methods | Denied | Includes `deleteMessage`, `setWebhook`, `deleteWebhook` and bot management. |

An enabled method still needs policy approval. Keep an explicit, tested parameter schema per method. Reject unsupported fields. Treat disabled or unknown methods as local denials even if Telegram adds them later.

1. Accept GET with query parameters and POST with query parameters, JSON, URL-encoded forms or multipart form data. Permit an empty request for `getMe` and `getUpdates`. Reject GET bodies and unsupported content types.
2. Match allowed methods case-insensitively. Forward the canonical method name. Reject malformed or ambiguous paths, encoded separators and extra path segments.
3. Parse all parameter sources before forwarding. Reject duplicate field names, including JSON object keys, repeated form fields and values supplied through both query and body. Reject invalid JSON inside structured form fields.
4. Require an explicit `chat_id` on every send or edit. Normalize integer IDs and decimal strings to the same exact signed decimal ID. Reject unsafe numeric values, fractions and malformed IDs. Restricted policies accept numeric IDs only. Allow `@username` only when all effective destination policies permit any chat.
5. Limit requests to the selected bot and destination. Reject alternate senders, business connections, paid sending, ephemeral targets, cross-chat replies and inline message targets. Check nested options as well as top-level fields.
6. Support Telegram file IDs, HTTPS media URLs and uploads for the relevant methods. Only Telegram may fetch a media URL. Match `attach://` references to unique uploaded parts. Reject missing, duplicate, unused or oversized parts. Bound memory and spool larger parts to private temporary storage. Clean up on success, denial, cancellation and timeout.
7. Rebuild one outbound request from the validated parameters and files. Never forward an unvalidated query string or body alongside the authorized representation.

#### Rich notifications

Accept exactly one of `html`, `markdown` or `blocks` in [InputRichMessage](https://core.telegram.org/bots/api#inputrichmessage). Accept `is_rtl` and `skip_entity_detection`. For markup, allow a media list with unique IDs. Require HTTPS for remote media, including inline HTML and Markdown sources. Accept Telegram media references and reject ambiguous media syntax. For blocks, support paragraphs, headings, preformatted text, footers, dividers, formulas, anchors, lists, quotations, tables, details, thinking, collages, slideshows and the four album media kinds. The generated [OpenAPI schemas](./openapi.json) list the supported rich text variants. Use `reply_markup` for callbacks. Reject embedded button blocks and `tg-button` tags.

Limit markup source or combined block text to 32,768 code points. Check explicit structures for at most 500 blocks including nested list items and table rows, 16 levels and 50 media items. The gateway's body, JSON nesting and multipart limits still apply. Telegram parses markup and enforces rendered limits. Count one synchronous send. Allow owned keyboard edits only. Existing method grants remain unchanged.

#### Granular permissions and templates

Apply the [content rules](./deploy/policies.md#content-rules) to the validated request after authentication. Each active restriction applies independently at the bot and credential level. Scope topics by both chat ID and topic ID. Restrict Telegram media kinds, total upload bytes and formatting. Reject unverifiable sizes for remote media and file IDs when administrators configure a byte cap. Ordinary links are allowed. Ignore the retired `allowUrls` field in saved policies and presets.

Owners may [define plain text templates](./deploy/policies.md#define-a-reusable-template) in a bot policy. A credential can narrow the permitted names. A nonempty template restriction requires a named `sendMessage` request with exactly the expected variables. An empty list blocks every send. Reject additional text, parse modes and cross-chat options. A template-only grant also blocks arbitrary button labels and custom answers. Expand variables once, validate the output and forward only Telegram fields. Template definitions are nonsecret configuration. Omit their contents from audit records.

Record message ownership after a successful `sendMessage`, `sendRichMessage`, `sendPhoto` or `sendDocument` using the numeric chat and message IDs from Telegram. Require the same bot, credential, chat and message on edit. Enforce current permissions and the original topic. Token-only holders share an identity bound to the approved token revision. Rotating a credential keeps its identity. Deny edits if the record is absent, expired or failed to persist. A failed ownership write never changes a confirmed send into a retryable failure.

#### Authorization and limits

- Check active status, expiry, method, destination and rate limits before dispatch. Recheck the credential and bot after a long upload. An in-flight request already sent to Telegram cannot be recalled.
- Intersect the gateway's supported methods with the bot and credential grants. A credential can inherit bot restrictions or narrow them. Removing the last permitted destination from a restricted policy blocks every send.
- Use explicit destination modes. `allowlist` starts empty and denies every destination until configured. `any` requires a deliberate admin action. New credentials inherit methods, destinations, content rules and the shared bot rate limit on each request. Evaluate shared keys against the selected bot. Explicit allows still require bot approval. Denials narrow the grant. Existing allowlists and numeric credential caps remain fixed until an owner confirms a change. Show effective access before activation.
- Enforce independent limits per bot and per credential, plus a per-chat send limit. Use one atomic reservation across the applicable counters. A media group consumes one unit per item in every applicable window. Count `getMe`, `getUpdates` and `answerCallbackQuery` against request limits only. Do not charge denied requests to a credential's send quota.
- Return a local 429 with the number of whole seconds the caller must wait, rounded up. If an album alone exceeds the entire quota, return 403. Waiting cannot make that request admissible. Telegram can also apply [its own limits](https://core.telegram.org/bots/faq#how-do-i-avoid-hitting-limits). A local limit never guarantees Telegram acceptance.

#### Responses and failures

For a valid Telegram response, preserve the HTTP status and JSON envelope, including the `result`, `description`, `error_code` and `parameters` when present. Restore callback data only for the current keyboard and omit embedded keyboards from other messages. Never expose internal request URLs or gateway secrets. Drop hop-by-hop headers and cookies. Disable caching. Send a generated `X-Request-Id` on each response.

Local failures use a Telegram-compatible JSON envelope. For example, if the next local slot opens in 12 seconds, respond with HTTP 429 and the following body.

```json
{
  "ok": false,
  "error_code": 429,
  "description": "Too Many Requests: retry after 12",
  "parameters": { "retry_after": 12 }
}
```

| Status | Local condition |
| --- | --- |
| 400 | Malformed request, duplicate values, ambiguous credentials or invalid fields |
| 401 | Missing, unapproved, mismatched, disabled, revoked or expired credentials. Use one generic description. |
| 403 | Method or destination denied, or an album exceeds a whole quota |
| 404 / 405 | Invalid route or unsupported HTTP verb |
| 409 | Idempotency conflict, competing edit or poll, mismatched delivery mode or uncertain delivery |
| 413 / 415 | Size limit exceeded or unsupported content type |
| 429 | Local limit exceeded |
| 502 | Upstream connection failed, redirected or returned an invalid Bot API response |
| 503 | Required local storage or policy services unavailable |
| 504 | Upstream deadline exceeded. Delivery may be unknown. |

Make at most one upstream attempt per synchronous request. Disable automatic HTTP retries and redirects on the send path, including in the reverse proxy. Record an unknown outcome when an attempt may have reached Telegram. Never automatically repeat such an attempt.

#### Optional delivery controls

The [delivery guide](./deploy/delivery.md) defines the wire contract and recovery procedure. Without extra headers the gateway remains synchronous. For sends and edits, support an optional `Idempotency-Key` bound to the caller's exact credentials, bot and operation. Confirm current authorization before replay. Reject different content or an unresolved prior send. Serialize competing reservations in SQLite. Encrypt cached results and pending job bodies. Use a 24-hour retention window, with shorter retention for explicit Telegram flood refusals.

Only a virtual credential can request durable delivery of a JSON `sendMessage` POST, including template requests. Require both an idempotency key and `Prefer: respond-async`. Return an HTTP 202 receipt. The same request with `Prefer: status-only` never enqueues work. The worker rechecks the original credential fingerprint, status, expiry, bindings, permissions and limits. It resolves the current managed token at dispatch. No job stores a recoverable caller token or relay token.

Allow up to five attempts over one hour. Retry only confirmed rate-limit refusals. Respect Telegram's retry delay. Stop after revocation, other failures, unknown results or an interruption during dispatch. Recover pending jobs on restart. Mark abandoned in-flight sends unknown. Reconcile restored backups offline before starting a worker.

#### Inbound callbacks

[Telegram intake](./deploy/intake.md) starts disabled for every bot. A private owner action confirms that existing pollers have stopped and allows the gateway to receive only `callback_query` updates. Inspect the registered webhook first. Refuse to take over an unknown URL. Never drop pending updates or make registration changes at startup. A managed bot uses its encrypted token. For a relay, exchange a purpose-bound five-minute code and the exact approved token at `POST /exchange/intake`. Discard the real token after the operation. Reconcile ambiguous changes only on an explicit owner retry. Keep the controller's identity separate.

Owners configure one destination per bot and credential. A token-only relay has a single shared destination. Require an explicit choice of allowed numeric Telegram user IDs or all users. Default to single-use buttons that expire in one hour. Offer 15 minutes, one hour, one day or seven days. Replacing a destination clears its old callbacks and pending events. Removing a binding, revoking a credential, changing relay authentication or replacing a real bot token invalidates affected destinations. Rotating a virtual token or relay key keeps the same credential identity. Suspension and expiry block access. Recheck current permissions before dispatching any event.

- [Callback keyboards](./deploy/buttons.md) accept only `text` and `callback_data` on individual text, rich message, photo and document sends and the two supported edits. Require a numeric chat ID. Allow 1–64 UTF-8 bytes per action and at most 100 buttons, eight per row. Hash the original request for idempotency. Pin queued sends to their selected destination. Exchange action data for random handles on the wire. Restore only the caller's keyboard in the response. Bind each handle to the bot, destination, chat, message and topic after Telegram accepts. Mark failed registrations with `X-Gateway-Callbacks: inactive` on responses, replays and receipts. Never repeat a confirmed send to repair a button.
- Verify the per-bot path and `X-Telegram-Bot-Api-Secret-Token` before accepting `POST /telegram/<opaque-id>`. Ignore unsupported update types and callbacks without a matching live binding. Deduplicate Telegram update and query IDs per bot. Check the pressing user. Consume a single-use button and persist its event atomically. Keep replay fingerprints for at least 48 hours and through button expiry.
- Emit one sanitized Telegram-shaped update with a per-recipient sequence, a gateway-issued query ID and the original action. Include the user, chat instance and minimal message reference. Omit original message content. Retain eligible events for up to 24 hours. Wait at most 2.5 seconds for an authorized custom answer. Otherwise request an empty acknowledgement in the [webhook response](https://core.telegram.org/bots/api#making-requests-when-getting-updates). Telegram does not report the result of this fallback.
- `getUpdates` reads only the local polling inbox. Recheck authorization while waiting. Allow one outstanding poll per destination, a nonnegative offset, 1–100 events, a 0–50 second timeout and only `callback_query` updates. A higher offset acknowledges earlier events. Never proxy a consumer poll or expose the bot's full update stream.
- For a [signed webhook](./deploy/push.md), exchange an owner-issued five-minute code at `POST /exchange/webhooks` for a single HTTPS destination and one-time signing key. Check public DNS addresses before registration and delivery. Pin the checked address, verify the original TLS hostname and refuse redirects. Sign the timestamp, event ID and original body bytes with HMAC-SHA-256. Retry transient failures with bounded backoff and stable IDs. Allow an owner to retry unexpired dead events. Consumers must verify freshness and signatures, deduplicate deliveries durably and authorize actions independently.
- Serialize edits to each message. Disable the old handles before dispatch. Restore them only on definite rejection. An ambiguous outcome leaves them inactive. Removing a keyboard invalidates subsequent clicks without retracting events already accepted.

### Controller experience

Format controller replies and notices with Telegram entities. Allow copying ordinary text. Protect widgets and one-time exchanges, with separate copy buttons for codes and supported commands.

Keep the private keyboard complete. Open the optional dashboard through **Settings → Dashboard**. Offer **Widget view** on supported drafts. `/widget` opens the dashboard directly. **Keyboard view** returns to the current page and draft. Use a standard keyboard when widget delivery or editing fails. The Mini App is optional. Keep the CLI exchange available for secret transfer.

Use private, unshared widgets. Treat widget queries as untrusted navigation and draft input. Bind each choice to the current actor, role, private chat, message and five-minute session. Rotate opaque choices on every update. Never expose credentials, exchange codes, endpoints, templates, message content or arbitrary HTML in widget data. Require a separate keyboard action for persistence, including subscriptions and confirmations.

Show accepted sends by hour today or by day for 7 or 30 UTC calendar days including today. Preserve bot and credential scope. Separate failed requests, denied requests and unknown delivery. Apply activity filters before pagination. Permission presets change only the draft method list. Text includes getMe and sendMessage. Media adds photo, document, album and rich sends. Interactive adds both edit methods, getUpdates and answerCallbackQuery to Media. Callback delivery still requires separate activation.


A dedicated grammY bot uses [long polling](https://grammy.dev/guide/deployment-types) and [inline menus](https://grammy.dev/plugins/menu.html). It talks directly to Telegram. It never consumes updates on behalf of registered notification bots.

| View | Actions |
| --- | --- |
| Home, opened by `/start` | A first-time owner can connect a bot or read setup help. Returning members see active counts, today’s sends and navigation. Surface issues and saved setup progress within the member’s scope. |
| My bots | Add, inspect, replace the real token, suspend, reactivate or retire a bot. |
| My bots, relay access | Review pending registrations, approve or deny, replace a token, change authentication mode and inspect bound keys. |
| App access | Issue a relay key or virtual token, inspect bindings, edit limits and expiry, rotate, disable, re-enable or revoke. |
| Permissions | Edit methods. Add groups, channels, private users and numeric IDs without dropping prior selections. Copy finite inherited lists when adding. Require explicit narrowing for unrestricted access. Support individual removal and list replacement. Show inherited restrictions and the effective policy. |
| Activity and statistics | Filter recent outcomes by bot or credential. Show counts, failures, last use and request IDs. |
| Reports | Review completed UTC days and weeks. Owners can subscribe to private daily or weekly summaries and incident alerts. |
| Settings | Review limits and operational status. Keep administrator IDs and deployment secrets outside chat-based configuration. |

Require a private chat and an allowlisted numeric user ID for every command, text step and callback. Ignore unauthorized input without revealing inventory. Use opaque callback IDs scoped to an administrator, chat, target and revision. Recheck state before applying changes. Confirm revocation, retirement, replacement and any action that broadens access. Provide Back and Cancel. Expired and replayed buttons must never repeat a mutation.

#### Roles and administration

Define owners with `ADMIN_USER_IDS`, operators with `OPERATOR_USER_IDS`, and viewers with `VIEWER_USER_IDS`. Require at least one owner. Reject overlapping IDs. Owners alone can approve, grant, restore, revoke or broaden access. Operators can suspend a bot or disable a credential. Viewers have read-only access. Recheck the actor and role at the point of mutation. Removing an owner invalidates that owner's pending exchanges on restart.

Owners can use a private Telegram keyboard to select people, a channel or a group. Use shared names and titles as temporary draft hints. Only numeric IDs define access. Bind the selection to an unexpired request and require confirmation of the resulting policy. Selection does not grant the sending bot any Telegram rights. Keep manual numeric IDs available. The [simulator](./deploy/policies.md#simulate-a-request) reuses the request decoder and policy evaluator. Recheck current state and explain denials without a send, quota reservation or gateway activity record.

The [usage reports](./deploy/controller.md#reports-and-alerts) count completed days and weeks in UTC. Persist per-owner choices and per-notice delivery markers. Keep notifications off until an owner opts in. Suppress duplicate incident notices for 15 minutes. Report imminent credential expiry once per UTC day. Never include notification text or tokens in summaries.

#### Secret enrollment and issuance

Owners can [create a new managed bot inside Telegram](./deploy/controller.md#register-a-managed-bot) when the controller has that capability. Require a private, current owner prompt and confirmation of the returned identity. Retrieve the token directly and run the existing verification and approval flow. Never import unsolicited creation events.

Use dedicated HTTPS endpoints for secret transfer. The [Bun CLI](./README.md#use-the-bun-cli) supports enrollment, redemption, relay intake, webhook registration and a getMe check. It validates the HTTPS origin, refuses redirects, hides prompts and reserves an exclusive output file before redemption. All management decisions stay inside Telegram. No browser or web panel is required.

1. The administrator starts setup and chooses an existing bot or relay. The controller issues a short-lived, single-use enrollment code bound to that action. The administrator passes it privately to the bot owner when necessary.
2. The owner sends `POST /exchange/bots` with `Authorization: Bearer <code>` and JSON `{"token":"<real-token>"}`. Authenticate the code and validate the entire token before constructing a URL. Require a decimal bot ID, a colon and a nonempty URL-safe secret. Reject separators, query or fragment delimiters, percent escapes, control characters and surrounding whitespace. Use `getMe` once to verify the bot and reject the controller's identity. This controlled enrollment check is the only pre-approval Telegram lookup.
3. Use the server-issued exchange ID for the new pending submission or issued credential. This lets the controller reopen the exact record even if several submissions or identical labels exist. An ID alone never authorizes an exchange. Present the verified ID, username, requested mode and submission reference to the administrator. Keep the pending registration inactive. After verification retain only the relay fingerprint, or an encrypted managed token and a lookup fingerprint. Denial or expiry discards pending material.
4. Approval applies to that exact candidate. A different relay token requires fresh approval even if the Telegram ID matches. Replacing a relay token invalidates its old bindings. Require explicit approval to rebind keys. Replacing a managed token for the same verified bot preserves its virtual credentials.
5. For issuance, the administrator selects the credential type, bindings, permissions and expiry in the controller. The controller displays a single-use claim code. A recipient redeems it with `POST /exchange/credentials` and the code in a bearer header. Generate the secret at redemption. Return it once over HTTPS with `Cache-Control: no-store`. Store its fingerprint only.
6. Rotation replaces the old credential atomically when the new one is claimed. A cancelled or expired claim leaves the original unchanged. Use immediate revocation for suspected compromise. Revocation is terminal. Disablement is reversible.

Bind each exchange code to one purpose and actor or intended grant. Store its fingerprint only. Rate-limit attempts and prevent replay under concurrent requests. At redemption, recheck bot, credential and policy revisions in the same transaction that consumes the claim. Reject stale claims after suspension, revocation, token replacement, a policy change or a competing rotation.

The issuing owner can also use a [private Telegram Mini App](./deploy/controller.md#private-mini-app) for enrollment, token replacement, issuance, rotation, webhook setup, relay intake and relay diagnostics. GET serves only a form at a nonsecret exchange reference. POST requires the configured HTTPS origin and [signed Telegram launch data](https://core.telegram.org/bots/webapps#validating-data-received-via-the-mini-app) less than five minutes old. Match the verified Telegram user to the issuing owner and enforce the original exchange purpose, deadline and single-use transaction across both transports. Keep approval in the controller. A diagnostic check can send a real test only after a separate controller confirmation. Never persist launch data or returned credentials in browser storage.

The [interactive tools](./deploy/controller.md#tools-on-the-current-menu) use the same signed launch validation. Bind each session to the current private menu, actor, role, membership revision, scope and five-minute deadline. Allow scoped readers to filter Activity and simulate requests without sending. Only owners can review and save a changed policy. Accept a one-use review reference at confirmation and recheck target revisions before committing.

Treat codes as temporary bearer secrets. Keep them out of URLs and callback data. Never send durable credentials in chat. Losing the one-time response requires a new issuance or rotation.

## 3. AI system requirements

The service uses no AI models. It makes access decisions using explicit policies and deterministic validation.

## 4. Technical specifications

### Architecture

Deploy one Bun process with one SQLite database on local persistent storage. Use TypeScript in strict mode, Effect v4 for services and runtime management, and grammY for controller interactions.

```text
Helper -> Caddy -> HTTP gateway ---------+
                                         |
                                Shared application services -> Telegram Bot API
                                         |               |
Admin <-> Telegram <-> Controller -------+             SQLite
```

| Source directory | Responsibility |
| --- | --- |
| `src/cli` | Use Effect CLI, hidden prompts and an injectable HTTP client for enrollment, claims and checks. |
| `src/gateway` | Use Effect HttpRouter and BunHttpServer for routing, request decoding and error mapping. |
| `src/controller` | Use grammY and @grammyjs/menu for private updates, navigation and confirmation flows. |
| `src/services` | Share registration, authentication, permissions, limits, issuance, statistics and audit operations. |
| `src/telegram` | Use Effect HttpClient for verified enrollment and authorized Bot API calls. |
| `src/inbound` | Authenticate Telegram webhooks, bind callbacks, isolate inboxes, sign deliveries and enforce endpoint restrictions. |
| `src/security` | Generate credentials, calculate fingerprints, encrypt and decrypt tokens, and enforce redaction. |
| `src/database` | Use @effect/sql-sqlite-bun and SqliteMigrator for transactions, migrations and queries. |

Build one Effect service graph with `Context.Service` and `Layer`. Decode configuration and boundary inputs with Effect Config and Schema. Bridge grammY handlers into the shared runtime. Scope HTTP, polling, database access and cleanup jobs to the application lifetime. Use typed failures for denials, rate limits, storage faults, Telegram errors and unknown delivery outcomes. Keep platform-specific adapters separate from authorization logic.

### Data model

Use versioned migrations, foreign keys, parameterized queries and SQLite WAL mode. Keep timestamps in UTC. Store Telegram IDs losslessly. Keep the write transaction for a state change and its audit record together. Avoid holding transactions across Telegram calls or file uploads.

| Data | Persisted state and invariants |
| --- | --- |
| Bots | Internal ID, unique active Telegram ID, username for display, mode, relay authentication policy, status, token fingerprint, revision and timestamps. Only managed rows hold encrypted token material. |
| Credentials | ID, label, kind, unique fingerprint, status, expiry, last use and revision. Disabled, revoked and expired grants never authorize. |
| Bindings | A relay key references approved relay token revisions. Each virtual token references one managed bot identity. Enforce kind and cardinality on writes. |
| Policies | Bot and credential method grants, destination mode, allowed chat IDs, limits and optional expiry. Use explicit inheritance. |
| Exchanges | Purpose, one-time code fingerprint, pending candidate or grant, actor, expiry and consumption state. |
| Request activity | Request ID, UTC time, internal bot and credential IDs when known, method, outcome, status, duration and sanitized error category. |
| Audit history | Numeric admin ID, action, target IDs, timestamp and nonsecret policy changes. No reversible secrets or raw payloads. |
| Deliveries | Keyed caller and request fingerprints, deadlines, receipt state, attempts and encrypted jobs or replies. |
| Message ownership | Bot, sender, token revision, keyed chat fingerprint, message and topic IDs and UTC send time. |
| Callbacks | Per-bot intake fingerprints, channel settings, encrypted endpoints and keys, keyed handles, encrypted action data and events, retry state, scoped sequences and replay fingerprints. |
| Subscriptions | Per-owner preferences, revision and notice markers for scheduled reports and alerts. |
| Limits | Store per-bot and per-credential limits with their revisioned policies. Deployment secrets and service-wide defaults stay outside SQLite. |

### Security and privacy

- Generate high-entropy credentials with a cryptographic random source. Use a Telegram-compatible numeric prefix and random URL-safe suffix for virtual tokens. Client libraries must accept them without patching.
- Use HMAC-SHA-256 with distinct purpose labels for lookup fingerprints and constant-time comparisons where applicable. Use separate deployment keys for HMAC and encryption.
- Use authenticated AES-256-GCM encryption from `node:crypto` for managed tokens. Store a fresh nonce, authentication tag, ciphertext and key version. Bind the record identity as associated data. Treat a failed tag check as a hard failure.
- Keep secrets in redacted values until needed. Suppress raw request URLs, query strings, headers, SQL parameters, payloads, filenames, file contents and token fingerprints across Caddy, Bun, grammY, Effect logs, spans and exceptions. Prefer allowlisted metadata. Never use secret-bearing paths as metric labels.
- Construct Telegram API requests only for `https://api.telegram.org/bot<real-token>/<canonical-method>`. Fix the production origin. Do not forward caller authorization, cookies, host or proxy headers. Inject a Telegram double through a test layer.
- Require TLS at the public edge. Keep the Bun listener private. Apply connection, request size and timeout limits before expensive work. Use private, bounded temporary storage. Keep SQLite files and backups inaccessible to public clients.
- Back up the database with a SQLite-consistent snapshot. Protect deployment keys separately. Exercise restore before release. Version encryption keys for re-encryption. Replacing an HMAC key without retaining its prior version requires fresh relay enrollment and credential reissue.

### Deployment and operation

Use Docker Compose with the gateway and Caddy. Mount a persistent local data volume. Terminate HTTPS at Caddy. Expose only the proxy publicly. In separate containers, bind Bun to the internal network interface and publish no Bun host port.

[.env.example](./.env.example) lists the runtime inputs. Require a dedicated controller token, a nonempty comma-separated list of numeric admin IDs, two independent base64-encoded 32-byte keys, the public HTTPS origin, listener settings and a writable database path. Reject invalid configuration before opening the listener. Never echo invalid secret values.

Run migrations before accepting requests. Provide process liveness and storage readiness at `/health/live` and `/health/ready` on the internal network. Report polling failures separately. A transient controller outage must leave existing gateway permissions in force. Stop accepting work on shutdown, stop polling, drain bounded in-flight requests and release scoped resources.

**Initial operating limits** — Administrators can tune the bot and credential limits. The other safeguards are fixed in this version. Telegram applies its own quotas.

| Setting | Initial value |
| --- | --- |
| Exchange code lifetime / pending registration lifetime | 5 minutes / 15 minutes |
| Request body size | 1 MiB for non-multipart / 64 MiB total for multipart |
| Upload capacity | 4 concurrent uploads, 40 parts per request |
| Exchange admission | 60 attempts per minute across the process |
| Upstream deadline | 15 seconds for text and identity, 90 seconds for media |
| Local limits | 120 units per minute per bot, optional additional credential cap, 20 send units per minute per bot and chat |
| Callback buttons | 20,000 per destination, 200,000 total |
| Callback events | 5,000 per destination, 50,000 total, 24-hour lifetime |
| Concurrent polls / webhook workers | 128 / 4 |
| Activity / audit retention | 30 days / 90 days |

Log anonymous failures using sanitized metadata only. Persist authenticated request activity in SQLite. Use process-local rolling windows. Reset counters on restart and document that limitation. Expiry, revocation, permissions and audit records must persist. Bound the number of simultaneous uploads and prune expired exchanges, abandoned temporary files and old activity.

## 5. Risks and roadmap

| Risk | Required safeguard and evidence |
| --- | --- |
| Credentials in URL paths | Test synthetic canaries through normal requests, failures and the reverse proxy. Inspect exported telemetry. |
| A caller bypasses a chat restriction | Test duplicate fields, alternate sender parameters, chat aliases and multipart permutations. Verify zero outbound calls. |
| Two callers affect the same bot | Exercise simultaneous requests, revocation, per-key isolation and shared bot limits. |
| Telegram accepts a send before a timeout | Simulate a dropped response. Verify one attempt and an unknown outcome. |
| SDK assumptions or adapter upgrades break compatibility | Run both client suites against the same local double. Upgrade pinned Effect packages together. |
| SQLite volume or key loss | Test restart, migration, restore and invalid key handling. Fail closed when authorization state is unavailable. |

The local suites cover gateway routing, controller actions, media, persistence and both clients. Verify actual Telegram delivery with a private pilot before opening access. The [implementation checklist](./CHECKLIST.md) contains the release gates.

### Trust limitation for inbound callbacks

Inbound delivery uses ordinary [Telegram callback queries](https://core.telegram.org/bots/api#callbackquery) and requires consumers to trust the gateway to report the user ID and action accurately. This applies to both webhook delivery and long polling.

A gateway signature can authenticate a delivery to the consumer. It cannot prove that Telegram originated the event or that the gateway preserved it. A compromised gateway could change the reported user ID or fabricate a click.

Consumers remain responsible for authorizing actions and rejecting duplicate events. If an operation requires independent proof of user intent, a forwarded callback alone is insufficient. Mini App verification and passkey confirmation are deferred.

## 6. Post-pilot contract · v1.3.0 through v1.5.0

Sections 1–5 preserve the v1.2 baseline. The changes here supersede conflicting baseline rules. The [roadmap](HANDOFF.md) sets the scope. New live verification is outstanding.

### Administration

Use the [controller brief](CONTROLLER-UX.md) and [screen specification](deploy/controller-design.md). Keep five-minute private menus. Show saved changes separately from drafts. Verify and approve each bot before configuring its empty destination list. Require a separate grant confirmation and one-use redemption. Apply presets as reviewed snapshots only. Editing a reusable preset never changes existing grants. Show policy intersections for every binding.

Environment roles remain authoritative and immutable in Telegram. At least one deployment owner is mandatory even with additional SQLite owners. A conflicting environment assignment retires the editable assignment on startup. Revisions survive removal. Changing an editable role invalidates its old menus, owner notices and outstanding exchanges. Removing a member never revokes consumer access. A scoped operator sees selected bots, their activity and only credentials with every binding in scope. Hide global audit and reports for scoped operators. Recheck containment in the write transaction. Viewers retain global read-only inventory. All grants are owner initiated.

### Operations

Use UTC midnight for Home counters. Count accepted send requests once, including albums. Separate denials, upstream rejections or failures, and uncertain outcomes. Link incidents to sanitized logs by reference. Keep private alerts opt-in, grouped by severity and category, with configurable UTC quiet hours. Critical failures may bypass quiet hours. Show unavailable diagnostic evidence explicitly. Verify relay tokens via a five-minute, purpose-bound exchange. Require a separate review before any test send and preserve live inboxes and webhooks.

Immediate rotation stays the default. Planned overlap shares the credential identity, policy and limits until the deadline. Immediate revocation must cover both versions. Emergency lockdown must preserve owner recovery. Persist rolling windows across restart. Keep operational metrics private. Use separate backup keys and reconcile restored state offline before dispatch.

### Integrations and network policy

Ship the language-independent skill, validated HTTP contract and synthetic examples together. Add optional managed text scheduling, inspection and cancellation with dispatch-time checks. Batch helpers must isolate results and reuse stable per-item idempotency keys. Authorize lifecycle changes before editing the original message. Simulated events must be distinguishable from production events.

Enforce independent IPv4 and IPv6 host or CIDR lists at bot and credential level. Absence disables that level. An enabled empty list denies all. Require both applicable levels to match. Use the socket peer by default. Trust forwarding information only through an explicitly configured chain of trusted proxies. Recheck open polls and queued work against the original client address. Never include addresses in activity or telemetry. Keep owner-only changes revisioned and audited.

### Implementation choices and limits

- [Membership and setup](./deploy/controller.md) use SQLite for editable members. Deployment roles are immutable. Unsaved draft fields expire with the five-minute menu. Resume from committed steps after restart. A scoped operator can act only on selected bots and fully covered credentials.
- [Diagnostics](./deploy/diagnostics.md) uses the approved token temporarily for relay checks. Diagnostic sends require explicit owner review and consume quota. Test grants with IP, topic or template restrictions from the consumer. Use the existing callback channel and observe acknowledgements without consuming the inbox.
- [Rotation and recovery](./deploy/reliability.md) cap overlap at seven days. The two versions share identity and limits. Idempotency receipts and queued jobs stay bound to the exact submitted version. SQLite retains rolling reservations across restart. Encrypted snapshots and protected metrics require explicit configuration.
- [Scheduled delivery](./deploy/delivery.md#schedule-and-cancel) permits delays up to 30 days. Inspection and cancellation use the original request and idempotency key. [Batch and incident commands](./deploy/developer.md) keep durable consumer-side receipts. The [OpenAPI contract](./openapi.json) covers the HTTP surface.
- [Network policies](./deploy/networks.md) permit up to 64 entries per list and eight explicitly ordered trusted hops. Saved permission presets exclude addresses and destinations. Reapplying a revision always requires review.
