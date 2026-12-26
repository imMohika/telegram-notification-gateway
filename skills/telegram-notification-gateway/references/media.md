# Uploads and albums

Use sendPhoto with a photo field, or sendDocument with a document field. For a local file, send multipart/form-data with chat_id as a text part and a binary part under the matching field name. Let the HTTP library supply the boundary. An optional caption supports up to 1024 code points. A Telegram file ID or HTTPS media URL works when policy allows unverifiable size.

For sendMediaGroup put 2–10 items into a JSON-encoded media form field and send each referenced binary part once. Use unique part names. For example, attach parts named one and two for this value.

```json
[{"type":"document","media":"attach://one"},{"type":"document","media":"attach://two"}]
```

Group photos with videos or keep audio and document albums homogeneous. Each item consumes quota. Do not send an inline keyboard on an album. Missing, duplicate, unused or oversized parts fail locally. The gateway caps the total multipart request at 64 MiB with at most 40 parts. Bot and credential policies can be stricter.
