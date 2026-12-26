# Local Telegram pilot

Run the gateway, private controller and a sample consumer on your computer. The pilot uses fresh databases and keys. It never loads the deployment settings or starts the production instance.

## Prepare Telegram

1. Create three disposable bots in [@BotFather](https://t.me/BotFather). Assign one as the controller, one as the managed sender and one as the relay. Keep each token private.
2. Use a fresh private group with no public username. Add all three bots as ordinary members. Allow messages, photos and documents. Leave slow mode off. You can leave bot privacy mode on.
3. Stop any other program polling these bots. The pilot refuses an existing webhook on any of them. It reads the controller's updates during pairing.

Only use test data. Two temporary [Cloudflare Quick Tunnels](https://developers.cloudflare.com/tunnel/get-started/quick-tunnels/) terminate public HTTPS at Cloudflare. Cloudflare can see the requests that cross those endpoints, including callback bodies and authentication headers. Telegram retains the group messages until you delete them. The pilot does not delete the group, its messages or the bots.

## Run from the repository root

Install the Bun version in `package.json` and [cloudflared](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/downloads/). Put cloudflared on `PATH` or place a verified binary in `.cache/pilot/` with its usual name. On Windows use `cloudflared.exe`. The local binary takes precedence.

```sh
bun install --frozen-lockfile
bun run check
bun run pilot preflight
bun run pilot run
```

`check` runs offline. `preflight` opens two temporary tunnels, checks both route filters with empty JSON requests, then closes both tunnels. It requires no bot credentials. The checks allow time for DNS propagation.

`run` asks for consent and three hidden tokens. Never put tokens in command arguments, chat, source control or reports. A local runner using a private credential card can supply the three fields through redirected standard input with `run --card`. The field names are `controller`, `managed` and `relay`. The runner accepts one JSON object and rejects extra keys.

1. Send the printed `/start` command to the controller **in private**. Include the one-time code. If Telegram shows a Start button, press it first.
2. Send the second printed command to the private group from the same account. Pairing expires after ten minutes. The runner checks the group and all three bot memberships.
3. When the pilot announces readiness, send `/start` again in private. Check the controller menu. Leave settings unchanged during the run.
4. Check the delivered document, blue gradient image, two-document album and relay notification. Check each keyboard as it arrives. Tap **Check polling**, **Check webhook**, **Check retry** and **Check relay** once each when prompted. Each step allows two minutes. Wait for the pilot to remove the keyboard before continuing.
5. Look for custom feedback on the polling and relay clicks. Look for an expiry notice from the controller in private chat at the end. Note any missing messages or UI discrepancies separately from the automated results.

For a longer inspection, run `bun run pilot up` in the foreground. Use `bun run pilot test` once in another terminal when ready. Run `bun run pilot down` from that terminal to request shutdown. Watch the foreground terminal for the result and cleanup. The control file in `.cache/pilot/control.sqlite` holds a PID, a random session ID and state flags. It has no management listener. A session expires after 45 minutes.

## What the pilot checks

- The loopback gateway uses one private group allowlist. It issues two managed credentials and a required relay key. Access expires after one hour. Each callback rule allows only the paired account and one use per button.
- Both public listeners allow only their own callback POST route. Unrelated paths return 404. Both reject unsigned requests after attachment. The gateway API, exchanges and management stay local.
- The runner checks Telegram responses and message IDs, key enforcement, destination restrictions, cross-credential denials, polling offsets, single-use answers and keyboard removal.
- The sample consumer verifies signatures and stores delivery IDs in a temporary SQLite database. The retry step deliberately returns HTTP 503 once. The gateway must redeliver the same event with a valid signature.
- A valid signature establishes that a holder of the consumer key signed the payload. The gateway can still change or fabricate a click. See the [trust limitation](../README.md#receive-button-clicks).

## Shutdown and recovery

`run` shuts down after success or failure. For a manual stop, use `bun run pilot down` or press Ctrl+C once. Wait for cleanup. The pilot disconnects its own webhooks through the gateway, checks Telegram's [getWebhookInfo](https://core.telegram.org/bots/api#getwebhookinfo), closes both tunnels and releases temporary storage. It leaves the cloudflared executable, the empty control table and the latest local report in the ignored cache.

Review `.cache/pilot/report.json`. Check the start time, `scenariosPassed`, `completed` and `cleanupVerified`. Each installed webhook should read `disconnected`. A run that never reached registration has no webhook entries. Elapsed times include human input and pacing. Verify actual delivery and the native UI separately. Never share pairing commands or the private card with a report.

A power loss or forced termination can prevent cleanup and leave a previous report in place. If shutdown was interrupted or any webhook reads `unverified`, check the disposable bots before reuse. Use [deleteWebhook](https://core.telegram.org/bots/api#deletewebhook) only for a known pilot hook. Preserve pending updates. If in doubt, retire the disposable bots through BotFather. Check for leftover pilot processes and temporary `tng-pilot-` or `tng-tunnel-` directories owned by this run. Never remove another session's data. A live or inaccessible PID blocks takeover.

If setup fails, check that the PC can reach Telegram and Cloudflare and that the new hostnames resolve to public addresses. The production callback sender checks DNS and verifies TLS for every attempt. Keep those checks enabled. Quick Tunnels are for temporary testing.
