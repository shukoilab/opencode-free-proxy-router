# opencode-free-proxy-router

[![CI](https://github.com/shukoilab/opencode-free-proxy-router/actions/workflows/ci.yml/badge.svg)](https://github.com/shukoilab/opencode-free-proxy-router/actions/workflows/ci.yml)
[![npm version](https://img.shields.io/npm/v/opencode-free-proxy-router.svg)](https://www.npmjs.com/package/opencode-free-proxy-router)
[![npm downloads](https://img.shields.io/npm/dm/opencode-free-proxy-router.svg)](https://www.npmjs.com/package/opencode-free-proxy-router)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](./LICENSE)
[![Bun](https://img.shields.io/badge/runtime-Bun-%23000000?logo=bun&logoColor=white)](https://bun.sh)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.6-%233178C6?logo=typescript&logoColor=white)](https://www.typescriptlang.org)
[![Biome](https://img.shields.io/badge/lint%20%26%20format-Biome-%2360A5FA?logo=biome&logoColor=white)](https://biomejs.dev)
[![Vitest](https://img.shields.io/badge/tested%20with-Vitest-%23729B1A?logo=vitest&logoColor=white)](https://vitest.dev)
[![coverage](https://img.shields.io/badge/coverage-100%25-brightgreen.svg)](#testing)

An [OpenCode](https://opencode.ai) plugin that keeps free models — any model whose id ends in `-free` — working past the free-tier rate limit. Traffic goes direct normally; once a limit (`429`) is seen, the plugin routes those models through a rotating HTTP proxy and retries on a fresh exit IP until the limit window resets.

Paid models are never touched: only `*-free` model traffic is ever intercepted.

## Why

OpenCode's free tier is rate-limited (by exit IP, and in some cases by account). The moment an IP is throttled, free models stop responding with `FreeUsageLimitError` (`429`) even though the model itself is fine. A rotating proxy hands each connection a new IP, and a retry moves the request onto a working one.

This plugin:

- Routes only `*-free` model requests to a loopback bridge while a rate limit is active; they go direct otherwise, and non-free models always stay direct.
- Relays each request through your HTTP proxy with **Bun's native `proxy` support** (no hand-rolled TLS tunnel).
- Retries transient failures (and rate limits) on a **fresh proxy connection**, so a new exit IP is used per attempt.
- Streams responses (SSE) back to OpenCode unchanged, and forwards request bodies verbatim (including gzip).

## Install

```bash
opencode plugin add opencode-free-proxy-router@latest
```

This installs the package and adds it to your global config automatically — no manual config edit needed. To use a local checkout instead, point the config at its path:

```json
{
  "plugins": ["/absolute/path/to/opencode-free-proxy-router"]
}
```

## Configure

On first run the plugin **creates a template config** in opencode's config directory, then reads it (and any `OPENCODE_FREE_*` env override) on every start:

| OS      | Config file location                                                                |
| ------- | ----------------------------------------------------------------------------------- |
| Linux   | `$XDG_CONFIG_HOME/opencode/free-proxy-router.json` (default `~/.config/opencode/…`) |
| macOS   | `~/Library/Application Support/opencode/free-proxy-router.json`                     |
| Windows | `%APPDATA%\opencode\free-proxy-router.json`                                         |

These match opencode's own config dir on each platform. Fill in `httpProxy` and restart opencode. If no valid proxy is found the plugin logs a message and goes **inactive** (free models simply go direct) — it will not crash opencode.

`free-proxy-router.json`:

```json
{
  "httpProxy": "http://user:pass@proxy-host:8888",
  "maxRetries": 10,
  "backoffMs": 1000,
  "maxBackoffMs": 15000
}
```

| Key            | Env override                   | Default | Meaning                                           |
| -------------- | ------------------------------ | ------- | ------------------------------------------------- |
| `httpProxy`    | `OPENCODE_FREE_HTTP_PROXY`     | —       | Primary HTTP/HTTPS proxy URL; `{timestamp}` expands per attempt. **Required** unless `httpProxies` is set. |
| `httpProxies`  | `OPENCODE_FREE_HTTP_PROXIES`   | —       | Ordered proxy pool (comma-separated env). Each attempt hunts the next entry. |
| `alwaysOnProxy`| `OPENCODE_FREE_ALWAYS_ON_PROXY`| `false` | Route every `*-free` request through the proxy before any limit is seen. |
| `maxRetries`   | `OPENCODE_FREE_MAX_RETRIES`    | `8`     | Extra attempts after the first failure.           |
| `backoffMs`    | `OPENCODE_FREE_BACKOFF_MS`     | `1000`  | Base delay for transport-error backoff (ms).      |
| `maxBackoffMs` | `OPENCODE_FREE_MAX_BACKOFF_MS` | `15000` | Cap for transport-error backoff (ms).             |
| `fallbackUrl`  | `OPENCODE_FREE_FALLBACK_URL`   | —       | OpenAI-compatible base URL used when the free tier is exhausted. Empty disables fallback. |
| `fallbackModel`| `OPENCODE_FREE_FALLBACK_MODEL` | —       | Model id sent to the fallback; `"auto"` ranks the provider's free models. Required when `fallbackUrl` is set. |
| `fallbackApiKey`| `OPENCODE_FREE_FALLBACK_API_KEY` | —     | Optional bearer token for the fallback.           |
| `rankingUrl`   | `OPENCODE_FREE_RANKING_URL`    | models.dev | Benchmark catalog used by the automatic fallback ranker. |

Rate-limited responses are retried **immediately on a fresh connection** (a new exit IP needs no waiting); only transport errors use exponential backoff. Each attempt sends `connection: close` and disables keep-alive, so the proxy opens a **new connection — hence a new rotated exit IP — for every attempt** instead of reusing a pooled one.

The proxy URL is validated as `http://` or `https://`; if it is missing or malformed the plugin logs a message and stays inactive (free models go direct) rather than crashing opencode.

### Session-rotating proxies (`{timestamp}`)

If `httpProxy` contains `{timestamp}`, every attempt replaces it with a **unique Unix timestamp in milliseconds** (strictly increasing, so no two attempts share a value). This is how session-scoped rotating providers are told to hand out a fresh exit IP per retry, e.g. Bright Data:

```json
{
  "httpProxy": "http://brd-customer-hl_xxxxxxx-zone-isp_proxy1-session-{timestamp}:password@brd.superproxy.io:44445"
}
```

A URL without the placeholder is used verbatim.

### Proxy pool & hunt

`httpProxy` may be complemented by `httpProxies` (order matters). Every attempt uses the **next entry** in the pool — so a `429` or transport error from one exit is retried on the next one, which is the hunt:

```json
{
  "httpProxy": "http://user:pass@proxy-a.example:8888",
  "httpProxies": [
    "http://user:pass@proxy-b.example:8888",
    "http://user:pass@proxy-c.example:8888"
  ]
}
```

The primary is always entry 0; duplicates are dropped. Each entry supports `{timestamp}` independently. If the pool is exhausted the normal limit/fallback path applies. Keep entries within a provider that rotates the egress address on its own (`http://bk:…@207.180.19.94:8888` in this setup) instead of hammering a metered pool.

The lock file persists the hunt across turns: `{ "resetAt", "proxyIndex", "fallbackBlockedUntil" }`. `429`/transport failures advance `proxyIndex`, a working entry is pinned, and a new limit window resets the cursor — so a dead proxy is not retried first on every turn.

### Always-on proxy

```json
{ "alwaysOnProxy": true }
```

With the flag on, every `*-free` request is bridged **before** a limit is known; the direct upstream is never
used for those models. Paid models remain untouched. The proxy cursor and fallback cooldown persist across
upstream lock windows, so the hunt does not forget a working/dead entry. The retry hook records the reset but
does not force an extra round — the bridge already owns proxy-pool retries and fallback.

The fallback request also goes through the proxy pool while the flag is on, so strict mode has no direct
provider call. If the flag is on and no usable `httpProxy`/`httpProxies` exists, the bridge fails closed with
`503 proxy_unconfigured` instead of silently going direct.

### Fallback state machine

When the direct path is limited, the flow is:

```
direct 429 → lock → proxy[proxyIndex] → next pool entry → fallback
                                                    └─ fallback 429 → block fallback → next proxy entry
```

A single rotating `httpProxy` URL is hunted like a pool: every attempt opens a fresh connection, so the
provider hands out a new exit IP. With a fallback configured the hunt stops after 3 attempts and hands the
turn to the fallback, so an exhausted proxy pool costs seconds, not minutes.

A fallback `429` always records `fallbackBlockedUntil`: from its `retry-after` when present, otherwise a short **30-second** default. While that cooldown is active the fallback is skipped and the hunt resumes at the next proxy entry; the short default damps a hot loop without blocking `Continue` for minutes. The original `429` is surfaced only when the proxies and the fallback are all exhausted.

### Clearing the stale free-limit banner

opencode stores a failed `provider.free-limit` outcome in its history, so the "used today's free messages" banner keeps sticking even after a later turn succeeds. Clean it (messages are kept, a backup is written first):

```bash
bun run clean-limit                 # auto-discover every opencode profile DB
bun run clean-limit --dry-run       # report only, roll back
bun run clean-limit /path/opencode.db   # one database (or a directory)
```

The command drops the error payload, flips the stored outcome to succeeded, deletes stale inbox alerts, resets the session's idle flag, and clears a stale `fallbackBlockedUntil` in the plugin lock (with its own backup). It never deletes message rows; a failed compaction artifact is the only row removed (opencode cannot decode it once its error is stripped). Stop opencode first for a fully quiescent database; a live run is written in one short transaction and the app may need a restart to show the cleaned rows.

### OpenCode slash commands

The plugin registers three commands itself through opencode's command API. Each handler runs inside the
server and answers with a synthetic message, so none of them costs a model request and all of them still work
when the free tier (or the fallback) is unavailable:

- `/fpr-status` — lock state with remaining time, bridge address, and the config with proxy credentials redacted
- `/fpr-reset-lock` — drop the lock so `*-free` models go direct again, and reset the proxy cursor/cooldown
- `/fpr-clean-limit` — clear stale `provider.free-limit` rows, idle outcomes, and the fallback cooldown

Every path is resolved at runtime (XDG/APPDATA config dir, the running store, the module's own location), so
nothing in your `opencode.json` records a repository, home, or lock path. Servers without the command API
(opencode < 2.5) simply get no slash commands; `bun run clean-limit` remains the CLI equivalent.

### Fallback when the free tier is exhausted

The anonymous free tier can be limited globally (a daily quota no proxy rotation can lift). Set an OpenAI-compatible fallback and the plugin re-issues the same chat request there when the direct and proxy paths both return a limit:

```json
{
  "fallbackUrl": "https://api.kilo.ai/api/gateway",
  "fallbackModel": "auto"
}
```

With `"auto"` the plugin fetches the provider's `/models`, scores every free model with the same weights as the
command-code gateway ([models.dev](https://models.dev) benchmarks, reasoning +20, tools +10, context up to +12),
and picks the best candidate **at or above the original model's score** first. A candidate that advertises the
reasoning parameters the request is using (`reasoning_effort`/`reasoning`/`thinking`) is preferred at the same
score tier. If nothing reaches the original score, an `auto`-routing model is preferred; only then the highest
remaining candidate. A concrete model id keeps the old fixed behavior.

OpenCode encodes a model variant (e.g. `variant: "max"`) as provider-specific fields. On an auto-selected model
the plugin adapts them to the provider's `supported_parameters`: `reasoning_effort` is kept when supported,
translated to `reasoning.effort` when only `reasoning` is advertised, and dropped otherwise; unsupported
`thinking`/`reasoningConfig` fields are removed. Concrete `fallbackModel` ids forward the payload verbatim
because their capabilities are unknown. Ranking fetches are cached for 6 hours; `rankingUrl` overrides the catalog.

Only chat-completion JSON requests are eligible; the model id is replaced with the selected fallback model and the request is sent **without** your proxy, client auth headers, or session identifiers. The prompt leaves for that provider, so point `fallbackUrl` at something you trust (for example a local gateway). Empty `fallbackUrl` disables the feature.

## How it works

```
OpenCode ──model.request hook──► rewrite baseURL for *-free models
                                        │
                                        ▼
                         loopback bridge (127.0.0.1)
                                        │
                        Bun fetch({ proxy }) + retry
                                        │
                                        ▼
                              rotating HTTP proxy ──► upstream
```

1. The plugin starts a loopback HTTP server (127.0.0.1 only).
2. It registers `model.request` and `retry` hooks scoped to the `opencode` provider. A `-free` model goes direct until a limit is seen; a `429` makes the `retry` hook take a lock (until the reset time) and force one retry.
3. While the lock is held, the `model.request` hook moves the real upstream base URL into an internal `x-fpr-target` header and points `baseURL` at the bridge. Unlocked requests are left untouched.
4. The bridge rebuilds the upstream URL, relays the request through the proxy pool starting at the persisted `proxyIndex`, retries transient/rate-limit failures on fresh exit IPs, and extends the lock from the proxy's `retry-after` if the proxy path is also limited. If a `fallbackUrl` is configured and the proxy path is still limited, the same chat request is re-issued there with `fallbackModel`; if the fallback is limited too, it is blocked for its reset and the hunt resumes at the next proxy entry.

The `x-fpr-target` header is stripped before anything reaches the upstream.

## Compatibility

- **Runtime:** Bun ≥ 1.1 (OpenCode bundles Bun; this plugin relies on `fetch({ proxy })`, which Bun supports for HTTPS with auth and TLS verification).
- **OpenCode:** the v2 plugin API (`setup(ctx)` + `ctx.session.hook("model.request", …)`).

## Development

```bash
bun install            # also installs the pre-commit hook
bun run check          # biome check (lint + format + imports), read-only
bun run check:fix      # auto-fix formatting/lint
bun run typecheck      # tsc --noEmit (src)
bun run typecheck:test # tsc --noEmit (src + tests)
bun run test           # Vitest unit suite (100% coverage gate)
bun run test:watch     # Vitest in watch mode
bun run test:e2e       # deterministic integration: fake upstream + fake rotating proxy
bun run clean-limit    # clear stale provider.free-limit rows + lock cooldown (backup first)
bun run ci             # biome ci + typecheck + vitest --coverage + e2e (what CI runs)
```

### Testing

- **Unit tests** — [Vitest](https://vitest.dev) (`test/*.test.ts`), enforced at **100%** statements/branches/functions/lines via `vitest.config.ts`. Coverage covers every `src/**` module; the root `index.ts` is a re-export shim and is excluded.
- **Integration tests** — `test/e2e.mjs` (Bun) drives the real plugin through `setup` → hook → bridge against a fake upstream and fake rotating proxy.

Formatting and linting are enforced by [Biome](https://biomejs.dev) (`biome.json`); a pre-commit hook and the GitHub Actions workflow both gate on it.

The test suite spins up a fake upstream (429, 429, 200), a fake proxy, and drives the real plugin through `setup`, the hook, and the bridge — covering retry rotation, gzip bodies, SSE streaming, concurrency, and free-vs-paid routing.

## Releases

Versioning, `CHANGELOG.md`, git tags, and `npm publish` are **fully automated** by [semantic-release](https://semantic-release.gitbook.io) from [Conventional Commits](https://www.conventionalcommits.org): `fix:` → patch, `feat:` → minor, `feat!:`/`BREAKING CHANGE` → major. See [RELEASING.md](./RELEASING.md) for the workflow, required secrets, and — if you develop locally — how to avoid rebase churn after each auto-release commit.

## License

[MIT](./LICENSE)
