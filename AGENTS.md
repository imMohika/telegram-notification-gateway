# Telegram Notification Gateway

Read [SPEC.md](./SPEC.md) before changing gateway behavior, credentials, or controller flows.
Use [CHECKLIST.md](./CHECKLIST.md) for implementation order and acceptance checks.
Mark a task complete only after verifying its stated outcome.

## Learning more about Effect

This repository uses the Effect TypeScript library.
Before writing any Effect code, read `node_modules/effect/AGENTS.md` completely and follow its links when relevant.
If the guide does not cover an API or concept, search `node_modules/effect/src` for its implementation.

## Verification

Use `bun run check` for offline validation.
Use a local Telegram double and synthetic credentials in automated tests.
Never print raw gateway URLs, tokens, message bodies, or attachments in diagnostics.
