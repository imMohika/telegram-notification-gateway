# Choose the caller identity

Use the trusted gateway HTTPS origin as G. The token must contain a literal colon in the path. Suppress URL, query, header and body logging across clients, jobs, proxies and traces.

| Grant | Request | Configuration |
| --- | --- | --- |
| Managed | `POST /bot<VIRTUAL_TOKEN>/sendMessage` | Use a virtual token only. Never supply or ask for the gateway-held Telegram token. |
| Token-only relay | `POST /bot<REAL_TOKEN>/sendMessage` | Only for the exact owner-approved token with token-only enabled. Change the API root to G. |
| Keyed relay | Same relay path, plus `Authorization: Bearer <RELAY_KEY>` | Prefer the header when the client supports it. |
| Keyed relay via API root | `POST /r/<RELAY_KEY>/bot<REAL_TOKEN>/sendMessage` | Use G followed by `/r/<RELAY_KEY>` as the root, without a bearer header. |

With grammY, set `client.apiRoot` to the chosen root. Use a transport hook to include a required bearer key only for that trusted origin. Never follow redirects. Never try another mode automatically.

An owner issues codes in a private Telegram chat. To redeem a code, POST an empty body to `/exchange/credentials` with `Authorization: Bearer <CLAIM_CODE>`. Capture `result.token` once into a private secret store. A claim code works for five minutes and is single-use. The gateway CLI can write a new private environment file via `tng claim --origin <G>`. An approved relay token stays with the bot owner.
