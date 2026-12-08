# Security Policy

## Supported Versions

| Version | Supported |
| ------- | --------- |
| 1.x     | ✅        |

## Reporting a Vulnerability

Please **do not** open a public issue for security vulnerabilities.

Report privately via GitHub Security Advisories:

- <https://github.com/shukoilab/opencode-free-proxy-router/security/advisories/new>

Include as much detail as you can: affected version, reproduction steps, and impact. You can expect an initial response within 72 hours. Once a fix is available, a patched release will be published and the advisory disclosed.

## Security Model

This plugin sits between OpenCode and your HTTP proxy, so it handles your proxy credentials and your model traffic. Relevant properties:

- **Proxy credentials** live in `free-proxy-router.json` inside opencode's config dir, or in the `OPENCODE_FREE_HTTP_PROXY` env var. The plugin creates that file with placeholder values on first run; treat it as a secret once you fill it in. The proxy URL is never logged.
- **Loopback only** — the relay bridge binds to `127.0.0.1`. It is not reachable from other hosts.
- **No traffic redirection to third parties** — requests are relayed verbatim to the upstream URL OpenCode requested; the internal `x-fpr-target` header is stripped before forwarding.
- **Fail-closed on bad config** — a missing or malformed proxy URL throws at startup so traffic is never sent direct unintentionally.
- **TLS verification** is performed by Bun's `fetch` through the proxy; the plugin does not downgrade or disable it.

## Scope

In scope: proxy credential leakage, requests escaping to the wrong upstream, loopback bridge exposure beyond `127.0.0.1`, header/body injection into forwarded requests.

Out of scope: the security posture of the proxy provider you choose, OpenCode itself, and upstream model providers.
