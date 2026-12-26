# Implementation checklist

[The specification](./SPEC.md) defines the release contract. Work through the phases in order. Check an item once the described behavior and its test pass. Use synthetic secrets and a local Telegram double for automated checks. Keep live delivery separate from the default test suite.

## 0. Repository scaffold

- [x] Create a standalone Git repository on `main`.
- [x] Pin Bun, strict TypeScript, Effect v4, the Bun HTTP and SQLite adapters, grammY and its menu plugin. Include the Bun lockfile.
- [x] Create the source directories, blank configuration template, ignore rules, contributor guidance and offline test harness.
- [x] Verify that TypeScript passes, in-memory SQLite responds and the HTTP and menu adapters load without opening sockets.
- [x] Record the [client contract](./SPEC.md#client-contract), controller flows, storage rules, deployment assumptions and acceptance checks.

## 1. Runtime, storage and secrets

- [ ] Build the shared Effect runtime. Validate all [.env.example](./.env.example) settings. Prove that invalid, identical or missing keys prevent startup without revealing input.
- [ ] Configure structured logging and tracing before initializing integrations. Verify that intentionally failing configuration and SQL operations emit sanitized metadata only.
- [ ] Add ordered migrations for the [data model](./SPEC.md#data-model). Enable SQLite WAL and foreign keys. Test a new database, a second startup and an upgrade from a fixture.
- [ ] Implement domain records and repositories. Enforce unique fingerprints, bot registration modes, binding cardinality and revision checks in transactions.
- [ ] Implement token generation, HMAC lookup and authenticated managed-token storage. Test distinct purposes, unique nonces, wrong keys, swapped rows and altered ciphertext.
- [ ] Confirm database snapshots contain no plaintext bot token, relay key, virtual token or claim code. Test rollback when an audit write fails.
- [ ] Add an injectable clock, isolated temporary databases and a Telegram double that records sanitized call counts, parameters and outcomes.

## 2. Authentication and policy

- [ ] Register verified bot candidates in tests. Require approval for the exact relay fingerprint. Reject controller registration and duplicate active Telegram identities.
- [ ] Implement token-only relay. Reject unknown, replaced and suspended tokens without contacting Telegram.
- [ ] Implement keyed relay with a path key or bearer header. Reject no key, the wrong binding, duplicate keys, conflicting sources and a key supplied in token-only mode.
- [ ] Bind a relay key to two approved registrations. Confirm the same key cannot reach a third. Confirm a replacement relay token requires new approval and explicit rebinding.
- [ ] Issue Telegram-shaped virtual tokens for managed bots. Reject raw managed credentials, wrong-mode keys and revoked virtual tokens. Keep unrelated callers working.
- [ ] Intersect method and destination grants. Test inheritance, an empty allowlist, an explicit any-chat choice and subsequent narrowing of bot permissions.
- [ ] Check expiry at the exact boundary with the test clock. Verify disable, re-enable, permanent revocation and concurrent rotation across restarts.
- [ ] Implement atomic bot, credential and chat limits. Test concurrent requests, album costs, window rollover, local 429 responses and the documented restart behavior.

## 3. Text gateway and Telegram compatibility

- [ ] Wire BunHttpServer and HttpRouter to the [client paths](./SPEC.md#client-contract). Test GET, POST, case-insensitive methods, malformed paths and unsupported verbs.
- [ ] Decode query strings, JSON and URL-encoded forms before dispatch. Test duplicate JSON keys, repeated parameters, query/body collisions, invalid structured values and excessive sizes.
- [ ] Authenticate `getMe` for SDK startup. Add `sendMessage` with approved destinations, formatting and silent delivery. Preserve Unicode text and exact signed chat IDs.
- [ ] Reject forbidden usernames, inline targets, cross-chat replies, paid sends, alternate sender options and unlisted methods. Assert zero upstream calls for every refusal.
- [ ] Support opt-in chat-based `editMessageText`. Deny it by default. Test missing message IDs and unauthorized chats.
- [ ] Build outbound requests using only the fixed Telegram origin and authorized parameters. Test redirect rejection and removal of client authorization, cookie, host and proxy headers.
- [ ] Preserve Telegram success responses, errors and flood limits. Check every [local failure mapping](./SPEC.md#responses-and-failures), response headers and generated request IDs.
- [ ] Simulate a dropped response after upstream acceptance. Assert one attempt, no resend and an unknown delivery outcome.

## 4. Telegram administration and enrollment

- [ ] Run one dedicated grammY controller through long polling. Bridge callbacks into the shared Effect runtime. Test startup, interruption and restart without duplicate pollers.
- [ ] Authorize every command, text step and callback by numeric user ID and private chat. Test unauthorized users, group chats, stale buttons and replayed confirmations.
- [ ] Build [Home and the management views](./SPEC.md#controller-experience) with inline menus, pagination, Back, Cancel and destructive-action confirmation.
- [ ] Implement the [single-use exchange](./SPEC.md#secret-enrollment-and-issuance). Authenticate a code before `getMe`. Test wrong purpose, expiry, denied registrations, concurrent redemption and loss of the one-time response.
- [ ] Validate the full token before building the enrollment URL. Test malformed IDs, whitespace, encoded separators and query delimiters. Confirm zero Telegram calls.
- [ ] Race a pending claim against revocation, suspension, policy changes, token replacement and another rotation. Confirm each stale claim fails atomically.
- [ ] Present verified bot identities for approval. Keep pending registrations inactive. Verify token replacement behaves differently for relay and managed registrations.
- [ ] Implement issue, inspect, rotate, disable, re-enable and revoke actions. Verify durable credentials never enter chat text, callback data or audit events.
- [ ] Add effective permissions, expiry and rate editing. Show the impact of widening access. Confirm a change affects the next authorization decision.
- [ ] Add activity, counts, last use and audit history. Show an unknown delivery distinctly from a Telegram rejection. Verify pagination and persistence.

## 5. Media and resource limits

- [ ] Implement `sendPhoto`, `sendDocument` and `sendMediaGroup`. Test Telegram file IDs, HTTPS URLs, multipart files, captions and mixed album references.
- [ ] Validate all fields and attachments before dispatch. Reject duplicate part names, missing references, unused uploads and a forbidden `chat_id` after a file part.
- [ ] Enforce total byte, part and concurrency limits even without a declared body length. Confirm only Telegram fetches media URLs.
- [ ] Recheck permissions after slow uploads. Revoke a credential mid-upload and verify no dispatch.
- [ ] Test cleanup on success, malformed input, refusal, cancellation, timeout and process restart. Verify private temporary storage returns to baseline.

## 6. Deployment, resilience and privacy

- [ ] Add a Bun container, Docker Compose service, persistent SQLite volume and Caddy HTTPS configuration. Keep the app port and health endpoints private.
- [ ] Add liveness, readiness, bounded shutdown and cleanup schedules. Confirm polling disruption does not weaken permissions or interrupt authorized sends.
- [ ] Verify activity retention, exchange expiry and cleanup of abandoned files without removing active requests or durable audit data early.
- [ ] Run a canary-secret scan over application logs, controller exceptions, traces, Caddy error and access logs, test output and backup contents. Exercise successes and failures.
- [ ] Restore a consistent database snapshot and keys into an isolated deployment. Test service restart, migration failure, key replacement and denial when storage is unavailable.
- [ ] Document setup, controller bootstrap, enrollment, both SDK configurations, key rotation, backup, restore, shutdown and incident response.

## 7. Release gates

Run each SDK case against the same local Telegram double. For every mode exercise `getMe`, `sendMessage`, a multipart document, a Telegram 429 and a denial. Confirm the correct token reaches the double without recording it in the test report.

| Client mode | grammY | python-telegram-bot |
| --- | --- | --- |
| Token-only relay | Pending | Pending |
| Keyed relay with path prefix | Pending | Pending |
| Keyed relay with bearer header using a client transport hook | Pending | Pending |
| Managed virtual token | Pending | Pending |

- [ ] Pass the SDK matrix. Document any client-specific URL or header configuration.
- [ ] Demonstrate all [release criteria](./SPEC.md#release-criteria) on a fresh checkout with a frozen lockfile. Confirm default tests require no live credentials.
- [ ] Rehearse approval, a restricted send, denial, rotation, revocation and recovery through the controller against an isolated deployment.
- [ ] Run a separate authorized live pilot with disposable bots and a private test chat. Verify returned message IDs and actual delivery. Record outcomes without retaining credentials.
- [ ] Review the proposed operational defaults with pilot results. Record any intentional compatibility limits before release.
