# Telegram Notification Gateway · Agent handoff

**Implementation status** — The six roadmap milestones are implemented locally. Start with the [post-pilot checklist](./CHECKLIST.md#10-post-pilot-implementation) for verification and remaining deployment checks. The release labels below identify scope. No new release or live pilot is implied.

| Area | Implementation guide |
| --- | --- |
| Telegram administration | [Controller screens and acceptance](./deploy/controller-design.md), [owner guide](./deploy/controller.md), [presets](./deploy/policies.md) |
| Operations | [Diagnostics](./deploy/diagnostics.md), [recovery and monitoring](./deploy/reliability.md) |
| Integrations | [Agent skill](./skills/telegram-notification-gateway/SKILL.md), [OpenAPI](./openapi.json), [consumer tools](./deploy/developer.md) |
| Access and delivery | [Network rules](./deploy/networks.md), [scheduling and cancellation](./deploy/delivery.md#schedule-and-cancel) |

## Where the project stands

At commit `8fe23f2`, v1.2 passed 183 offline tests and 24 checks in an authorized Telegram pilot. The first pilot consumed the private pairing command before the controller could render its keyboard. A follow-up fix and a separate live test verified Home → Settings → Back. Both sessions ended. The [pilot record](./deploy/pilot.md#live-pilot-record-26-december-2026) explains what was tested and what remains outside that evidence.

The [specification](./SPEC.md) preserves the v1.2 baseline and adds the post-pilot contract. The original roadmap below records design intent and the owner's preferences. Encryption key rotation, anomaly detection, dual approval and independent verification of callback intent remain separate proposals.

## Product decisions to carry forward

- Keep administration inside private Telegram chats. Keep access owner-initiated. Exclude a web panel and self-service access requests.
- Preserve the base-URL-only relay option for explicitly approved bot tokens. Keep keyed relay and managed virtual credentials available. A consumer using a managed bot must never receive the real bot token.
- Surface operational problems in Telegram and structured logs. Give administrators a useful next action and a safe identifier for finding the corresponding logs.
- Prioritize a language-independent AI agent skill. Prefer direct HTTP for simple tasks. Reuse an existing Telegram library when a consumer already has one. Skip a first-party TypeScript SDK and Python tooling.
- Support IP allowlists per bot and per credential, plus permission presets. Start with built-in presets in the controller. Add reusable owner-defined presets later.
- Keep the [callback trust limitation](./SPEC.md#trust-limitation-for-inbound-callbacks) explicit. A gateway signature cannot prove Telegram originated an unmodified event. Consumers must authorize actions and deduplicate deliveries. Independent proof of user intent remains deferred.

## Suggested release sequence

| Release | Focus | Evidence to collect |
| --- | --- | --- |
| v1.3.0 | Controller UX, guided setup, member management, built-in presets | A new owner can configure restricted access, inspect it and recover from mistakes in Telegram. |
| v1.3.1 | Diagnostics, integration tests, alerts and logs | An operator can trace a failed delivery from a Telegram notice to a sanitized log entry. |
| v1.3.2 | Rotation, lockdown, backups, persistent limits and metrics | Test overlap, immediate revocation, restart and recovery under failure. |
| v1.4.0 | Agent skill, OpenAPI and examples | An agent can add a CI notification through HTTP using the repository alone. |
| v1.4.1 | Developer tools and notification workflows | Exercise simulated callbacks, scheduling, edits and partial batch failures. |
| v1.5.0 | Network restrictions and reusable access policies | Verify effective access at both policy levels, including requests behind a proxy. |

### v1.3.0 · Telegram administration

Use the [controller UX brief](./CONTROLLER-UX.md) for proposed screens, examples, decisions and tests. Preserve existing enrollment, approval and secret exchange boundaries. Update the specification and checklist for the selected scope before implementation. Keep prior release evidence identifiable.

### v1.3.1 · Diagnostics and observability

Build on [controller reports and alerts](./deploy/controller.md#reports-and-alerts), [Telegram intake](./deploy/intake.md) and [signed delivery](./deploy/push.md).

- Add **Diagnostics** on a bot or credential. Check Telegram reachability, authentication, destination posting rights, webhook status, pending callbacks, recent failures and last successful delivery. Distinguish unavailable checks from verified failures. Relay checks that need the real token should use a temporary exchange. Preserve the existing relay storage model.
- Offer **Test delivery** with an explicit review of the bot, credential, destination and side effects. Require confirmation before a real send. Exercise the configured path, including a button, polling or signed delivery and acknowledgement where applicable. Never take over a consumer’s polling inbox or replace a live webhook to run a test.
- Link incidents to scoped Activity and sanitized logs using correlation IDs. Extend notification preferences with severity, categories and quiet hours. Define what can bypass quiet hours. Avoid alert floods.

| Event | Telegram | Structured logs |
| --- | --- | --- |
| Bot disconnected | Immediate alert with a diagnostic action | State transition and safe reason |
| Webhook delivery failed | Aggregate repeated failures | Each attempt, outcome and retry decision |
| Credential expiring or rotated | Reminder or owner confirmation | Lifecycle event and audit reference |
| Permission denied | Threshold alert | Each decision with a safe reason |
| Backup failed | Immediate alert | Failure stage and correlation ID |
| Successful notification | Optional daily summary | Request outcome and timing |

Keep token-bearing URLs, bot tokens, exchange codes, signing keys, payloads and attachments out of diagnostics. Verify redaction with synthetic canaries.

### v1.3.2 · Reliability and recovery

- **Graceful rotation.** Allow a configurable overlap for planned credential replacement. Share permissions and quotas across versions. Show recent use of each version. Notify the owner when the replacement is used and retire the previous version at the deadline. Keep immediate revocation for incidents. Specify how queued jobs, idempotency, message ownership and callback access behave during overlap. See [current delivery semantics](./deploy/delivery.md).
- **Emergency lockdown.** Support bot, consumer and gateway scope. Define what stops immediately, what happens to queued work and how an authorized owner recovers. Preserve access to the recovery controls and audit every transition.
- **Automated encrypted backups.** Set retention, test isolated restores and preserve the [restore safeguards](./deploy/README.md#consistent-sqlite-backup) for credentials, queued jobs and callback destinations. Treat backup keys separately from snapshots.
- **Persistent rate limits.** Preserve active windows across restarts. Test concurrency and expiry. The current in-memory counters reset on restart.
- **Protected metrics.** Expose Prometheus-compatible operational counters and latency measurements. Limit label cardinality. Keep the endpoint private and credentials out of labels.

### v1.4.0 · Agent skill and API contract

Use this prompt as the acceptance scenario.

> Update this repository’s CI to notify our Telegram group when a deployment succeeds or fails using Telegram Notification Gateway.

The proposed package lives in the repository.

```text
skills/telegram-notification-gateway/
  SKILL.md
  references/
    authentication.md
    sending.md
    media.md
    callbacks.md
    delivery.md
    troubleshooting.md
  examples/
    curl.sh
    github-actions.yml
    gitlab-ci.yml
```

- Teach the agent to inspect the consumer’s existing tooling, identify its authentication mode and select the smallest integration. Use [the client contract](./SPEC.md#client-contract) for exact HTTP paths, headers, methods and responses. Include all three modes and both keyed relay transports.
- Cover plain text, multipart uploads, albums, inline keyboards, polling, signed webhooks, idempotency, rate limits and uncertain delivery. Explain when retrying can duplicate a message.
- Use CI secret references and placeholders. Keep shell tracing, verbose HTTP output and secret-bearing paths out of logs. Provide copyable examples inside the controller without inserting live credentials.
- Publish an OpenAPI document for the supported HTTP surface. Validate it and run examples against the local double in CI. Test success and failure notifications, safe quoting of untrusted CI text, denied destinations and redaction. Update the skill and contract together.

### v1.4.1 · Developer tools and notification workflows

- Adapt the [pilot receiver](./src/pilot/receiver.ts) for local development. Provide an explicitly marked synthetic webhook simulator. Keep simulated events distinguishable from live events.
- Allow scheduling, inspection and cancellation of pending notifications. Recheck permissions at dispatch. Preserve uncertainty handling for in-flight sends.
- Support a notification lifecycle such as **Database down → Acknowledged → Resolved**. Edit the original message, identify the authorized actor and retire obsolete buttons. Reuse [message ownership and callback rules](./deploy/buttons.md).
- Add batch delivery with per-destination authorization, rate limits and results. A partial failure must not resend successful items.

### v1.5.0 · Access control

- Add IPv4, IPv6 and CIDR allowlists independently to bots, virtual credentials and relay keys. Every applicable restriction must pass. Token-only relays use the bot policy. Model trusted proxy hops explicitly and reject spoofed forwarding headers.
- Provide **Add network**, **Remove network**, **Test IP access** and **Disable** in Telegram. Preview effective access and audit changes. Apply changes to the next authorization decision. Define how queued requests and open polls respond to a policy change.
- Add reusable, owner-defined permission presets with change history and comparison. Decide whether existing grants keep a snapshot or follow revisions. Require explicit review of any expansion.
- Other candidates for separate review include encryption key rotation, anomaly detection and dual approval for sensitive changes. The owner specifically prioritized IP allowlists and presets.

## Engineering and verification

Read [AGENTS.md](./AGENTS.md) before coding. Follow its Effect guidance. Keep Bun, TypeScript, Effect, grammY and SQLite. Use services, layers, dependency injection, Schema, typed errors, safe tracing and test layers. [Runtime composition](./src/runtime.ts) shows how the application fits together.

Run `bun run check` with synthetic credentials and the local Telegram double. Record the commands, outcomes and unverified cases for each completed milestone. Keep changes in focused commits. The previous live pilot is historical evidence. Use a fresh authorized session with disposable credentials for any new live test. Follow the [pilot guide](./deploy/pilot.md).
