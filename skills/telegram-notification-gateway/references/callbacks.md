# Interactive notifications

Have the owner enable callback intake and choose a destination for the exact bot and caller. The owner selects permitted clickers, expiry, reuse and either polling or signed delivery. Never replace a live Telegram webhook or consume someone else's inbox for testing.

Add this reply_markup to a permitted numeric chat send.

```json
{"inline_keyboard":[[{"text":"Acknowledge","callback_data":"ack:42"}]]}
```

Use opaque action references of 1–64 UTF-8 bytes. Put at most eight buttons in a row and 100 total. If X-Gateway-Callbacks is inactive, the notification succeeded but the keyboard did not register. Repair it with an authorized edit. Do not send the notification again.

- Poll with getUpdates and a JSON object such as `{"timeout":30,"limit":10,"allowed_updates":["callback_query"]}`. Keep one poll open. Persist the update before advancing offset to the last processed update_id plus one. Only the local callback inbox is available.
- For HTTPS push, register the endpoint privately using an owner code and retain its signing key in a secret store. Read the original bytes before parsing. Check X-Gateway-Timestamp as Unix seconds within five minutes and X-Gateway-Event-Id as the event identifier. Compute HMAC-SHA-256 with the literal signing key over the ASCII timestamp, a dot, the ID, a dot and the exact body bytes. Compare `v1=` plus lowercase hex to X-Gateway-Signature in constant time. Require the event ID to match callback_query.id. Return 2xx after durable acceptance. Retries reuse the ID.
- Deduplicate durably by destination and event ID, independently authorize callback_query.from.id against your application, and bind the action to the outstanding chat, message and workflow state. A gateway signature authenticates the gateway only. It cannot prove that Telegram originated the event or that the event is unchanged.
- For a custom response, call answerCallbackQuery promptly with callback_query_id and optional text. After 2.5 seconds the gateway can fall back to an empty acknowledgement. An answer is not proof of processing.
