---
name: telegram-notification-gateway
description: Integrate Telegram Notification Gateway into an application, script or CI pipeline. Use for approved relay and managed credentials, notifications, uploads, interactive buttons, delivery receipts or gateway-specific failures.
---

# Integrate a notification

Inspect the consumer's existing Telegram client, API root, secret references and CI conventions. Confirm which bot, permitted chat and authentication mode the owner provisioned. Use [authentication](references/authentication.md) to choose the right transport. Never request a real managed token or insert a live secret into a file, command, report or chat.

For a simple notification, make a direct HTTPS request. If the project already uses a Telegram client, configure its API root and optional relay header. Preserve its language and tooling. See [sending](references/sending.md) for request and edit formats.

For a deployment pipeline, adapt [the Bash helper](examples/curl.sh) and the [GitHub Actions](examples/github-actions.yml) or [GitLab CI](examples/gitlab-ci.yml) job fragment. Check the trusted code path that receives secrets, the actual deployment job's result and the helper path. Route untrusted labels through an environment variable. Avoid shell interpolation and Telegram formatting. Protect secrets from untrusted branches and forks. Keep the original deployment outcome visible even if notification delivery fails.

Read only the relevant additional guidance.

- [Media](references/media.md) covers uploads and albums.
- [Callbacks](references/callbacks.md) covers keyboards, polling, signed delivery and authorization.
- [Delivery](references/delivery.md) covers idempotency, rate limits, scheduling, cancellation and uncertain outcomes.
- [Troubleshooting](references/troubleshooting.md) maps HTTP responses to safe recovery actions.

Verify success and failure branches, quotes and line breaks in untrusted labels, an unauthorized destination, and redaction using synthetic credentials and a local double. Check the result envelope as well as the HTTP status. Report the secret variable names the operator must configure. Keep real sends and production configuration changes within the user's authorization.
