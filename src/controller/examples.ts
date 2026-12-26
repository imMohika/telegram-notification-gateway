// Fixed placeholders only. Do not interpolate a selected credential or bot.
export const requestExample = [
  "POST /bot<TOKEN>/sendMessage",
  "Content-Type: application/json",
  "Idempotency-Key: <UNIQUE_EVENT_ID>",
  "",
  '{"chat_id":"<CHAT_ID>","text":"Deployment succeeded"}',
].join("\n")

export const examples = [
  "Send a notification · HTTP",
  "Substitute values privately in your application or CI secret store.",
  "",
  requestExample,
  "",
  "Managed · use a virtual token.",
  "Relay · use the approved Telegram token. For a required key add this header",
  "Authorization: Bearer <RELAY_KEY>",
  "or use /r/<RELAY_KEY>/bot<TOKEN>/sendMessage without the header.",
  "",
  "Use HTTPS. Keep paths and responses out of logs. Check Activity before retrying an uncertain send.",
  "See skills/telegram-notification-gateway/examples for CI scripts.",
].join("\n")
