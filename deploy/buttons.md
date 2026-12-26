# Send buttons and receive clicks

The gateway routes a button click to the caller that sent the keyboard. A caller uses the same gateway credentials for sending, polling, answering and editing. Token-only relay users share one identity for that bot. Use separate relay keys or virtual credentials when callers need isolated inboxes.

**Trust boundary.** A consumer trusts the gateway to report the Telegram user and action accurately. A compromised gateway can fabricate or change an event. A signed webhook authenticates the gateway. It cannot prove what Telegram originally sent. Check authorization in your backend before acting. Require independent confirmation for sensitive operations.

## Enable callbacks

1. An owner enables [Telegram intake](./intake.md) for the bot through the private controller.
2. The owner grants the sending method and the numeric destination. Both bot and credential policies must allow the operation. Grant `getUpdates` for polling. Grant `answerCallbackQuery` for custom responses. Grant `editMessageReplyMarkup` or `editMessageText` for edits.
3. Open **App access**, select the caller, then choose **App settings → Callback delivery** for the bot. For token-only relay, open **Bot settings → Callbacks** and choose **Delivery**.
4. Choose **Long polling** for an outbound-only backend or **Signed webhook** for a public HTTPS endpoint. If polling is missing, check the `getUpdates` grant on the bot and credential.
5. Choose **Specific user IDs** to restrict clicks to a list of up to 100 numeric Telegram user IDs. Choose **Any Telegram user** only when appropriate. New buttons default to one use and a one-hour lifetime. A single-use button accepts the first eligible click across all users. Set a lifetime of 15 minutes, one hour, one day or seven days.
6. Choose **Continue** and confirm. For webhook delivery, complete the [endpoint exchange](./push.md#register-the-endpoint).

Replacing or disabling a delivery destination invalidates its previous buttons and pending events. Send a new keyboard after reconfiguration. Ordinary sends without buttons need no callback setup.

## Send a keyboard

Use the usual gateway API root and credentials. The examples use a virtual token and synthetic IDs.

```http
POST /bot<virtual-token>/sendMessage HTTP/1.1
Host: telegram.example.com
Content-Type: application/json

{
  "chat_id": "-1001234567890",
  "text": "Backup finished. Review the report?",
  "reply_markup": {
    "inline_keyboard": [[
      {"text": "Reviewed", "callback_data": "backup:78:reviewed"},
      {"text": "Later", "callback_data": "backup:78:later"}
    ]]
  }
}
```

Use a numeric `chat_id`. Supply `reply_markup` as a JSON object in a JSON request. In a query, URL-encoded form or multipart upload, serialize that object as JSON in one field. The gateway accepts callback keyboards on `sendMessage`, including [templates](./policies.md), `sendRichMessage`, `sendPhoto` and `sendDocument`. Rich messages use the same top-level `reply_markup` field. Embedded button blocks and tags are unsupported. Albums do not accept keyboards. A template-only grant blocks consumer-supplied button labels and custom answers. Other grants can combine a named template with a keyboard.

Each keyboard allows up to 100 buttons in rows of one to eight. A button accepts exactly two fields. Use a nonblank `text` label of up to 64 Unicode code points. Supply `callback_data` of 1 to 64 UTF-8 bytes, as required by [Telegram's callback button format](https://core.telegram.org/bots/api#inlinekeyboardbutton). URL buttons, payment buttons, web apps and reply keyboards are unsupported.

Use a short action reference in `callback_data`. Keep credentials and personal details out of it. The gateway replaces every action reference with a fresh random handle before contacting Telegram. It restores your value in the returned keyboard and in the delivered event. It strips keyboards embedded in replies to other messages. [Idempotency keys](./delivery.md) compare your original request.

If a successful response includes `X-Gateway-Callbacks: inactive`, Telegram accepted the notification but the gateway could not activate its buttons. Keep the returned message ID. Investigate the delivery configuration and replace the keyboard using an authorized edit. Resending the notification could create a duplicate.

## Poll for clicks

Call `getUpdates` against the gateway. It reads only the current caller's inbox. The gateway owns Telegram intake. Keep SDK features that call `deleteWebhook` or `setWebhook` disabled.

Omit `Idempotency-Key` and `Prefer` on both `getUpdates` and `answerCallbackQuery` requests.

```http
POST /bot<virtual-token>/getUpdates HTTP/1.1
Host: telegram.example.com
Content-Type: application/json

{"offset":0,"limit":20,"timeout":25,"allowed_updates":["callback_query"]}
```

```json
{
  "ok": true,
  "result": [{
    "update_id": 19,
    "callback_query": {
      "id": "27d8cc87-763d-42cf-ab07-74df89b0c9a3",
      "data": "backup:78:reviewed",
      "chat_instance": "580925",
      "from": {"id": 34721, "is_bot": false, "first_name": "Sam"},
      "message": {
        "message_id": 45,
        "date": 0,
        "chat": {"id": -1001234567890, "type": "supergroup"}
      }
    }
  }]
}
```

The gateway assigns `update_id` within the caller's inbox. It also issues an opaque `callback_query.id`. The message reference uses `date: 0` and omits the original message body. Use the chat and message IDs to correlate the event with your send. Treat user names as display data. Check the numeric user ID and validate the action against your own records.

- Start with `offset: 0`. Store events durably and deduplicate them by `callback_query.id`. Then request one more than the highest processed `update_id`. For this example use `offset: 20`. Advancing the offset acknowledges all earlier events in that inbox. Negative offsets are unsupported.
- Set `limit` from 1 to 100. The default is 100. Set `timeout` from 0 to 50 seconds. The default is 0. A timeout with no new clicks returns an empty array. Allow extra time in the HTTP client.
- Omit `allowed_updates` or use `[]` or `["callback_query"]`. Each form returns only callback queries. The gateway rejects other update types.
- Run one poll at a time per bot and caller. Concurrent polls or polling a webhook destination return HTTP 409. Events expire after 24 hours.

## Answer a click

Use the received `callback_query.id` promptly if you need custom feedback. This operation closes the Telegram loading indicator. Acknowledging a polling offset and authorizing an action in your backend are separate operations.

```http
POST /bot<virtual-token>/answerCallbackQuery HTTP/1.1
Host: telegram.example.com
Content-Type: application/json

{"callback_query_id":"27d8cc87-763d-42cf-ab07-74df89b0c9a3","text":"Review received","show_alert":false}
```

Only `callback_query_id` is required. The gateway permits up to 200 characters in `text` and a Boolean `show_alert`. It rejects URLs as a separate action and does not support `cache_time`. A custom answer can claim the click once, within 2.5 seconds of gateway receipt. The gateway acknowledges the click automatically if no custom answer wins. A late, reused or unrelated ID fails locally. Delayed delivery can consume the whole answer window. Use a later message or edit to report the outcome of longer work.

## Replace or clear buttons

Use `editMessageReplyMarkup` with the original numeric `chat_id` and `message_id`. Supply a new keyboard to replace the old one. Omit `reply_markup` or send an empty `inline_keyboard` to clear it.

```http
POST /bot<virtual-token>/editMessageReplyMarkup HTTP/1.1
Host: telegram.example.com
Content-Type: application/json

{"chat_id":"-1001234567890","message_id":45,"reply_markup":{"inline_keyboard":[]}}
```

The gateway requires the same bot, sender and message, the original topic and current permissions. Ownership expires 30 days after the send. An edit does not extend it. `editMessageText` can change a text message and replace its keyboard in one request. Include the desired keyboard explicitly. Omitting it removes the old buttons. Photo and document messages allow keyboard edits only. Concurrent edits to the same message return HTTP 409. The previous buttons stop working during an edit. A definite refusal restores them. A timeout or interrupted dispatch leaves them inactive.
