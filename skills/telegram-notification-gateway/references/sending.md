# Send and edit

Use POST with Content-Type application/json and the [appropriate path](authentication.md). An empty getMe request may verify identity if permitted. For sendMessage use a serializer to construct the body.

```json
{"chat_id":"-1001234567890","text":"Deployment succeeded","link_preview_options":{"is_disabled":true}}
```

Preserve exact numeric chat IDs as decimal strings. Include a numeric message_thread_id for a topic. For a template-only grant replace text and formatting with the approved template name and variables object. Include exactly the configured string variables.

A confirmed send returns HTTP 200, ok true and result.message_id. Persist this ID with the numeric chat, bot, caller and topic for future edits. Within 30 days, use editMessageText with chat_id, message_id and text for an owned text message. Use editMessageReplyMarkup to change an owned keyboard, or send an empty inline_keyboard to clear it. Check method permissions and current destination restrictions again.

The examples require Bash, curl and jq. Supply TELEGRAM_API_ROOT, TELEGRAM_TOKEN, TELEGRAM_CHAT_ID, optional TELEGRAM_RELAY_KEY, TNG_EVENT_ID, DEPLOY_STATUS (success or failure) and optional DEPLOY_LABEL via the environment. TNG_EVENT_ID must identify the deployment across retries. If deployments rerun under one workflow ID, include the deployment attempt for a new logical event. GitLab after_script failures do not change a successful job's status, so use a separate job if notification failure must fail the pipeline.
