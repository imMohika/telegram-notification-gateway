# Safe delivery

For a send or edit, set Idempotency-Key to a unique, nonsecret event identifier of 1–128 ASCII letters, digits or characters from `._~:-`. Keep the method, payload, bot and exact credentials stable on retries. Replay can return a cached result for 24 hours. Changing credentials, using a fresh key or waiting past retention can duplicate a message. Never automatically repeat an uncertain delivery. Reconcile Activity and the destination first.

An asynchronous managed sendMessage requires a JSON POST with Idempotency-Key and `Prefer: respond-async`. An optional X-Deliver-At header specifies a future UTC Unix time in seconds up to 30 days ahead. HTTP 202 acknowledges queueing only. Repeat the same request and scheduling header with `Prefer: status-only` for inspection or `Prefer: cancel` to withdraw a pending job. Neither operation creates a new job. Read result.state. Only delivered indicates a confirmed send. Cancellation cannot recall an in-flight attempt.

The worker checks current access at dispatch and retries only confirmed rate refusals within one hour and five attempts. For synchronous 429 responses, respect parameters.retry_after and Retry-After. A whole album larger than a quota can never fit. Reduce it or ask the owner to adjust limits.
