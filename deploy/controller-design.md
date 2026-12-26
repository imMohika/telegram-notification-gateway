# Private controller screens and acceptance

See the [operator guide](./controller.md) for the walkthrough. Labels in **bold** are buttons. Text in quotes is controller copy. Values like `@build_bot`, `-10042` and `Production CI` stand for verified identity or administrator input.

## Rules on every screen

- Entry requires a private message from the same authorized Telegram user. Recheck the actor, role, bot scope, session, action and target revisions on use. Ignore groups, bots, unknown and removed users without showing inventory. A viewer can read and simulate. Operators can also **Suspend** and **Disable** only within scope. Everything that grants access, issues a code, changes preferences or manages members is owner-only. Hide unavailable controls.
- Each menu belongs to its latest message and expires after five minutes. A verified button on the latest expired keyboard reopens Home without repeating its action. Older buttons direct the user to the current menu or /start. A fresh `/start` opens Home. **‹ Back** restores the calling list, page and filters. **‹ Previous** and **Next ›** page six list entries, or one binding on detail and review screens. **Refresh** reloads current state. **Home** starts over. **Cancel** discards the current draft. `/cancel` discards all unsaved work and returns Home. Close temporary keyboards on completion or cancellation.
- Draft changes, picker requests, simulation input and pending confirmations live only in the current controller session. Going back within the editor preserves draft values. Expiry, restart and starting over discard them. Resume from the saved bot or credential. Re-read state and repeat every confirmation. Saved registration, approval, bot policy, relay mode and redeemed credentials survive cancellation and restart. An unclaimed code can still be redeemed until expiry. Review inventory before creating another claim. No draft contains a bot token, signing key or claim secret.
- A changed target says “The bot or its permissions changed. Reopen the editor to review the current policy.” A stale mutation fails at the service. Reopen the target and compare again. If storage is unavailable, check saved state before retrying. Never infer that a timeout means failure. An uncertain delivery says “Telegram did not confirm delivery. Check the destination before sending again.”
- Read, preview, filter and simulation actions have no audit side effects. Committed operations record the actor, operation, target reference and UTC time. Use the bot submission, credential reference or Activity request ID to investigate. Never display raw service errors, tokens, payloads, private URLs or template contents in history. A short-lived code appears only on its exchange screen. Explicit template editing is private to the owner.

## Home and inventory

| Where | What the person sees and can do |
| --- | --- |
| First visit | **Connect your first bot** starts setup. **How it works** explains the four steps and opens **Settings**. |
| Home | **My bots**, **App access**, **Activity** and **Settings**. Owners can **Add a bot**. Show attention counts and the next pending approval or incomplete setup when applicable. Scoped members see only authorized inventory. |
| My bots | Pending entries come first. Hide retired bots. Preserve list position on return. **Recipients**, **Permissions**, **Apps** and **Activity** are specific to the selected bot. Show accepted sends today and the last accepted send today when reports are available. |
| Bot settings | **Bot settings → Callbacks**, **Diagnostics**, **Networks** and the permission Mini App. **Access controls** contains replacement, suspension, recovery, relay authentication, emergency stop and retirement. Retiring a bot is permanent. |
| App access | Open an app to see each binding, effective access, last use and expiry. Distinguish duplicate names by bot or short reference. **Send test**, **Check permissions** and **Activity** help verify access. **App settings** holds delivery, networks, diagnostics, emergency stop, key replacement, disabling and removal. |
| Optional dashboard | Use `/widget` or **Settings → Dashboard**. Switch back to the keyboard for text entry, native pickers, secrets and confirmations. |

## Guided setup

| Step | Interaction and saved state |
| --- | --- |
| 1. Connect a bot | Choose **Create a new bot**, **Connect an existing bot** or **Advanced connection → Register a relay bot**. A native creation requires owner confirmation before fetching the token. Otherwise, **Connect securely** opens the owner form. **Use CLI or share code** exposes the five-minute code on a protected message. |
| Review the bot | Show the verified Telegram identity, mode and submission. **Approve @username** confirms that exact registration with an empty allowlist. Replacement and denial require a second confirmation. Replacing a managed token preserves app keys. A relay replacement removes existing bindings. Unapproved submissions expire after 15 minutes. |
| 2. Choose recipients | Add people, groups, channels or numeric IDs. Show shared names beside IDs only in the draft. Require an explicit selection or **Other options → Any chat** to continue. Picking a recipient grants no Telegram posting rights. |
| 3. Choose what to send | Start with **Text only**. **Text + media** and **Interactive** change the draft method list. **Customize** opens advanced controls. **Review changes → Confirm** saves the bot policy. |
| 4. Connect an app | Name the app. Review inherited access or edit restrictions and expiry. Confirm the effective permissions on every binding. **Get app key** reveals the credential once. **I saved the key** opens the app created by this exchange. Token-only relay access has its own confirmation. |
| Verify delivery | **Send test** checks the current policy and asks for a recipient when needed. A separate confirmation authorizes a real send. Relay owners still submit the token privately. **Check permissions** is a simulation. |

## Policy and simulation

**Permissions** on Home directs the owner to the bot or credential that sets a restriction. An editor starts with the current policy. A new credential follows the connected bot’s methods, recipients, content rules and rate limit. An owner can set exceptions or restore inheritance in the draft. Existing grants keep their saved method lists and rate caps. **Customize → Connected bots**, **Inherit chats**, **Any chat**, **Pick a chat**, **Chat IDs**, **Expiry**, **Methods** and **Rate limit** change only the draft. **Content rules** edits topics, attachments, upload cap, formatting and **Template access**. **Define templates** is bot-only. Empty lists deny all. Invalid input never changes saved access.

| **Presets** choice | Exact replacement methods and content rules |
| --- | --- |
| **Text notifications** | `getMe`, `sendMessage`. Preserve existing content restrictions. |
| **Notifications + media** | Text methods plus `sendRichMessage`, `sendPhoto`, `sendDocument`, `sendMediaGroup`. Preserve content restrictions, including blocked media kinds. |
| **Interactive messages** | Text methods plus `editMessageText`, `editMessageReplyMarkup`, `getUpdates`, `answerCallbackQuery`. Preserve content restrictions. Require separate callback intake and delivery. |
| **Template-only messages** | Text methods with an explicit list of allowed template names. Preserve other content restrictions. Missing definitions permit no matching sends. |
| **Custom permissions** | Keep the current draft unchanged and return to individual controls. |

A built-in never changes destinations, expiry, rate, bindings, network policy or bot template definitions. **Apply to draft** follows an additions, removals and retained restrictions preview. **Review changes** rechecks each selected bot and shows the intersection of methods, destinations and content rules. Show the bot and credential caps separately. Explain that each album item consumes one unit. **Confirm** is the only grant mutation. Re-evaluate the same policies at dispatch.

In v1.5, **Save as preset** stores a named version of methods, limits and content constraints. Exclude bot template definitions, destinations, bindings, expiry and network policy. Reusing the name requires a comparison and new revision confirmation. **Saved presets** → **History** lists versions with actor and UTC time. Applying a version copies a snapshot into a draft. Later edits never change an existing grant. A stale concurrent save must fail.

**Check permissions** selects a binding and method. “Send a sample JSON object” requests synthetic input only. Output identifies the blocking layer or missing requirement. “No notification was sent.” **Try again** chooses another method. No quota, network request or activity entry is consumed. Errors cannot reveal the input.

## People, callbacks and operations

| Entry and message | Controls, outcome and recovery |
| --- | --- |
| **Settings → Members**, owner only. Show identity, role, status and bot scope. “Members administer this gateway. Removing someone leaves application credentials active.” | **Choose user** opens the private picker. **Enter user ID** prompts for the numeric ID. Inspect the ID, choose **Owner**, **Operator** or **Viewer**, review bot scope, then confirm. Suspend, remove and role changes identify the affected member. Removing a member leaves consumer credentials intact. Recheck current membership for every action. Preserve deployment owner recovery. Reject stale or last-owner removal attempts. |
| **Bot settings → Callbacks** on an active bot. “Disconnected”, “Connected” or “Setup incomplete. Retry or disconnect.” | **Enable callbacks** requires poller shutdown confirmation. Never overwrite an unrelated webhook. Relays use a five-minute HTTPS exchange. **Retry setup** reconciles state. **Disconnect** confirms removal of buttons and backlog. |
| **App settings → Callback delivery** on a credential, or **Delivery** for token-only. Show mode, permitted clickers, expiry, pending and failed counts. | **Long polling** requires getUpdates. **Signed webhook** requires HTTPS exchange. Choose numeric users or anyone, single use or repeated clicks and lifetime. **Continue** → **Confirm** replaces the destination and clears prior buttons. **Retry failed events** and **Turn off** need confirmation. Consumers authorize and deduplicate. A gateway signature cannot prove Telegram origin. |
| **Activity**. “Recent activity” or “No requests yet.” UTC, method, bot, credential, outcome, status, duration and safe request ID. | Select **Failures**, **Denied** or **Unknown** to narrow today’s results. Keep bot or credential scope. **Audit history** shows UTC, actor, action and target, or “No actions yet.” **Reports** opens completed periods. In v1.3.1, **Incidents** shows owners the affected resources and references from private notices. Each detail links to scoped **Activity** and an active bot’s **Diagnostics** where applicable. |
| **Activity → Reports**. “Usage reports · UTC”. **Notifications** opens private preferences for owners. | **Yesterday** and **Last week** show completed UTC periods. **Daily**, **Weekly** and **Alerts** toggle personal subscriptions immediately and audit the change. Default off. Group repeated incidents for 15 minutes. v1.3.1 adds severity and quiet hours. |
| **Settings**. “Gateway settings”. Public origin, storage readiness, role and dashboard. | **‹ Back** returns Home. Never show deployment secrets. v1.4 adds placeholder-only **Examples**. v1.5 adds **Networks** to applicable bot and credential screens. |

## Acceptance evidence

The [release checklist](../CHECKLIST.md) tracks integrated validation. Use the local Telegram double and synthetic credentials for offline checks. The [controller tests](../tests/controller.test.ts), [role cases](../tests/controller-roles.test.ts), [authorization cases](../tests/access-control.test.ts), [storage tests](../tests/registry-storage.test.ts) and [preset tests](../tests/controller-presets.test.ts) cover these paths.

- [x] Pair once and open Settings → Back. Exercise native capability failure, stale controls, pagination, filters and empty states.
- [x] Rehearse native, managed, keyed and token-only flows against the local double. Check the empty allowlist on approval. Deny a registration, expire its code, cancel an editor and resume from persisted state.
- [x] Verify owner, scoped operator, viewer, removed member, group and unknown sender visibility. Reject deployment owner removal, race editable owner changes and prove restart recovery.
- [x] Apply each preset to a draft. Review each binding and test the policy evaluator and authorization service. Include restrictive parents, templates, no destinations, expiry, callback ownership and an album.
- [x] Save competing named versions, inspect history and compare a previous snapshot. Check existing grants stay unchanged across restart.
- [x] Verify mutation confirmations, stale revisions, exchange replay and canary redaction in chat, callback data, logs, traces and storage.
- [x] Run `bun run check`. The local double covers native selectors and menus. A new live Telegram pilot remains unverified.
