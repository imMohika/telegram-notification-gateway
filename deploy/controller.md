# Private Telegram administration

Open a private chat with the dedicated controller. Send `/start` to see your role and the current gateway state. Telegram attaches the inline management keyboard just below that reply. The keyboard works while the controller is running. Use `/cancel` to discard a draft and return home. Only the latest menu works. Buttons and prompts expire after five minutes. Group chats and unknown users receive no inventory or credentials.

## Assign roles

Set numeric Telegram user IDs in the [deployment environment](../.env.example). Separate multiple IDs with commas. Assign each ID once. Keep at least one owner. Restart the service after changing the lists. The controller drops open menus on restart and refuses outstanding enrollment and claim codes from former owners.

| Environment variable | Role | Permissions |
| --- | --- | --- |
| `ADMIN_USER_IDS` | Owner | Manage bots, credentials, limits, permissions, personal report subscriptions and alerts. |
| `OPERATOR_USER_IDS` | Operator | Inspect activity and settings. Suspend bots or disable credentials to contain an incident. |
| `VIEWER_USER_IDS` | Viewer | Inspect bots, credential metadata, settings, activity, audit history and completed usage reports. |

Owners and operators also have viewer access. All three roles can simulate a credential's permissions. Only owners can restore access, approve a registration, replace a token or permanently revoke a grant. The registry checks the actor again for every change. Both secondary lists default to empty. Remove an ID from all lists to withdraw controller access. Revoke any separate credentials it holds.

## Register a managed bot

For existing bots, use [Add bot and the one-time exchange](../README.md#register-a-bot). For a new Telegram-managed bot, an owner can use the [native creation flow](https://core.telegram.org/bots/api#keyboardbuttonrequestmanagedbot).

1. Enable bot management for the controller in @BotFather. Restart the service to refresh the controller's capabilities.
2. Open **Managed bots**. Choose **Create with Telegram**. Press **Create bot** on the private reply keyboard.
3. Complete Telegram's creation flow. Check the new bot ID. Confirm that the controller should retrieve the token through [getManagedBotToken](https://core.telegram.org/bots/api#getmanagedbottoken).
4. Find the pending entry in **Managed bots**. Check the verified username and numeric ID. Choose **Approve** and confirm. The gateway starts with an empty destination allowlist.

Telegram sends a [creation message](https://core.telegram.org/bots/api#managedbotcreated) without a request ID. The controller accepts that message only after a matching private owner prompt. It checks message order, requires a fresh confirmation and compares the selected identity with the fetched token and Telegram's `getMe` response. It keeps the token out of chat. Unsolicited bot updates never register a bot. A cancelled or expired registration leaves the bot in Telegram. The gateway does not automatically import later token changes. Use **Replace token** for an existing registration.

## Choose a destination

1. Open a bot or credential. Choose **Permissions** and **Pick a chat**.
2. Choose **Group** or **Channel**. Select a destination in [Telegram's picker](https://core.telegram.org/bots/api#keyboardbuttonrequestchat).
3. Check the numeric ID that Telegram returned. The selection adds one destination to an explicit allowlist. Repeating the selection keeps one copy. Selecting a chat while using **Any chat** or **Inherit chats** switches the draft to an explicit list.
4. Choose **Review changes**. Check the effective access for each binding. Confirm to apply the draft.

The picker cannot grant posting rights to the sending bot. Set those permissions in the destination. Use **Chat IDs** to replace the list manually or add a private user ID. **Cancel selection** returns to the draft unchanged.

## Check access and activity

Open **Credentials** and choose **Simulate** on a credential. Pick a bot and method. Supply synthetic JSON when prompted. The simulation checks the current policy without sending or charging quota. Avoid entering real messages or credentials in Telegram.

Open **Reports** to inspect yesterday or the last completed Monday–Sunday week in UTC. Owners can also toggle their own **Daily**, **Weekly** and **Alerts** deliveries. Use **Activity** and the request ID to investigate individual outcomes. Check the destination before resending a request with an unknown outcome.

## Button callbacks

Owners can open **Callbacks** on an active bot after they [stop existing pollers](./intake.md). Enable delivery separately for each credential and bot. A token-only relay has one shared destination. The [button guide](./buttons.md) explains click permissions, expiry, single use, polling and webhook delivery.

**Callback delivery** shows pending and failed events. Choose **Retry failed events** after fixing the endpoint. Retried events keep their original IDs. **Turn off** cancels outstanding endpoint setup codes and deletes this destination, its queued events and button bindings. **Disconnect** on the bot removes the gateway's Telegram webhook and all its destinations. Disconnect before retiring the bot.

## Reports and alerts

The **Reports** menu shows yesterday and the last completed Monday–Sunday week in UTC. Reports count accepted sends, edits, queues, replays, denials, rate limits, failures and uncertain outcomes. Each accepted album counts once. Up to five bots appear by send count. A queued request and its later delivery attempt are distinct events.

Owners may subscribe to **Daily**, **Weekly** or **Alerts** independently for their own private chat. Subscriptions default to off. The scheduler checks every minute. Daily and weekly summaries cover the most recent completed period after each UTC boundary. A restart skips older missed periods. Removing an owner from the configuration clears that account's subscriptions at startup.

Alerts use a 15-minute window. Five denials, three rate limits, three failures or one unknown delivery trigger a summary. Incident notices have a 15-minute cooldown. Denials before identification contribute only anonymous counts held in memory by minute. They reset on restart. Review **Activity** and the sanitized server logs for details.

A separate daily reminder lists active credentials expiring within 72 hours. The controller records each scheduled notice before sending it. A crash or a Telegram outage can mean a missed notice. The service never automatically repeats a notice whose delivery might have succeeded.
