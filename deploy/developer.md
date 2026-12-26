# Consumer integration

Use the repository's [agent skill](../skills/telegram-notification-gateway/SKILL.md) when adding a notification to an application or pipeline. Its references and examples are self-contained. Copy the helper and merge the relevant job fragment into an existing trusted deployment workflow. Bash, curl and jq are required by the examples and their local tests. The private controller also offers a placeholder request in **Settings → Examples**.

The [OpenAPI document](../openapi.json) describes the public HTTP surface and the private health and metrics routes. It includes the request schemas used by the gateway after form normalization. Keep the token's colon literal. Generated clients that percent-encode this delimiter or log URLs need a custom transport. The [specification](../SPEC.md#client-contract) covers cross-field constraints, quota decisions and caller isolation.

After changing a route, update [the generator](../scripts/openapi.ts), the corresponding skill reference and the integration tests. Run `bun scripts/openapi.ts` to regenerate the document, then `bun run check`. The offline suite compares the file to the generator, validates it with Swagger Parser without external resolution and runs the actual example shell commands against the local Telegram double.
