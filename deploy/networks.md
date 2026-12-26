# Restrict consumer IP addresses

An owner can open **Networks** from a bot, a virtual credential or a relay key. Each list permits up to 64 numeric IPv4 or IPv6 hosts or CIDR ranges. Hostnames and IPv6 zone IDs are invalid. A bare address matches one host. IPv4-mapped IPv6 hosts use the IPv4 rules. Use native IPv4 syntax for their subnets.

- **Add network** previews the change. The first entry restricts access. Adding another range permits either range within that list.
- **Remove network** removes one entry. Removing the last blocks every address. **Disable** separately removes the restriction after confirmation.
- **Test IP access** checks one client address against saved rules without sending or spending quota. For a shared key, use **Next bot** to test each binding. A pass covers the network rules only.

Every enabled list must match. A bot allowing `192.0.2.0/24` and a credential allowing only `192.0.2.8` permit just that host. Token-only relays use the bot list. Public consumer requests, open polling reads and queued dispatch all recheck the current rules. Jobs retain the original address inside the encrypted body. If the address is absent and a restriction applies, access fails closed. Already dispatched traffic may complete.

The rules apply to incoming consumer calls. Telegram webhook delivery to the gateway, outbound signed events, private controller actions and temporary administrative exchanges use their own authentication. The gateway cannot prevent a holder of a real relay token from calling Telegram directly.

## Identify client addresses behind a proxy

The default identity is the socket peer. Without proxy configuration this will usually be Caddy for a Compose deployment. **Configure proxy trust before allowing client networks.** Allowing the proxy's own address as a client can grant access to everyone behind it. Keep the application listener private.

Set `TRUSTED_PROXIES` to a comma-separated sequence of at most eight trusted hops, **nearest to the application first**, then restart. Use a fixed address or a tightly isolated proxy subnet for each hop. For example, with just Caddy at a reserved private address use `TRUSTED_PROXIES=172.30.0.2`. The packaged Compose file does not assign that address. Configure a stable address in deployment networking or provide the actual dedicated subnet. Never trust a shared client network.

The outermost proxy must replace client-supplied forwarding headers with the actual client address. Each subsequent proxy must append the peer it observed. With two trusted hops the expected X-Forwarded-For value contains the client followed by the outer proxy. The socket peer must match the inner proxy. Untrusted peers cannot set the client address with headers. A missing, extra, malformed or mismatched hop on a trusted connection yields no verified client address. Forwarded and X-Real-IP are ignored.

Before deployment, test an approved source, a denied source and a forged forwarding header through the real edge. Keep upstream and proxy logs free of credentials and request paths. Verify that a queued job and open poll lose access after a restriction changes.
