# Investigate a notification

Open the affected bot or credential in the private owner chat. For a shared relay key, page to the relevant bot before opening **Diagnostics**. The first screen reads local state. It shows the last accepted send in retained Activity, failures and uncertain attempts in the last 24 hours, a request reference and the current callback backlog. Use the credential view for a specific consumer. A token-only relay uses the bot view.

## Check without sending

1. Choose **Check Telegram** for identity and webhook inspection. To include posting rights, first choose **Choose destination** and enter an allowed numeric chat ID.
2. For a managed bot the gateway uses its encrypted token. For a relay, choose **Check relay** and enter the approved token in the Mini App. Alternatively, transfer the one-time code privately to the approved token holder for the following command with hidden prompts.

   ```sh
   bun run tng diagnostics --origin "$TELEGRAM_API_ROOT"
   ```

3. Return to the same selection and **Refresh**. The exchange accepts one POST to `/exchange/diagnostics` with the code as bearer authorization and the approved token in the JSON token field. It expires after five minutes. A success response means the check ran. Read the actual findings in Telegram. A used or expired code requires a new owner action. The service never retains the relay token.

An authentication refusal indicates the approved token needs attention. A timeout only establishes that the check could not complete. Webhook inspection compares keyed fingerprints and never shows the destination URL or changes registration. Posting checks use the bot's own membership. Telegram may omit the relevant permission. **Unverified** or **Unavailable** is inconclusive. Explicit posting permission still cannot guarantee a successful send.

## Confirm a live test

Open **Diagnostics** for the selected credential or token-only relay. Enter the destination. Review **Test delivery** before pressing **Confirm**. A relay requires a separate exchange for this operation. This sends one real notification, consumes quota and may trigger consumer side effects. Cancellation before confirmation sends nothing. Leaving the exchange screen does not cancel an issued code.

The fixed test message uses the normal policy, quota, ownership and button dispatch path. A test cannot establish that an application holds the right secret or originates from an allowed IP. Network-restricted, topic-restricted and template-only grants require testing from the application with an appropriate request. Lockdown blocks tests. Check the destination before retrying an uncertain outcome.

With callback delivery configured, an eligible user can click **Confirm test**. The existing consumer receives an action beginning with `tng-test.`. Treat this prefix as a test, never a business action. Use the ordinary offset acknowledgement or signed HTTPS receiver. **Refresh** reports the observed event state. A delivered event means the polling offset advanced or the receiver succeeded. A claimed or closed answer window cannot prove the Telegram client displayed an acknowledgement. The controller never reads the consumer inbox, changes a webhook or confirms an action on behalf of the application.

Results are private to the initiating owner for up to 24 hours and matched to the destination, binding, channel and policy revisions. Activity and incidents retain safe references for 30 days. The incident log and a gateway request may have different identifiers. Use **Activity → Incidents** to follow a notice reference, or search for the response's request ID for a specific client request.

## Configure alerts

Open **Notifications** and enable **Alerts**. Each owner controls their own categories and minimum severity. Daily and weekly reports remain independent.

| Category | Included signals |
| --- | --- |
| Access | Five denials or three rate limits in 15 minutes |
| Delivery | Three failed attempts, any uncertain outcome, webhook failure or rejected bot authentication |
| Credentials | Rotation, first replacement use and a daily reminder within 72 hours of expiry |
| Backup | Failure of an automated snapshot |

The scheduler checks once a minute. It groups repeated incidents by kind across the gateway with a 15-minute cooldown and shows a recent reference. **Warning+** omits informational rotation and first-use notices. **Critical** keeps backup failures and observed bot disconnections. These two critical events bypass quiet hours when their categories are enabled. Quiet hours use whole UTC hours, including intervals across midnight. Equal hours disable them. Suppressed events age out of the rolling window. Keep structured logs for the complete history.
