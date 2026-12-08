# Releasing

Releases are automated with [semantic-release](https://semantic-release.gitbook.io). No manual version bumps, tags, or `npm publish` — it all derives from **Conventional Commits** on `master`.

## How it works

```
merge/push to master ──► Release workflow ──► Conventional Commits since last tag
                                              │
                        no relevant commits ──┴──► nothing happens
                                              │
                        feat/fix/perf/BREAKING ──► compute next version
                                              │
             ┌────────────────────────────────┼───────────────────────────┐
             ▼                                ▼                           ▼
   bump package.json               prepend CHANGELOG.md              npm publish + git tag
             └──────────── committed back to master by the bot (chore(release): …) ───────────┘
```

| Commit | Release |
| ------ | ------- |
| `fix: …` | patch (1.0.x) |
| `feat: …` | minor (1.x.0) |
| `feat!: …` / body contains `BREAKING CHANGE:` | major (x.0.0) |
| `chore:`, `docs:`, `test:`, `ci:`, `refactor:`, `style:` | **no release** |

The version lives in `package.json`; `CHANGELOG.md` is generated. Both are committed back by the bot with a `chore(release): <version> [skip ci]` message.

## Required secrets

Set these in **Settings → Secrets and variables → Actions**:

| Secret | Purpose |
| ------ | ------- |
| `NPM_TOKEN` | npm **Automation** (or granular *read+write*) token — lets CI publish |
| `GITHUB_TOKEN` | Provided automatically by Actions; no setup needed |

## Fork safety

The Release job is gated on `github.repository == 'shukoilab/opencode-free-proxy-router'`, so **forks never publish** — even if a fork somehow had an `NPM_TOKEN`, the job is skipped entirely. The CI job (lint/types/tests) uses **no secrets** and still runs on fork pull requests, so contributors get green checks without any risk of an accidental release.

## The rebase problem (and the fix)

Because the bot commits the version bump **back to `master`**, your local copy of `master` goes stale after every release. If you commit locally on top of an old `master` and then `git push`, you'll hit `! [rejected] … fetch first` and be forced to reconcile — the "rebase terus menerus" pain.

This is inherent to *any* full-auto-commit-to-master strategy. It is unavoidable that the remote moves; what you can control is **how much it moves** and **how cheaply you reconcile**. Mitigations, in order of impact:

### 1. The bot only touches two files (already configured)

`@semantic-release/git` is scoped to `assets: ["package.json", "CHANGELOG.md"]`. Your source files never conflict with a release commit — only those two files ever drift, and only on lines around the version/changelog head. This is the single biggest reducer of conflict surface.

### 2. Pull before you push (make it automatic)

Never build on a stale `master`. Two low-friction options:

- **Alias** — add to your shell rc:
  ```sh
  alias gpr='git pull --rebase --autostash && git push'
  ```
  Use `gpr` instead of `git push`. Rebasing a *local* branch onto the bot's bump commit is trivial (disjoint files), so `--rebase` never actually conflicts in practice.

- **Git config** — make plain `git pull` rebase by default:
  ```sh
  git config --global pull.rebase true
  git config --global rebase.autoStash true
  ```

### 3. Work on branches, never directly on `master`

Open a PR branch, let CI + review run, squash-merge. `master` only ever receives (a) your squashed feature commit and (b) the bot's release commit. Your local feature branches are unaffected by releases until you merge, and a merge/rebase of a short-lived branch onto two extra commits is cheap.

### 4. If a release commit ever does conflict

It only ever conflicts on `package.json` (`version`) or the top of `CHANGELOG.md`. Resolve by taking the **remote** version of both files — the bot is the source of truth for them:

```sh
git checkout --theirs package.json CHANGELOG.md   # or: git rebase --skip the bump hunk
```

You never need to hand-edit a version; semantic-release computes it.

### What is *not* recommended

- Do **not** disable `@semantic-release/git` to "avoid commits" — then `package.json` in the repo never reflects the published version, and `CHANGELOG.md` goes stale. Worse long-term.
- Do **not** `git push --force` to `master` to "win" — that drops the release commit and can desync npm from the repo.

## Local dry run

```sh
GITHUB_TOKEN=... NPM_TOKEN=... bunx semantic-release --dry-run
```

Prints the version it *would* release and the notes, without committing, tagging, or publishing.
