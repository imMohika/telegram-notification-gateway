# Telegram controller UX · v1.3.0 design brief

**Status** — See the [screen specification and acceptance checks](./deploy/controller-design.md). This brief expands the [agent handoff](./HANDOFF.md). The [current controller guide](./deploy/controller.md) describes the shipped experience.

## First deliverable

Write a screen-by-screen specification and acceptance checklist before changing controller behavior. For every screen, capture the following details.

| Field | What to specify |
| --- | --- |
| Entry | Trigger, eligible roles, bot scope and required state |
| Message | Exact wording, example values, empty state and sensitive fields to omit |
| Controls | Button labels, grouping, destination and whether the action changes state |
| Navigation | Back, Home, Cancel, pagination, filters and draft behavior |
| Outcome | Success message, next useful action, audit entry and safe diagnostic reference |
| Recovery | Expired session, stale revision, missing permissions, interrupted exchange and unavailable dependencies |

Cover Home, bot lists and details, registration, credential issuance and rotation, members, permissions, simulation, callback setup, activity, audit history, reports, notification preferences and settings. Map later diagnostics and integration testing to v1.3.1. Only show actions available in the installed version and to the current member.

## Current behavior to preserve

- The controller runs in private Telegram chats. It checks the numeric user ID, role and private chat on every interaction. Unknown users and groups receive no inventory or credentials.
- `/start` opens Home. `/cancel` discards the active draft. Only the latest menu works. Current buttons and prompts expire after five minutes. A stale action must never overwrite a newer change.
- Telegram attaches the inline menu to the controller’s reply. Telegram’s native selectors use temporary reply keyboards. Close those keyboards after selection or cancellation.
- New bots require verification and approval. An approved bot starts with an empty destination allowlist. Never imply that approval alone permits sending.
- Keep real bot tokens out of Telegram messages. Preserve one-use [registration and credential exchanges](./README.md#exchange-secrets). Show time limits and explain how to recover from a used or expired code.
- The gateway evaluates bot and credential policies together. Recheck authorization in the service when an action executes. A hidden button alone cannot enforce a permission.

## Home and navigation

Use short labels and consistent placement. Illustrative data below includes planned features from later milestones. Keep the layout readable on a narrow screen. Pair every icon or color with text.

```text
🟢 Notification Gateway · Online
Owner · 3 bots · 8 credentials · 4 members

Today · UTC
1,284 notifications delivered
12 requests denied
2 delivery failures

⚠️ 2 items need attention

[ Bots          ] [ Credentials   ]
[ Members       ] [ Permissions   ]
[ Activity      ] [ Diagnostics   ]
[ Notifications ] [ Settings      ]
```

- Make **Needs attention** open the relevant filtered list. Distinguish failed sends, denied requests and unknown outcomes. Define each counter and its time window. Hide counts outside the member’s scope.
- Keep **Reports** and **Audit history** reachable through **Activity**. Keep subscriptions and alerts under **Notifications**. Show a safe empty state with a relevant first action.
- Preserve list position and filters when going back. Use **Home** for a fresh overview. Explain what happens to unsaved work before leaving a draft.
- Show human-readable times with a clear timezone for deadlines. Explain exactly what changed after a successful action. Give one useful recovery action after a failure.

## Guided bot setup

```text
Add a bot · Step 1 of 5
How will this bot be used?

[ Create a new Telegram bot ]
[ Connect an existing bot   ]
[ Register a relay bot      ]
[ Cancel                    ]
```

| Step | Owner action | Result to show |
| --- | --- | --- |
| 1 · Verify the bot | Choose native creation, existing managed bot or relay. Complete the appropriate exchange and review the verified identity. | Username, numeric ID, mode, approval status and who holds the token. Explain missing BotFather capabilities and offer the existing-bot route. |
| 2 · Choose destinations | Pick a group or channel, or enter numeric IDs. Review any switch from inherited access to an explicit list. | Selected destinations, unverified posting rights and a clear warning if none are allowed. |
| 3 · Set permissions | Choose a built-in preset or customize methods, limits, templates and content rules. | Effective permissions and the source of every restriction. |
| 4 · Configure consumer access | Label the consumer, select the appropriate credential type and expiry, or explicitly choose eligible token-only relay access. | Credential scope and delivery instructions. Keep keyed relay as the default. |
| 5 · Review and finish | Inspect the changes, confirm each required approval and complete issuance. Offer an optional, separately confirmed test when available. | Saved state, remaining setup tasks, exchange status and direct links to the bot and credential. |

**Managed** means the gateway holds the Telegram token and consumers use virtual credentials. **Relay** means the consumer presents its own approved Telegram token. A required relay key adds a second check. Make this choice clear before requesting an exchange.

The wizard spans multiple operations. Show the difference between saved steps and draft changes. Going back must retain safe draft values. Resuming should revalidate identity, authority, revisions and expiry. Regenerate expired exchanges through the proper owner action. Never persist raw secrets to resume a draft. Cancellation must explain what already exists in Telegram or the gateway.

## Permissions and presets

Offer **Text notifications**, **Notifications + media**, **Interactive messages**, **Template-only messages** and **Custom permissions**. Define the exact method and content rules for each before implementation. Reuse the [policy editor](./src/controller/editor.ts), [content rules](./deploy/policies.md) and [simulator](./src/controller/simulator.ts).

Apply a preset to an editable draft. Show additions, removals and unchanged restrictions before saving. An existing grant should never silently gain permissions. Display the effective result per bot when a relay key has multiple bindings.

```text
Production CI · Effective access

✅ Send text and documents
⛔ Send photos
⛔ Edit messages
⛔ Receive button clicks

Destination · Engineering Alerts
Limit · 30 units per minute
Expiry · Never

[ Simulate ] [ Edit ]
[ Confirm  ] [ Cancel ]
```

Explain that an album consumes one unit per item. Distinguish a method denied by the bot from one denied by the credential. Explain which setting the owner can change. Keep callback intake, delivery mode and permitted clickers visible alongside the methods needed for interactive messages.

## Members and consumers

A **member** is a person who manages the gateway. A **consumer** is an application using a credential. Removing a member and revoking consumer access are separate actions. Make both effects explicit.

[Deployment roles](./deploy/controller.md#assign-roles) require a restart. The **Members** area lets owners add a Telegram user with the native picker or numeric ID, inspect the selected identity, assign Owner, Operator or Viewer, scope operators to bots, suspend or remove members and review administrative activity.

- Preserve a deployment-configured bootstrap owner for recovery. Prevent removing or demoting the last effective owner, including concurrent changes.
- Apply changes immediately to open sessions, pending actions and new requests. Reject stale callbacks. Record actor, target, change and outcome.
- Keep a viewer read-only. Restrict an operator to permitted containment actions and authorized bots. Define visibility of shared credentials and aggregate reports before adding scoped operators.

## Message examples

| Situation | Suggested copy | Action |
| --- | --- | --- |
| No bots | You haven’t connected a bot yet. Choose how the gateway should send notifications. | Add a bot |
| Approval complete | Bot approved. It cannot send until you choose a destination. | Choose destinations |
| Expired exchange | This setup code expired. Create a new code to continue. | Create new code |
| Stale draft | Someone changed these permissions while you were editing. Review the latest values before saving. | Reload permissions |
| Expired menu | This menu expired. Send `/start` to reopen the controller. | Open Home after reauthorization |
| Posting denied | The sending bot cannot post in this channel. Check its channel permissions and try again. | Check again |
| Unknown outcome | Telegram did not confirm delivery. Check the destination before sending again. | View activity |

Only state a cause that the gateway can verify. When the cause is uncertain, show the observed outcome and the next diagnostic step. Keep tokens, raw errors and private message content out of the copy.

## Decisions in the specification

1. [Deployment roles take precedence](./deploy/controller.md#assign-roles). Startup retires conflicting SQLite assignments and retains an immutable bootstrap owner.
2. [Unsaved drafts](./deploy/controller-design.md#rules-on-every-screen) last only for the current five-minute menu. A restart requires fresh confirmation.
3. [Guided setup](./deploy/controller-design.md#guided-setup) saves approval, bot policy and consumer access separately. A credential becomes usable only on redemption.
4. [Preset rules](./deploy/controller-design.md#policy-and-simulation) are copied into an editable draft. Review each binding independently.
5. [Alerts](./deploy/controller.md#reports-and-alerts) group repeated incidents for 15 minutes. Home counts visible requests since midnight UTC.

## Acceptance checklist for the implementation

The [offline evidence](./deploy/controller-design.md#acceptance-evidence) uses synthetic credentials and a local Telegram double. Native Telegram interaction on these new screens remains unverified.

- [x] Rehearse each setup branch from an empty account through approval, destination choice and a restricted credential. Cover missing capabilities, rejected registration, expired exchange, cancellation and resume.
- [x] Verify that a single verified private pairing command opens a working keyboard. Exercise Settings → Back, refresh, pagination and expired controls. Preserve the [pilot regression test](./tests/controller.test.ts).
- [x] Check owner, operator, viewer, unknown user, group chat and removed member behavior. Prove that bot scope applies to list counts, detail screens, service calls and audit views.
- [x] Reject changes to the deployment owner. Race changes to an editable owner and verify active-session invalidation, restart and bootstrap recovery.
- [x] Verify preset previews against real authorization decisions. Test restrictive parent policies, expired credentials, no destinations and multi-bot relay bindings.
- [x] Check that destructive changes show the affected resources and require confirmation. Verify stale confirmations fail safely.
- [x] Scan Telegram replies, callback data, logs, traces and stored drafts for synthetic secret canaries. Preserve intended one-use code presentation.
- [x] Run the offline checks in [AGENTS.md](./AGENTS.md). Record outcomes and any unverified native Telegram behavior separately.

## Code map

| Area | Start here |
| --- | --- |
| Sessions, keyboards and navigation | [Controller middleware](./src/controller/index.ts), [views](./src/controller/views.ts), [UI types](./src/controller/ui.ts) |
| Telegram selectors and access rules | [Selection](./src/controller/selection.ts), [roles](./src/services/roles.ts), [role tests](./tests/controller-roles.test.ts) |
| Rules and enforcement | [Content editor](./src/controller/restrictions.ts), [policy evaluation](./src/services/policy.ts), [HTTP policy tests](./tests/policy-http.test.ts) |
| Callback setup and reporting | [Callback screens](./src/controller/callbacks.ts), [reports](./src/controller/reports.ts), [owner notices](./src/services/notices.ts) |
| Pilot handoff | [Pairing](./src/pilot/pairing.ts), [menu verification](./src/pilot/menu.ts), [pilot guide](./deploy/pilot.md) |
