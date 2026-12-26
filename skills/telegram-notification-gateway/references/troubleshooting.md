# Recover without leaking secrets

Keep X-Request-Id, method, HTTP status, timing and a safe outcome. Omit URLs, tokens, headers containing secrets, raw exceptions, bodies and attachments. Use the private controller's Activity view to investigate.

| HTTP result | Action |
| --- | --- |
| 400, 413, 415 | Validate schema, encoding and upload limits. Never duplicate a field between query and body. |
| 401 | Confirm authentication mode, expiry, token approval, binding and status privately. |
| 403 | Review both policies, network, destination, method, content, topic, clicker and whole-album quota. |
| 404, 405 | Check the method and path template, or check whether a receipt expired. |
| 409 | Check concurrent polls or edits, changed idempotency input, active delivery, pending cancellation or an unknown outcome. |
| 429 | Wait for the longer retry delay. |
| 5xx, timeout or dropped connection | Check Activity and inspect the destination before retrying. Telegram may already have accepted the send. |

Investigate a successful HTTP response with ok false as an API rejection. Never print the raw response when reporting an error.
