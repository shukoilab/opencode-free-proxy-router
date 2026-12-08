# Contributing

Thanks for taking the time to improve **opencode-free-proxy-router**.

## Development setup

Requires [Bun](https://bun.sh) ≥ 1.1.

```bash
git clone https://github.com/shukoilab/opencode-free-proxy-router.git
cd opencode-free-proxy-router
bun install
```

## Before you open a PR

Run the full CI check locally — it must pass:

```bash
bun run ci      # biome ci + typecheck (src+tests) + vitest --coverage + e2e
```

Individual commands:

```bash
bun run lint           # biome lint
bun run format         # biome format --write
bun run check          # biome check (lint + format + import sort), read-only
bun run check:fix      # biome check --write (auto-fix)
bun run typecheck      # tsc --noEmit (src)
bun run typecheck:test # tsc --noEmit (src + tests)
bun run test           # Vitest unit suite (100% coverage gate)
bun run test:e2e       # deterministic integration suite
```

Unit tests run under [Vitest](https://vitest.dev) and must keep **100%** coverage (`vitest.config.ts` thresholds). New source logic needs unit tests in `test/*.test.ts` covering every branch. The integration suite (`test/e2e.mjs`) remains for end-to-end bridge behavior.

A pre-commit hook (installed via `bun install` → `prepare`) runs Biome on staged files and typechecks before each commit. If it does not activate, run `git config core.hooksPath .githooks` once.

## Project layout

```
index.ts        re-export entry (package main)
src/config.ts   free-proxy-router.json + env loading and validation
src/limit.ts    rate-limit lock (retry-after parsing, file-backed store)
src/relay.ts    proxy fetch + retry, request/response relay, header handling
src/bridge.ts   loopback HTTP server
src/index.ts    plugin setup: start bridge, register model.request + retry hooks
test/e2e.mjs    deterministic tests (fake upstream + fake proxy)
```

## Guidelines

- **Keep the scope tight.** This plugin does one thing: route `*-free` models through a proxy with retry. Changes that widen it need a clear rationale in the issue first.
- **Add a test.** New behavior needs a deterministic case in `test/e2e.mjs`. Do not weaken or skip existing assertions.
- **Preserve invariants.** Only `-free` model ids are proxied; the bridge stays on `127.0.0.1`; the `x-fpr-target` header never reaches the upstream; hop-by-hop and `content-encoding`/`content-length` are stripped from relayed responses.
- **No secrets.** Never commit a real proxy URL or credentials. The plugin writes `free-proxy-router.json` into opencode's config dir on first run — that file holds your proxy, so keep it out of version control.

## Config resolution

The plugin looks for `free-proxy-router.json` in opencode's config dir (`$XDG_CONFIG_HOME/opencode` on Linux, `~/Library/Application Support/opencode` on macOS, `%APPDATA%\opencode` on Windows), falling back to a legacy `config.json` next to the package, then `OPENCODE_FREE_*` env vars override either.
- **Style.** Formatting and linting are enforced by [Biome](https://biomejs.dev). Run `bun run check:fix` before committing; the pre-commit hook and CI both run `biome ci`.

## Commit messages

Commit messages **drive releases** — this project uses [Conventional Commits](https://www.conventionalcommits.org) and [semantic-release](https://semantic-release.gitbook.io). Use a Conventional Commit prefix:

| Prefix | Effect on release |
| ------ | ----------------- |
| `fix: …` | patch bump |
| `feat: …` | minor bump |
| `feat!: …` or body with `BREAKING CHANGE:` | major bump |
| `chore:` · `docs:` · `test:` · `ci:` · `refactor:` · `style:` | no release |

Merging a PR to `master` runs the [Release workflow](./.github/workflows/release.yml): it bumps `package.json`, regenerates `CHANGELOG.md`, tags, and publishes to npm. See [RELEASING.md](./RELEASING.md).

> Developing locally on `master`? The bot commits the version bump back to `master` after each release, so pull before you push. See the "rebase problem" section in [RELEASING.md](./RELEASING.md) for the one-line fix (`git pull --rebase --autostash`).

## Reporting bugs & suggesting features

Open an issue with reproduction steps and your environment (Bun version, OpenCode version). For security issues, follow [SECURITY.md](./SECURITY.md) instead.

## Code of Conduct

By participating you agree to follow the [Code of Conduct](./CODE_OF_CONDUCT.md).
