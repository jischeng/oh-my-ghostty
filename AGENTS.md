# OMG 1.0 Agent Development Guide

This repository branch (`nex/main` line) is **OMG 1.0**, rebuilt on [huacnlee/nex](https://github.com/huacnlee/nex) using **NSH + TSX + Rust**.

> **Important:** Always base OMG 1.0 work on `nex/main` (`origin/nex/main`). Do **not** use or merge the legacy OMG 0.x `main` branch.

Read before making changes:
- [docs/omg-1.x.md](docs/omg-1.x.md) — product direction, architecture boundaries, priorities, and acceptance criteria
- [docs/CLOUD_DEVELOPMENT.md](docs/CLOUD_DEVELOPMENT.md) — Cloud container architecture, caches, GUI/SSH verification, and Mac sync workflow
- [CONTRIBUTING.md](CONTRIBUTING.md) — Nex layout, design rules, and commit title format
- [docs/DESIGN.md](docs/DESIGN.md) — UI tokens and interaction rules

## Cloud-First Development Model

All routine development, compilation, unit/integration testing, headless UI testing, Linux GTK4 GUI screenshot verification, and isolated SSH/`omgd` verification run directly on Cloud inside the Ubuntu 24.04 Docker container (`omg-dev-ubuntu24`). Local Mac is reserved for pulling verified branches, macOS native UX acceptance, and final releases.

### Workspace & Branch Rules

- Cloud environment root: `/home/chengjisheng/omg-dev`
- Use native Git to manage topic branches and worktrees. Create an isolated directory with a unique name under `/home/chengjisheng/omg-dev/worktrees/`. Pre-provisioned slots are optional. Use `omg-dev` for the environment, builds and tests.
- Start from the latest Cloud `origin/nex/main`. For example, from the primary clone:
  ```sh
  git fetch --no-tags origin nex/main
  git worktree add --no-track -b nex/my-topic ../worktrees/my-topic origin/nex/main
  cd ../worktrees/my-topic
  ```
- Cloud's `origin` remote is the local bare hub `/home/chengjisheng/omg-dev/origin.git` (safe for sharing commits across worktrees and syncing to Mac). `nex-upstream` push is `DISABLED`.
- **Never push to GitHub** without explicit user authorization.
- Never disturb sibling worktrees or uncommitted changes in other worktrees.

## Standard Commands (`omg-dev`)

`omg-dev` is on `PATH` on Cloud (`~/.local/bin/omg-dev` -> `/home/chengjisheng/omg-dev/bin/omg-dev`) and also lives in each worktree at `./scripts/cloud/omg-dev`. It automatically executes inside `omg-dev-ubuntu24`, maps your current worktree to its own isolated `CARGO_TARGET_DIR` (`/home/chengjisheng/omg-dev/targets/<slot>`), shares Cargo/`sccache`/`libghostty-vt.a`/NSH caches, and defaults to `OMG_BUILD_JOBS=4` so 5+ agents can build in parallel safely.

| Task | Command |
| --- | --- |
| Environment & container status | `omg-dev status` |
| Start / stop Cloud dev containers | `omg-dev up` / `omg-dev down` |
| TypeScript 7 + Rust check (`nsh check`) | `omg-dev check` |
| Build `nexd` + check app (`debug` / `release`) | `omg-dev build` / `omg-dev build release` |
| All Rust unit & integration tests | `omg-dev test-rust` |
| Targeted Rust crate test | `omg-dev test-rust nex-core` / `nex-native` / `nexd` |
| Isolated `omgd` inline-viewer integration test | `omg-dev test-rust omg-ssh` |
| Full headless NSH test suite (all suites) | `omg-dev test-headless` |
| Targeted headless test file(s) | `omg-dev test-headless tests/omg-ssh.test.tsx` |
| Real Linux GTK4 GUI interactive tests (Xvfb) | `omg-dev test-gui` (or pass specific test files) |
| Real Linux GTK4 GUI smoke + 4 PNG screenshots | `omg-dev gui-smoke` |
| Isolated SSH target connectivity check | `omg-dev ssh-test` |
| Real E2E `nexd omg-ssh omg-ssh-test` PTY test | `omg-dev ssh-omgd-e2e` |
| Simulate SSH network drop for `N` seconds | `omg-dev ssh-cut 3` |
| Full pre-handoff verification gate | `omg-dev verify` |
| Interactive shell inside Ubuntu 24.04 container | `omg-dev shell` |
| Run arbitrary command in container build env | `omg-dev exec <cmd...>` |
| Inspect cache/target sizes & `sccache` hits | `omg-dev cache-stats` |

Override build concurrency for a solo heavy build with `OMG_BUILD_JOBS=12 omg-dev check`.

## Isolation & Safety Boundaries

- **Never touch Cloud host services or user state:** do not modify host `~/.omg`, `~/.ssh`, `~/.local/share/oh-my-ghostty`, host `sshd`, running `rex`, running `omgd`, or unrelated Docker containers.
- `omg-dev-ubuntu24` mounts **only** `/home/chengjisheng/omg-dev` and uses an isolated container home `/home/chengjisheng/omg-dev/home`.
- All headless and GUI tests run with fresh temporary `NEX_HOME`, `XDG_CONFIG_HOME`, `NEX_NO_DAEMON=1`, and `SHELL=/usr/bin/zsh`.
- For SSH and `omgd` remote verification, always target the isolated container alias `omg-ssh-test` (`omg-ssh-target`), never the Cloud host or external servers.

## Code, Protocol & Commit Conventions

- Follow `docs/omg-1.x.md` architecture boundaries: keep Nex core clean, keep OMG features modular, and never fall back to local execution when a remote host connection is lost or uncertain.
- If you add requests to `crates/nex-core/src/proto.rs`, append new variants at the end of `Request` (postcard encodes discriminants by position).
- Commit subject format follows `CONTRIBUTING.md`:
  ```text
  <area>: <Imperative summary starting with a capital letter>
  ```
  Areas include `panes`, `sidebar`, `toolbar`, `palette`, `settings`, `terminal`, `server`, `session`, `plugins`, `git`, `cloud`, `docs`, `ci`. Do not use `feat:`/`fix:`/`chore:` prefixes.
- At task completion, commit only your scoped changes on your `nex/<topic>` branch, run `omg-dev verify` (plus `omg-dev gui-smoke` for UI changes or `omg-dev ssh-omgd-e2e` for remote changes), and push to Cloud's local `origin`:
  ```sh
  git push origin HEAD
  ```
