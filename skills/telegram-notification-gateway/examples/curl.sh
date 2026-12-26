#!/usr/bin/env bash
# Copy into the consuming project. Make CI secrets available only to this step.
set +x
set -euo pipefail

reject() { printf '%s\n' 'Gateway notification was not confirmed. Inspect Activity before retrying.' >&2; exit 1; }
[[ ${TELEGRAM_API_ROOT:-} =~ ^https://[a-zA-Z0-9.-]+(:[0-9]{1,5})?$ ]] || reject
[[ ${TELEGRAM_TOKEN:-} =~ ^[1-9][0-9]{0,15}:[A-Za-z0-9_-]{1,128}$ ]] || reject
[[ ${TELEGRAM_CHAT_ID:-} =~ ^-?[1-9][0-9]{0,15}$ ]] || reject
[[ ${TNG_EVENT_ID:-} =~ ^[A-Za-z0-9._~:-]{1,110}$ ]] || reject
[[ ${DEPLOY_STATUS:-} =~ ^(success|failure)$ ]] || reject
[[ -z ${TELEGRAM_RELAY_KEY:-} || $TELEGRAM_RELAY_KEY =~ ^rk_[A-Za-z0-9_-]{43}$ ]] || reject

# curl's configuration parser consumes one layer of quoting. jq encodes the
# payload, then quotes it again for that parser. Keep secrets out of argv.
config() {
  printf 'url = "%s/bot%s/sendMessage"\n' "$TELEGRAM_API_ROOT" "$TELEGRAM_TOKEN"
  if [[ -n ${TELEGRAM_RELAY_KEY:-} ]]; then
    printf 'header = "Authorization: Bearer %s"\n' "$TELEGRAM_RELAY_KEY"
  fi
  printf 'header = "Idempotency-Key: %s.%s"\n' "$TNG_EVENT_ID" "$DEPLOY_STATUS"
  jq -nr '"data-binary = " + ({chat_id: env.TELEGRAM_CHAT_ID,
    text: ("Deployment " + env.DEPLOY_STATUS + "\n" + ((env.DEPLOY_LABEL // "")[0:2000])),
    link_preview_options: {is_disabled:true}} | tojson | @json)'
}
# Ignore curlrc, refuse redirects, disable shell tracing, suppress raw errors
# and discard the response body after checking the Bot API success envelope.
if ! config 2>/dev/null | curl -q --config - --proto '=https' --max-time 25 --silent --fail \
  --header 'Content-Type: application/json' 2>/dev/null | jq -e '.ok == true and (.result.message_id | type == "number")' >/dev/null 2>&1
then reject
fi
printf '%s\n' 'Gateway notification confirmed.'
