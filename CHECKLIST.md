# Implementation checklist

[The specification](./SPEC.md) defines the release contract. The local gates, [live Telegram pilot](./deploy/pilot.md#live-pilot-record-26-december-2026) and operational review passed. Automated tests use synthetic credentials and a local Telegram double.

## 0. Repository scaffold

- [x] Create a standalone Git repository on `main`.
- [x] Pin Bun, strict TypeScript, Effect v4, the Bun HTTP and SQLite adapters, grammY and its menu plugin. Include the Bun lockfile.
- [x] Create the source directories, blank configuration template, ignore rules, contributor guidance and offline test harness.
- [x] Verify that TypeScript passes, in-memory SQLite responds and the HTTP and menu adapters load without opening sockets.
- [x] Record the [client contract](./SPEC.md#client-contract), controller flows, storage rules, deployment assumptions and acceptance checks.

## 1. Runtime, storage and secrets

- [x] Build the shared Effect runtime. Validate all [.env.example](./.env.example) settings. Prove that invalid, identical or missing keys prevent startup without revealing input.
- [x] Configure structured logging and tracing before initializing integrations. Verify that intentionally failing configuration and SQL operations emit sanitized metadata only.
- [x] Add ordered migrations for the [data model](./SPEC.md#data-model). Enable SQLite WAL and foreign keys. Test a new database, a second startup and an upgrade from a fixture.
- [x] Implement domain records and repositories. Enforce unique fingerprints, bot registration modes, binding cardinality and revision checks in transactions.
- [x] Implement token generation, HMAC lookup and authenticated managed-token storage. Test distinct purposes, unique nonces, wrong keys, swapped rows and altered ciphertext.
- [x] Confirm database snapshots contain no plaintext bot token, relay key, virtual token or claim code. Test rollback when an audit write fails.
- [x] Add an injectable clock, isolated temporary databases and a Telegram double that records sanitized call counts, parameters and outcomes.

## 2. Authentication and policy

- [x] Register verified bot candidates in tests. Require approval for the exact relay fingerprint. Reject controller registration and duplicate active Telegram identities.
- [x] Implement token-only relay. Reject unknown, replaced and suspended tokens without contacting Telegram.
- [x] Implement keyed relay with a path key or bearer header. Reject no key, the wrong binding, duplicate keys, conflicting sources and a key supplied in token-only mode.
- [x] Bind a relay key to two approved registrations. Confirm the same key cannot reach a third. Confirm a replacement relay token requires new approval and explicit rebinding.
- [x] Issue Telegram-shaped virtual tokens for managed bots. Reject raw managed credentials, wrong-mode keys and revoked virtual tokens. Keep unrelated callers working.
- [x] Intersect method and destination grants. Test inheritance, an empty allowlist, an explicit any-chat choice and subsequent narrowing of bot permissions.
- [x] Check expiry at the exact boundary with the test clock. Verify disable, re-enable, permanent revocation and concurrent rotation across restarts.
- [x] Implement atomic bot, credential and chat limits. Test concurrent requests, album costs, window rollover, local 429 responses and the documented restart behavior.

## 3. Text gateway and Telegram compatibility

- [x] Wire BunHttpServer and HttpRouter to the [client paths](./SPEC.md#client-contract). Test GET, POST, case-insensitive methods, malformed paths and unsupported verbs.
- [x] Decode query strings, JSON and URL-encoded forms before dispatch. Test duplicate JSON keys, repeated parameters, query/body collisions, invalid structured values and excessive sizes.
- [x] Authenticate `getMe` for client startup. Add `sendMessage` with approved destinations, formatting and silent delivery. Preserve Unicode text and exact signed chat IDs.
- [x] Reject forbidden usernames, inline targets, cross-chat replies, paid sends, alternate sender options and unlisted methods. Assert zero upstream calls for every refusal.
- [x] Support opt-in chat-based `editMessageText`. Deny it by default. Test missing message IDs and unauthorized chats.
- [x] Build outbound requests using only the fixed Telegram origin and authorized parameters. Test redirect rejection and removal of client authorization, cookie, host and proxy headers.
- [x] Preserve Telegram success responses, errors and flood limits. Check every [local failure mapping](./SPEC.md#responses-and-failures), response headers and generated request IDs.
- [x] Simulate a dropped response after upstream acceptance. Assert one attempt, no resend and an unknown delivery outcome.

## 4. Telegram administration and enrollment

- [x] Verify private widgets, stale actions, keyboard fallback, draft preservation, usage charts, quick limits, expiry and callback selection with the local Telegram double.

- [x] Run one dedicated grammY controller through long polling. Bridge callbacks into the shared Effect runtime. Test startup, interruption and restart without duplicate pollers.
- [x] Authorize every command, text step and callback by numeric user ID and private chat. Test unauthorized users, group chats, stale buttons and replayed confirmations.
- [x] Build [Home and the management views](./SPEC.md#controller-experience) with inline menus, pagination, Back, Cancel and destructive-action confirmation.
- [x] Implement the [single-use exchange](./SPEC.md#secret-enrollment-and-issuance). Authenticate a code before `getMe`. Test wrong purpose, expiry, denied registrations, concurrent redemption and loss of the one-time response.
- [x] Validate the full token before building the enrollment URL. Test malformed IDs, whitespace, encoded separators and query delimiters. Confirm zero Telegram calls.
- [x] Race a pending claim against revocation, suspension, policy changes, token replacement and another rotation. Confirm each stale claim fails atomically.
- [x] Present verified bot identities for approval. Keep pending registrations inactive. Verify token replacement behaves differently for relay and managed registrations.
- [x] Implement issue, inspect, rotate, disable, re-enable and revoke actions. Verify durable credentials never enter chat text, callback data or audit events.
- [x] Add effective permissions, expiry and rate editing. Show the impact of widening access. Confirm a change affects the next authorization decision.
- [x] Add activity, counts, last use and audit history. Show an unknown delivery distinctly from a Telegram rejection. Verify pagination and persistence.

## 5. Media and resource limits

- [x] Implement `sendPhoto`, `sendDocument` and `sendMediaGroup`. Test Telegram file IDs, HTTPS URLs, multipart files, captions and mixed album references.
- [x] Validate all fields and attachments before dispatch. Reject duplicate part names, missing references, unused uploads and a forbidden `chat_id` after a file part.
- [x] Enforce total byte, part and concurrency limits even without a declared body length. Confirm only Telegram fetches media URLs.
- [x] Recheck permissions after slow uploads. Revoke a credential mid-upload and verify no dispatch.
- [x] Test cleanup on success, malformed input, refusal, cancellation, timeout and process restart. Verify private temporary storage returns to baseline.

## 6. Deployment, resilience and privacy

- [x] Add a Bun container, Docker Compose service, persistent SQLite volume and Caddy HTTPS configuration. Keep the app port and health endpoints private.
- [x] Add liveness, readiness, bounded shutdown and cleanup schedules. Confirm polling disruption does not weaken permissions or interrupt authorized sends.
- [x] Verify activity retention, exchange expiry and cleanup of abandoned files without removing active requests or durable audit data early.
- [x] Run a canary-secret scan over application logs, controller exceptions, traces, Caddy error and access logs, test output and backup contents. Exercise successes and failures.
- [x] Restore a consistent database snapshot and keys into an isolated deployment. Test service restart, migration failure, key replacement and denial when storage is unavailable.
- [x] Document setup, controller bootstrap, enrollment, both client configurations, key rotation, backup, restore, shutdown and incident response.

## 7. Administration, permissions and delivery

- [x] Exercise the [Bun CLI](./README.md#use-the-bun-cli) against the local gateway. Cover enrollment, exclusive claim output, failed-then-corrected claims, virtual tokens and keyed relays. Check that command output contains no credentials.
- [x] Verify the [three roles](./deploy/controller.md#assign-roles) at both the controller and registry. Reject overlapping IDs, unauthorized grants and buttons issued under a previous role.
- [x] Select destinations via Telegram's private keyboard and keep manual ID entry. Verify stale selections cannot change a grant.
- [x] Create a Telegram-managed bot through an owner prompt. Confirm the verified identity and require approval. Reject mismatched identities, stale prompts and unsolicited updates.
- [x] Enforce [topic, attachment, size and formatting restrictions](./deploy/policies.md#content-rules) after payload validation. Test nested fields, combined uploads and unverifiable media references.
- [x] Restrict callers to named templates. Test literal variable substitution, parameter smuggling, changed definitions, audit redaction and queued dispatch.
- [x] Run the simulator for credentials and token-only relays. Verify no network dispatch, activity entry or quota charge.
- [x] Bind text edits to a successful send. Verify identity, numeric chat, message, topic, expiration, relay replacement and loss of ownership storage.
- [x] Check synchronous idempotency with parallel callers, secret rotation, expired results, uncertain delivery and regenerated grammY multipart identifiers.
- [x] Test [opt-in queued delivery](./deploy/delivery.md#queue-a-managed-text-notification), lookup-only receipts, encrypted payloads, capacity limits, flood retries, revocation, restart and interruption. Rehearse offline snapshot reconciliation.
- [x] Verify daily and weekly UTC reporting, private subscriptions, expiry reminders, incident thresholds, deduplication and a rolling cooldown across quarter-hour boundaries.
- [x] Migrate an existing database with activity records. Run the production image as a non-root user with networking disabled. Confirm private readiness, an unauthorized request, clean logs and graceful shutdown.

## 8. Interactive notifications

- [x] Verify that activation requires a private owner confirmation. Refuse unrelated webhooks. Test one-use relay setup codes, controller identity changes, token replacement, ambiguous responses and restart without registration changes.
- [x] Test callback keyboards for text, photos and documents. Verify byte limits, duplicate fields, unsupported button actions, template restrictions, opaque handles, original response restoration and removal of unrelated keyboards.
- [x] Bind routing to bot, sender, chat and message. Verify expiry, numeric user restrictions, simultaneous presses, single-use consumption, replay rejection and endpoint replacement.
- [x] Test isolated polling with grammY and Fetch. Check offsets, timeout, concurrent polls, policy changes, revoked access during a wait, claim ownership, automatic acknowledgement and duplicate delivery during a pending answer.
- [x] Enforce message ownership for text and media edits. Block competing edits. Keep previous callbacks inactive after an ambiguous outcome or a failed write.
- [x] Validate signed delivery over public HTTPS. Test DNS restrictions and rebinding, TLS hostname checks, redirects, signature tampering, timestamp tolerance, one-time endpoint setup, bounded concurrency, interrupted work, retry exhaustion and owner recovery.
- [x] Verify that button data, endpoint secrets and event bodies remain encrypted at rest. Check controller, CLI and gateway logs with synthetic canaries. Verify stale setup codes fail and signing keys go only to new files.
- [x] Rehearse restored queue reconciliation on a version 6 SQLite snapshot. Confirm inactive Telegram intake, cleared destinations and no dispatch of previously queued sends.
- [x] Run the non-root image with networking disabled and a read-only root. Verify migrations, readiness, denied requests, sanitized logs and the shutdown marker. Check the new Caddy routes on an isolated network.

## 9. Release gates

Each client used a local Telegram double for `getMe`, `sendMessage`, a multipart document, a Telegram 429 and a local denial. The double checked the outgoing bot token without printing it.

- A clean checkout passed `bun install --frozen-lockfile` and `bun run check` with Bun 1.4.3. This covers strict TypeScript and 183 tests across 31 files, including the grammY 1.48.1 cases. The standalone CLI build also passed.
- The same command exercises the independent Bun Fetch client in all four configurations.
- An isolated Docker rehearsal covered Caddy TLS, private health endpoints, secret handling in proxy failures and a SQLite snapshot and restore. The [operator guide](./deploy/README.md) gives the commands.

| Client mode | grammY | Bun Fetch |
| --- | --- | --- |
| Token-only relay | Passed | Passed |
| Keyed relay with path prefix | Passed | Passed |
| Keyed relay with bearer header using a client transport hook | Passed | Passed |
| Managed virtual token | Passed | Passed |

- [x] Pass the client matrix. Document any client-specific URL or header configuration.
- [x] Demonstrate all [release criteria](./SPEC.md#release-criteria) on a fresh checkout with a frozen lockfile. Confirm default tests require no live credentials.
- [x] Rehearse approval, a restricted send, denial, rotation, revocation and recovery through the controller against an isolated deployment.
- [x] Run a separate authorized live pilot with disposable bots and a private test chat. Verify returned message IDs, actual delivery, the native keyboards and private owner notices. Confirm button intake, both delivery modes, a custom answer and disconnection using a disposable notification bot. Record outcomes without retaining credentials.
- [x] Verify the private management keyboard after pairing. Confirm **Settings** and **‹ Back** with the disposable controller.
- [x] Review the operational defaults with pilot results. Record any intentional compatibility limits before release.

## 10. Post-pilot implementation

The gates above record v1.2 only. Track new evidence separately.

- [x] v1.3.0 · Record the screen design and run the [controller scenarios](CONTROLLER-UX.md#acceptance-checklist-for-the-implementation). Exercise bootstrap precedence, immediate session invalidation, operator scope and shared keys.
- [x] v1.3.1 · Verify diagnostics, explicit test consent, temporary relay exchange, correlation, privacy, grouping and quiet hours.
- [x] v1.3.2 · Verify rotation deadlines, revocation, queued work, lockdown and recovery, snapshot restore, counter restart and private metrics.
- [x] v1.4.0 · Validate the OpenAPI contract and run CI notification examples with a local double, including denials, untrusted text and redaction.
- [x] v1.4.1 · Check synthetic webhooks, scheduling, cancellation, lifecycle edits and partial batch retries.
- [x] v1.5.0 · Exercise IPv4 and IPv6 intersections, proxy spoofing, queue and poll rechecks, and preset history with explicit expansion review.
- [x] Run the complete offline check. Record remaining deployment and live Telegram checks independently.

### Post-pilot evidence · 26 December 2026

A clean export of commit `2795628` passed `bun install --frozen-lockfile`, `bun run check` (strict TypeScript and 228 tests across 38 files), `bun run build:cli` and `./dist/tng simulate` with Bun 1.4.3. All Telegram tests used a local double and synthetic credentials. The simulation exercised the loopback receiver without real callbacks.

| Scope | Offline evidence |
| --- | --- |
| v1.3.0 | [Controller scenarios](deploy/controller-design.md#acceptance-evidence), [role and membership changes](tests/access-control.test.ts), [restart recovery](tests/registry-storage.test.ts) |
| v1.3.1 | [Consent, relay binding, click delivery and acknowledgement](tests/callback-http.test.ts), [incident links](tests/controller.test.ts), [filtering and cooldowns](tests/operations.test.ts) |
| v1.3.2 | [Overlap, lockdown and scraping](tests/reliability.test.ts), [persistent windows](tests/limits.test.ts), [encrypted restoration](tests/backup.test.ts), [manual restoration](tests/manual-restore.test.ts) |
| v1.4.0 | [Generated OpenAPI validation and CI example runs](tests/developer-contract.test.ts) |
| v1.4.1 | [Scheduling and cancellation](tests/scheduling.test.ts), [batch retries, lifecycle transitions and simulation](tests/cli.test.ts) |
| v1.5.0 | [Proxy chains, address families, queued work](tests/access-control.test.ts), [open poll invalidation](tests/callback-http.test.ts), [preset history and persistence](tests/controller-presets.test.ts) |

### Controller Mini App

- [x] Verify private claim and enrollment buttons, monospaced curl fallback and navigation to a single bound credential with the [controller double](tests/controller.test.ts).
- [x] Verify owner and purpose binding, forged and expired launches, exchange expiry, pending approval, replay rejection and competing Mini App and bearer redemptions with [synthetic exchanges](tests/miniapp.test.ts).
- [x] Run `bun run check` (231 tests in 39 files), validate the Caddyfile and smoke-test both forms in headless Firefox with synthetic launch data and a local response double.
- [x] Verify [webhook setup, relay intake and diagnostics](tests/miniapp-exchanges.test.ts), [reviewed policy changes](tests/miniapp-permissions.test.ts), [scoped activity and simulation](tests/miniapp-explore.test.ts) and signed session invalidation from the controller. The integrated offline check passed 246 tests in 43 files. Headless Firefox exercised all eight routes with synthetic data. Caddy configuration validation passed.
- [ ] Check the native Telegram webview, clipboard and return to the controller on a disposable HTTPS deployment. Include a rotated credential and a replacement bot token.

### Rich messages

- [x] Verify `sendRichMessage` with grammY in all four credential configurations, [nested blocks, local denials and multipart retries](tests/rich-message.test.ts), content policies and keyboard ownership. Check HTTPS-only media, ordinary links, legacy policy decoding, template-only grants, OpenAPI validation and snapshot recovery.

### Guided controller setup

- [x] Use a local Telegram double and SQLite to verify first launch, secure enrollment with another pending submission, named user and group selection, Back, permission review and app key redemption with duplicate app names.
- [x] Verify that cancellation sends nothing, confirmation sends one test, replay sends nothing, pausing an app blocks an already reviewed test, and navigation cannot extend a five-minute exchange.
- [ ] Verify the four-step flow, native selection keyboards, secure form handoff and dashboard in a private Telegram client.

### Before deploying these changes

- [ ] Rehearse the updated image and Caddy configuration in an isolated Docker deployment. Test the actual proxy chain from allowed and denied clients, plus a forged forwarding header. Docker was unavailable during this pass.
- [ ] Run a fresh authorized [Telegram pilot](deploy/pilot.md) with disposable bots. Verify the new native user picker, menu navigation, posting checks and confirmed test notifications in real Telegram.
- [ ] Verify hosted CI configuration and secret visibility before using the example jobs in a real deployment pipeline. Only their local commands were exercised.
