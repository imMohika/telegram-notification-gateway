# Private controller screens and acceptance

This is the v1.3.0 design contract. The [v1.2 guide](./controller.md) records the starting point. Later additions are called out explicitly. Labels in **bold** are buttons. Text in quotes is controller copy. Values like `@build_bot`, `-10042` and `Production CI` stand for verified identity or administrator input.

## Rules on every screen

- Entry requires a private message from the same authorized Telegram user. Recheck the actor, role, bot scope, session, action and target revisions on use. Ignore groups, bots, unknown and removed users without showing inventory. A viewer can read and simulate. Operators can also **Suspend** and **Disable** only within scope. Everything that grants access, issues a code, changes preferences or manages members is owner-only. Hide unavailable controls.
- Each menu belongs to its latest message and expires after five minutes. A stale button says “This menu expired. Open /start again.” A fresh `/start` opens Home. **‹ Back** restores the calling list, page and filters. **‹ Previous** and **Next ›** page six list entries, or one binding on detail and review screens. **Refresh** reloads current state. **Home** starts over. **Cancel** discards the current draft. `/cancel` discards all unsaved work and returns Home. Close temporary keyboards on completion or cancellation.
- Draft changes, picker requests, simulation input and pending confirmations live only in the current controller session. Going back within the editor preserves draft values. Expiry, restart and starting over discard them. Resume from the saved bot or credential. Re-read state and repeat every confirmation. Saved registration, approval, bot policy, relay mode and redeemed credentials survive cancellation and restart. An unclaimed code can still be redeemed until expiry. Review inventory before creating another claim. No draft contains a bot token, signing key or claim secret.
- A changed target says “The bot or its permissions changed. Reopen the editor to review the current policy.” A stale mutation fails at the service. Reopen the target and compare again. If storage is unavailable, check saved state before retrying. Never infer that a timeout means failure. An uncertain delivery says “Telegram did not confirm delivery. Check the destination before sending again.”
- Read, preview, filter and simulation actions have no audit side effects. Committed operations record the actor, operation, target reference and UTC time. Use the bot submission, credential reference or Activity request ID to investigate. Never display raw service errors, tokens, payloads, private URLs or template contents in history. A short-lived code appears only on its exchange screen. Explicit template editing is private to the owner.

## Home and inventory

| Entry and message | Controls and outcome |
| --- | --- |
| `/start` or verified private pairing. “Notification gateway · Online” followed by role, active bots and unexpired active credentials, pending registrations, sends, failed requests, denials and unknown outcomes. With no bots, “You haven’t connected a bot yet.” | **Add a bot** opens setup. **Managed bots** and **Relay allowlist** open filtered lists. **Credentials** opens all visible grants. **Members** and **Permissions** open owner tools. **Activity**, **Reports**, **Audit history**, **Notifications** and **Settings** open the screens below. **Needs attention** opens today’s unsuccessful requests. |
| **Managed bots** or **Relay allowlist**. “Managed bots · 2” or “Relay allowlist · 0”. Pending submissions sort first. Hide retired bots. Empty lists explain the selected mode. | **@build_bot · active** opens detail. **Refresh** reloads. **Add bot** is a shortcut to the selected mode’s enrollment code. **Create with Telegram** opens the managed bot picker. |
| Bot detail. “@build_bot · managed”, numeric Telegram ID, status, methods, destinations, limit and content rules. Show relay authentication for relays. | **Credentials** and **Activity** filter by bot. **Continue setup** resumes from saved access. **Permissions** edits bot policy. **Callbacks** configures intake. **Replace token**, **Allow token only**, **Require a key**, **Suspend**, **Reactivate** and **Retire** review affected access before **Confirm**. Replacement verifies the same identity and needs fresh approval. Rebinding relay keys is explicit. Managed virtual credentials survive replacement. Retirement is permanent. |
| **Credentials** or bot’s bound list. “Credentials · 0”. Explain that a consumer is an application. | **New virtual token** or **New relay key** requests a label, one managed bot or up to 50 keyed relays, then opens the policy draft. With no eligible bots, activate one first. A labelled row opens detail. |
| Credential detail. “Production CI · Virtual token”, reference, status, expiry, last use, then “Effective access for @build_bot (1 of 2)” or “Inactive policy”. If unbound, explain how to rebind. | **Permissions**, **Simulate**, **Activity** and **Callback delivery** use this grant. **Disable**, **Enable**, **Revoke** and **Rotate** require review. Revocation is permanent across all bindings. Rotation issues a one-use claim. The old token stays usable until redemption unless revoked or otherwise blocked. v1.3.2 adds optional overlap and **Lockdown**. |

Home counts only visible records since 00:00 UTC. Count each accepted send once, including albums. Exclude queues and replays from sends. **Failures** covers rejected and failed requests. **Denied** counts local denials. **Unknown** counts uncertain outcomes. **Needs attention** combines those three disjoint groups. Pending approvals have their own count. Omit aggregate reports for limited scopes.

## Guided setup

| Step and message | Controls, persistence and recovery |
| --- | --- |
| 1. **Add a bot**. “How will this bot be used?” Explain who retains the Telegram token. | **Create a new Telegram bot** requests a native picker. If unavailable, enable management in BotFather or use **Connect an existing bot**. Confirm the returned identity before retrieving the token. **Connect an existing bot** opens managed enrollment. **Register a relay bot** opens relay enrollment. The caller retains its approved relay token. |
| “One-time enrollment code” or “One-time credential claim”. Show HTTPS endpoint, five-minute deadline and bearer instructions. | **Copy one-time code** copies locally. **Review registrations** or **View credentials** reloads inventory. A consumed or expired code cannot be shown twice. Review pending and active records first. Request another enrollment or issue a replacement claim only if needed. |
| “@build_bot · managed”, “Status · pending”, verified ID and submission reference. | **Approve** → **Confirm** activates precisely this submission. New bots have an empty destination allowlist. **Deny** → **Confirm** discards the candidate. Unapproved candidates expire after 15 minutes. Neither cancellation nor denial deletes a Telegram bot created previously. |
| 2. **Choose destinations**. “Bot approved. It cannot send until you choose a destination.” | **Pick a chat** requests a group or channel. **Chat IDs** accepts numeric IDs. Explicit IDs replace inheritance. **Any chat** broadens access. A selection does not verify posting rights. Nothing changes until policy confirmation. |
| 3. **Permissions**. “Draft · @build_bot”. | **Presets** or **Methods**, **Rate limit**, **Content rules** and **Chat IDs** change the draft. **Review changes** then **Confirm** saves the bot policy. From now on, existing callers use it. **Cancel** keeps the saved bot. |
| 4. **Consumer access**. “Who will use this bot?” Show mode and saved policy. | **New virtual token** or **New relay key** requests a label then opens a draft bound to this bot. **Expiry** accepts days or never. Keyed relay is the default. **Allow token only** is a separate warning and confirmation. It drops caller-level attribution, quotas and revocation. |
| 5. “Review · Production CI”. Show effective permissions, expiry, binding count and blockers. | **‹ Back** edits. **Confirm** issues a claim or saves the reviewed relay mode. A claim becomes a credential only on one-time redemption. **View credentials** checks the result. Reopen the bot to inspect remaining setup. No notification is sent. v1.3.1 adds **Diagnostics** and separately confirmed **Test delivery**. |

## Policy and simulation

**Permissions** on Home directs the owner to the bot or credential that sets a restriction. An editor starts with the current policy. A new credential initially inherits destinations with 30 units per minute. **Bindings**, **Inherit chats**, **Any chat**, **Pick a chat**, **Chat IDs**, **Expiry**, **Methods** and **Rate limit** change only the draft. **Content rules** edits topics, attachments, upload cap, links, formatting and **Template access**. **Define templates** is bot-only. Empty lists deny all. Invalid input never changes saved access.

| **Presets** choice | Exact replacement methods and content rules |
| --- | --- |
| **Text notifications** | `getMe`, `sendMessage`. Preserve existing content restrictions. |
| **Notifications + media** | Text methods plus `sendPhoto`, `sendDocument`, `sendMediaGroup`. Preserve content restrictions, including blocked media kinds. |
| **Interactive messages** | Text methods plus `editMessageText`, `editMessageReplyMarkup`, `getUpdates`, `answerCallbackQuery`. Preserve content restrictions. Require separate callback intake and delivery. |
| **Template-only messages** | Text methods with an explicit list of allowed template names. Preserve other content restrictions. Missing definitions permit no matching sends. |
| **Custom permissions** | Keep the current draft unchanged and return to individual controls. |

A built-in never changes destinations, expiry, rate, bindings, network policy or bot template definitions. **Apply to draft** follows an additions, removals and retained restrictions preview. **Review changes** rechecks each selected bot and shows the intersection of methods, destinations and content rules. Show the bot and credential caps separately. Explain that each album item consumes one unit. **Confirm** is the only grant mutation. Re-evaluate the same policies at dispatch.

In v1.5, **Save as preset** stores a named version of methods, limits and content constraints. Exclude bot template definitions, destinations, bindings, expiry and network policy. Reusing the name requires a comparison and new revision confirmation. **Saved presets** → **History** lists versions with actor and UTC time. Applying a version copies a snapshot into a draft. Later edits never change an existing grant. A stale concurrent save must fail.

**Simulate** selects a binding and method. “Send a sample JSON object” requests synthetic input only. Output identifies the blocking layer or missing requirement. “No notification was sent.” **Try again** chooses another method. No quota, network request or activity entry is consumed. Errors cannot reveal the input.

## People, callbacks and operations

| Entry and message | Controls, outcome and recovery |
| --- | --- |
| **Members**, owner only. Show identity, role, status and bot scope. “Members manage the gateway. Consumers use credentials.” | **Add member** uses the private picker or numeric ID. Inspect the ID, choose **Owner**, **Operator** or **Viewer**, review bot scope, then confirm. Suspend, remove and role changes identify the affected member. Removing a member leaves consumer credentials intact. Recheck current membership for every action. Preserve deployment owner recovery. Reject stale or last-owner removal attempts. |
| **Callbacks** on an active bot. “Disconnected”, “Connected” or “Setup incomplete. Retry or disconnect.” | **Enable callbacks** requires poller shutdown confirmation. Never overwrite an unrelated webhook. Relays use a five-minute HTTPS exchange. **Retry setup** reconciles state. **Disconnect** confirms removal of buttons and backlog. |
| **Callback delivery** on a credential, or **Delivery** for token-only. Show mode, permitted clickers, expiry, pending and failed counts. | **Long polling** requires getUpdates. **Signed webhook** requires HTTPS exchange. Choose numeric users or anyone, single use or repeated clicks and lifetime. **Continue** → **Confirm** replaces the destination and clears prior buttons. **Retry failed events** and **Turn off** need confirmation. Consumers authorize and deduplicate. A gateway signature cannot prove Telegram origin. |
| **Activity**. “Recent activity” or “No requests yet.” UTC, method, bot, credential, outcome, status, duration and safe request ID. | Select **Failures**, **Denied** or **Unknown** to narrow today’s results. Keep bot or credential scope. **Audit history** shows UTC, actor, action and target, or “No actions yet.” **Reports** opens completed periods. |
| **Reports**. “Usage reports · UTC”. **Notifications** opens private preferences for owners. | **Yesterday** and **Last week** show completed UTC periods. **Daily**, **Weekly** and **Alerts** toggle personal subscriptions immediately and audit the change. Default off. Group repeated incidents for 15 minutes. v1.3.1 adds severity and quiet hours. |
| **Settings**. “Gateway settings”. Public origin, storage readiness, private polling, configurable rate limits and operator boundaries. | **‹ Back** returns Home. Never show deployment secrets. v1.4 adds placeholder-only **Examples**. v1.5 adds **Networks** to applicable bot and credential screens. |

## Acceptance evidence to collect

These are release checks. Record only observed results in the [release checklist](../CHECKLIST.md).

- [ ] Pair once and open Settings → Back. Exercise native capability failure, stale controls, pagination, filters and empty states.
- [ ] Rehearse native, managed, keyed and token-only flows against the local double. Confirm approval alone denies all sends. Deny a registration, expire its code, cancel an editor and resume from persisted state.
- [ ] Verify owner, scoped operator, viewer, removed member, group and unknown sender visibility. Race last-owner changes and prove restart recovery.
- [ ] Apply each preset to a draft. Compare every bound bot with actual authorizations. Include restrictive parents, templates, no destinations, expiry, callback ownership and an album.
- [ ] Save competing named versions, inspect history and compare a previous snapshot. Check existing grants stay unchanged.
- [ ] Verify mutation confirmations, stale revisions, exchange replay and canary redaction in chat, callback data, logs, traces and storage.
- [ ] Run `bun run check`. Record native Telegram checks separately if a fresh live pilot is authorized.
