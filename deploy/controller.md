# Private Telegram administration

Open a private chat with the dedicated controller. Send `/start` to start setup or open the gateway menu. Telegram attaches the inline management keyboard just below that reply. The keyboard works while the controller is running. Use `/cancel` to discard a draft and return home. Only the latest menu works. Buttons and prompts expire after five minutes. Group chats and unknown users receive no inventory or credentials.

## Set up the first consumer

1. **Connect a bot.** Choose **Connect your first bot** or **Add a bot**. Choose **Create a new bot** for [native creation](#register-a-managed-bot). If you already have a bot, choose **Connect an existing bot → Connect securely**. For a relay, choose **Advanced connection → Register a relay bot**. Enter the token only in the [secure form or CLI](../README.md#exchange-secrets). Tap **Review bot**. Check the username, numeric ID and who holds the token. **Approve @username** saves that exact registration with no recipients.
2. **Choose recipients.** Use **Pick users** for people and **Pick a chat** for a group or channel. Each selection adds to your list. Use **Chat IDs** for numeric IDs. Tap **Continue**.
3. **Choose what to send.** Start with **Text only**, **Text + media** or **Interactive**. Choose **Customize** for individual methods, rate limits, presets and [content rules](./policies.md). **Review changes → Confirm** saves the bot permissions.
4. **Connect an app.** Choose **Connect an app** and send a short name. The app follows the bot’s permissions by default, including future changes. Choose **Edit access** to restrict it or **Expiry** to limit its lifetime. Review the effective access and confirm. Tap **Get app key** and save the key or configuration before closing the form. Tap **I saved the key** to open that app. For a private handoff use **Use CLI or share code**. On a relay, **Allow token only** requires separate confirmation. Every holder of the approved bot token then shares access and quota.

**Send test** lets you choose a recipient when several are available. Review the app, bot and recipient before tapping **Confirm**. This sends a real notification and consumes quota. A relay needs its approved token through a separate secure exchange. **Check permissions** runs without sending.

**‹ Back** inside a draft preserves your edits. **Cancel**, `/cancel`, a new `/start`, timeout or restart discards unsaved edits. Telegram bots and completed gateway actions remain in place. Check **My bots** and **App access** before requesting another link. An unused link can still work until its deadline. Pick up a saved setup from Home or **My bots → Continue setup**.

Ordinary controller messages and notices allow copying and forwarding. Treat identifiers and activity as private. Widgets and one-time exchanges stay protected. Use **Copy one-time code** or **Copy command** on the exchange screen. For selectable widget text, switch to **Keyboard view**.

## Keyboard and widget views

Open **Settings → Dashboard** or send `/widget`. **Widget view** also opens a supported draft. The [Telegram widget](https://core.telegram.org/bots/widgets) updates in the same message. Tap **Refresh** to fetch current figures. Tap **Keyboard view** for full details or to continue editing the same draft. If Telegram rejects a widget or an update, the controller restores the keyboard.

Widgets let you browse and prepare changes. Continue in the latest chat message for text entry, Telegram pickers, setup codes and confirmations. Use the keyboard to change report subscriptions. You can complete every workflow without opening a Mini App.

Open **Usage chart** from the dashboard, **Activity → Reports** or a bot or app’s **Activity** menu. Today shows accepted sends by hour. The 7-day and 30-day charts include today. All times use UTC. Scoped operators cannot open reports or charts.

Use **Pick people** to choose up to ten callback users. Review their IDs before confirming. Rate limits and expiry support quick choices and manual entry.

## Private Mini App

Only the owner who requested the exchange can use its Mini App button. Opening the form leaves the exchange available. The first redemption through the Mini App, curl or CLI consumes the same five-minute exchange. For another recipient, share only the one-time code privately and let them redeem it.

- **Connect securely → Verify bot** submits a new or replacement bot token directly to the gateway. Return to **Review bot** to check the identity and approve it.
- **Get app key → Reveal credential** issues or rotates the credential. Save it before tapping **Done**. You can copy the token or key, the bare API root or both as .env configuration. A keyed relay still needs the approved bot token. Treat clipboard contents as private and clear them after use.
- **Set up webhook** registers the receiver for the selected binding. Verify the destination carefully. Replacing it clears pending events. Save the signing key or its .env entry before closing.
- **Connect callbacks** or **Disconnect callbacks** applies the reviewed relay change using the approved token. Return to **Refresh status** to verify it.
- **Check relay** runs the selected diagnostic check. **Send reviewed test** appears only after confirmation and sends one real notification. Return to **Diagnostics → Refresh** for the result.

If a result is lost, check the saved record before starting again. Rotate a lost credential or replace a lost webhook signing key. An expired or consumed exchange cannot reveal a secret again. Restarting the gateway invalidates the webhook, intake and diagnostic Mini App links. An unused code still works until its original deadline.

### Tools on the current menu

These forms follow the current menu. Switching pages, restarting the gateway, changing membership or reaching the five-minute deadline invalidates the session. Reopen the relevant menu for a fresh form.

| Start from | Action |
| --- | --- |
| **Bot settings** or **App settings**, owner only | **Edit permissions in Mini App** changes methods, destinations and the per-minute limit. Review the effective access and choose **Confirm and save**. Reopen the bot or app in chat to see the new policy. Use the existing **Permissions** menu for bindings, expiry, presets and content rules. |
| **Activity** | **Filter activity in Mini App** filters by bot, credential and outcome, ten events at a time. Opening from a specific bot or credential keeps that scope fixed. Outcome filters use today's UTC events. |
| **Check permissions** on an app or token-only relay | Select a binding if prompted, then **Open request simulator**. Choose a method and edit the example JSON. Use synthetic data. **Check permissions** evaluates the request without sending or spending delivery quota. |

## Assign roles

Set numeric Telegram user IDs in the [deployment environment](../.env.example). Separate multiple IDs with commas. Assign each ID once. Keep at least one owner. Restart the service after changing the lists. The controller drops open menus on restart and refuses outstanding enrollment and claim codes from former owners.

| Environment variable | Role | Permissions |
| --- | --- | --- |
| `ADMIN_USER_IDS` | Owner | Manage bots, credentials, limits, permissions, personal report subscriptions and alerts. |
| `OPERATOR_USER_IDS` | Operator | Inspect activity and settings. Suspend bots or disable credentials to contain an incident. |
| `VIEWER_USER_IDS` | Viewer | Inspect bots, credential metadata, settings, activity, audit history and completed usage reports. |

Environment roles are fixed and cover all bots. Both secondary lists default to empty. At least one deployment owner is always required for recovery. Existing deployments retain their roles during migration. An environment entry takes precedence over a database entry for the same ID. Startup retires the overridden entry, so removing the environment ID later cannot silently restore old access. For rollback, retain a pre-upgrade backup and restore the corresponding configuration. Verify the owner list before starting an older version.

Use **Settings → Members → Choose user** or **Enter user ID** to add another person. Verify the numeric ID, choose a role and confirm. **Owner** grants full administrative access. **Viewer** can read global inventory and reports. For **Operator**, choose the bots the person may inspect and suspend. A scoped operator sees activity only for those bots. They may inspect and disable a credential only when every binding is in scope. Global reports and audit history are hidden from scoped operators. All roles can simulate visible grants. Only owners can restore access, approve a registration, replace a token or permanently revoke a grant.

Open an editable member to reassign, suspend, restore or remove them. Confirmed changes invalidate the member’s old menus, pending exchanges and personal subscriptions. Use **Member activity** to inspect administrative actions. A member is a human administrator. A consumer is an application. Removing a member leaves consumer credentials active, so revoke or rotate those separately when needed.

## Register a managed bot

For existing bots, use [Add bot and the one-time exchange](../README.md#register-a-bot). For a new Telegram-managed bot, an owner can use the [native creation flow](https://core.telegram.org/bots/api#keyboardbuttonrequestmanagedbot).

1. Enable bot management for the controller in @BotFather. Tap **Check again** to refresh the controller’s capabilities.
2. Choose **Connect your first bot** or **Add a bot**. Choose **Create a new bot**. Press **Create bot** on the private reply keyboard.
3. Complete Telegram's creation flow. Check the new bot ID. Confirm that the controller should retrieve the token through [getManagedBotToken](https://core.telegram.org/bots/api#getmanagedbottoken).
4. Review the pending entry that opens after verification. Check the verified username and numeric ID. Choose **Approve @username**. The gateway starts with an empty destination allowlist.

Telegram sends a [creation message](https://core.telegram.org/bots/api#managedbotcreated) without a request ID. The controller accepts that message only after a matching private owner prompt. It checks message order, requires a fresh confirmation and compares the selected identity with the fetched token and Telegram's `getMe` response. It keeps the token out of chat. Unsolicited bot updates never register a bot. A cancelled or expired registration leaves the bot in Telegram. The gateway does not automatically import later token changes. Use **Bot settings → Access controls → Replace token** for an existing registration.

## Choose a destination

Open **Recipients** on a bot or **Permissions → Recipients** on an app. Each selection adds destinations to the draft. Selecting an ID again keeps one copy.

- **Pick a chat** opens Telegram’s group and channel picker. The sending bot needs posting rights.
- **Pick users** selects up to ten people at once. Telegram supplies numeric IDs. A private username alone cannot identify a destination for the bot. Each person must start the sending bot before receiving messages.
- **Chat IDs** adds numeric IDs separated by commas or spaces. Choose **Replace list** to start over. Send **clear** to block all destinations.
- **Remove destination** removes one entry. **Cancel selection** leaves the draft unchanged.

Adding to an inherited list copies the current destinations from the bound bots. Future additions require a new edit. If any bot allows every chat, review the proposed restriction before continuing. The limit is 100 unique IDs. An oversized selection leaves the draft unchanged.

Choose **Review changes**. Check the effective access for each binding. A credential cannot override a bot’s restrictions. Choose **Confirm** to save.

## Check access and activity

Open **App access**, select an app and choose **Check permissions**. Pick a bot and method. Supply synthetic JSON when prompted. The simulation checks the current policy without sending or charging quota. Avoid entering real messages or credentials in Telegram.

Open **Activity → Reports** to inspect yesterday or the last completed Monday–Sunday week in UTC. Under **Settings → Notifications**, owners can toggle their own **Daily**, **Weekly** and **Alerts** deliveries. Use **Activity** and the request ID to investigate individual outcomes. Check the destination before resending a request with an unknown outcome.

**Needs attention** opens today’s unsuccessful requests. **Failures**, **Denied** and **Unknown** narrow the list to failed or rejected requests, local refusals and uncertain outcomes respectively. These counters start at 00:00 UTC. Accepted sends count each album once. Quota reservations still count each item. **All activity** returns to the retained history for the same bot or credential.

Owners can open **Activity → Incidents** to match a private notice with its reference in the structured logs. A bot or credential’s Activity screen narrows the incident list to that resource. Choose an entry for its recovery guidance and links to the affected activity and diagnostics. A backup incident has no bot to diagnose. Check the [recovery guide](./reliability.md) and storage logs.

Owners can choose **Diagnostics** in **Bot settings** or **App settings**. Select **Check Telegram** for a read-only check. **Test delivery** requires a destination and separate confirmation. It can notify the chat and trigger a real callback. Verify the consumer’s acknowledgement independently. Relay checks use an owner-approved one-time exchange.

Use **App settings → Replace access key → Set overlap** to keep the previous credential usable for 1–10,080 minutes after redemption. Both versions share permissions, quotas, callback access and message ownership. The default rotation cuts over at redemption. For a leak, use **Remove access**. For containment across a bot, a credential or the entire service, choose **Emergency stop** under **Bot settings → Access controls**, **App settings** or **Settings**. Starting lockdown cancels affected queued sends permanently. Ending it leaves independent restrictions in place and never replays cancelled work.

## Button callbacks

Owners can open **Bot settings → Callbacks** on an active bot after they [stop existing pollers](./intake.md). Enable delivery separately for each credential and bot. A token-only relay has one shared destination. The [button guide](./buttons.md) explains click permissions, expiry, single use, polling and webhook delivery.

**App settings → Callback delivery** shows pending and failed events. Choose **Retry failed events** after fixing the endpoint. Retried events keep their original IDs. **Turn off** cancels outstanding endpoint setup codes and deletes this destination, its queued events and button bindings. **Disconnect** on the bot removes the gateway's Telegram webhook and all its destinations. Disconnect before retiring the bot.

## Reports and alerts

The **Reports** menu shows yesterday and the last completed Monday–Sunday week in UTC. Reports count accepted sends, edits, queues, replays, denials, rate limits, failures and uncertain outcomes. Each accepted album counts once. Up to five bots appear by send count. A queued request and its later delivery attempt are distinct events.

Owners may subscribe to **Daily**, **Weekly** or **Alerts** independently for their own private chat. Subscriptions default to off. The scheduler checks every minute. Daily and weekly summaries cover the most recent completed period after each UTC boundary. A restart skips older missed periods. Removing an owner from the configuration clears that account's subscriptions at startup.

Alerts use a 15-minute window. Five denials, three rate limits, three failures or one unknown delivery trigger a summary. Incident notices have a 15-minute cooldown. Denials before identification contribute only anonymous counts held in memory by minute. They reset on restart. Review **Activity** and the sanitized server logs for details.

A separate daily reminder lists active credentials expiring within 72 hours. The controller records each scheduled notice before sending it. A crash or a Telegram outage can mean a missed notice. The service never automatically repeats a notice whose delivery might have succeeded.

Use **Notifications** to set **Severity**, categories and **Quiet hours**. Enter UTC hours such as `22-7`. Equal values disable quiet hours. Enabled critical disconnection and backup alerts bypass quiet hours. Category and subscription choices still apply. Daily and weekly usage reports are independent of alert preferences.
