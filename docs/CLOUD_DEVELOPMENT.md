# OMG 1.0 Cloud Development & Verification Environment

This document describes the Cloud-hosted development, compilation, verification, Linux GUI testing, multi-agent worktree, and isolated SSH/`omgd` environment for **OMG 1.0** (`nex/main` line: NSH + TSX + Rust).

**Operating model:** Develop, compile, test, and integrate directly on Cloud. Local Mac only fetches verified branches from Cloud for macOS native UX acceptance and final release packaging. No live bidirectional file sync is required.

---

## 1. Directory Layout on Cloud

All OMG 1.0 Cloud infrastructure lives under a single isolated root `/home/chengjisheng/omg-dev` so it never interferes with Cloud host business workloads, `~/.omg`, `~/.ssh`, `rex`, or live `omgd` services.

```text
/home/chengjisheng/omg-dev/
├── origin.git/                 # Bare Git hub (HEAD -> nex/main). Cloud origin & Mac sync endpoint; NO GitHub push remote
├── repo/                       # Primary clone tracking origin/nex/main (worktree parent; nex-upstream push DISABLED)
├── worktrees/
│   ├── cloud-dev/              # Infrastructure branch (nex/cloud-dev)
│   ├── agent-1/                # Pre-provisioned parallel agent worktree 1
│   ├── agent-2/                # Pre-provisioned parallel agent worktree 2
│   ├── agent-3/                # Pre-provisioned parallel agent worktree 3
│   ├── agent-4/                # Pre-provisioned parallel agent worktree 4
│   └── agent-5/                # Pre-provisioned parallel agent worktree 5
├── targets/                    # Per-worktree isolated Cargo target directories (CARGO_TARGET_DIR)
│   ├── cloud-dev/
│   ├── agent-1/ ... agent-5/
│   └── repo/
├── cache/                      # Shared read/write caches across all worktrees
│   ├── cargo/                  # Shared CARGO_HOME (crates.io index & sources)
│   ├── sccache/                # Shared sccache disk cache (20 GiB max)
│   ├── ghostty-vt-1.0.1/       # Shared prebuilt static libghostty-vt.a (skips Zig rebuilds)
│   ├── zig/                    # Shared ZIG_GLOBAL_CACHE_DIR
│   ├── bun/                    # Shared BUN_INSTALL_CACHE_DIR
│   └── xdg/                    # Shared XDG_CACHE_HOME
├── runtime/
│   └── session-runtime/        # Isolated copy of Linux omgd + libghostty-vt.so.1 + revision (f5befa0053a96cb10078)
├── ssh-test/                   # Isolated ED25519 keypair, known_hosts, and host-side SSH config
├── home/                       # Isolated container HOME (mounted inside omg-dev-ubuntu24)
│   ├── .gitconfig              # Container Git identity & safe.directory
│   ├── .zshrc                  # Empty zshrc so interactive zsh skips first-run wizard in terminal tests
│   ├── .ssh/config             # Defines alias `omg-ssh-test` -> `omg-ssh-target:22`
│   ├── .nsh/                   # Shared NSH modules (nsh-icon, nsh-icon-lucide) & TypeScript 7 binary
│   └── .local/share/fonts/omg/ # Installed MesloLGS & SymbolsNerdFont TTF fonts
├── artifacts/
│   └── screenshots/            # Real Linux GTK4 GUI screenshots saved by `omg-dev gui-smoke`
└── bin/
    └── omg-dev                 # Host dispatcher (also symlinked to ~/.local/bin/omg-dev)
```

---

## 2. Container Architecture & Resource Controls

Cloud host runs Ubuntu 20.04 (32 vCPU / 62 GiB RAM). OMG 1.0 requires Ubuntu 24.04 libraries (`libgtk-4-dev`, `libwebkitgtk-6.0-dev`) matching `.github/workflows/ci.yml`. Two persistent containers run on an isolated Docker bridge network `omg-dev-net`:

| Container | Image | Limits | Network / Mounts | Purpose |
| --- | --- | --- | --- | --- |
| `omg-dev-ubuntu24` | `omg-dev-ubuntu24:latest` | 20 vCPU, 28 GiB RAM, 2 GiB `/dev/shm`, 8192 pids | `omg-dev-net`; mounts **only** `/home/chengjisheng/omg-dev` at identical path, UID/GID `1002:1002` | Build, `nsh check`, Rust tests, Headless tests, Xvfb GTK4 GUI tests |
| `omg-ssh-target` | `omg-ssh-target:latest` | 2 vCPU, 2 GiB RAM, 512 pids | `omg-dev-net` + `127.0.0.1:22220->22`; read-only pubkey & staged `omgd` runtime | Isolated OpenSSH server (`omgtest`) with matching `omgd` runtime & seeded remote Git repos |

**Host path parity:** Mounting `/home/chengjisheng/omg-dev` at the exact same absolute path on host and container with matching UID/GID ensures Git worktree `.git` pointers, compiler paths, and file ownership work identically on both sides without ever exposing the Cloud host's `/home/chengjisheng`.

### Installed Toolchains (`omg-dev-ubuntu24`)

- **OS:** Ubuntu 24.04 LTS
- **NSH:** `0.12.0` (SHA-256 verified, `/opt/nsh/bin/nsh`)
- **Rust:** `stable` (`1.101.0`, `rustfmt`, `clippy`, `/opt/rust`)
- **Zig:** `0.17.1` (SHA-256 verified, `/opt/zig/zig-x86_64-linux-0.17.1`)
- **Bun:** `1.5.0` (`/opt/bun/bin/bun`)
- **sccache:** `0.23.0` (`/usr/local/bin/sccache`)
- **GUI / Xvfb stack:** GTK4, WebKitGTK 6.0, GStreamer, `xvfb`, `openbox`, `xdotool`, `scrot`, `imagemagick`, Mesa software GL/Vulkan (`libgl1-mesa-dri`, `mesa-vulkan-drivers`), MesloLGS Nerd Fonts.

Dockerfiles are version-controlled under [docker/cloud/](../docker/cloud/):
- `docker/cloud/Dockerfile.dev`
- `docker/cloud/Dockerfile.ssh-target`
- `docker/cloud/entrypoint-ssh-target.sh`

---

## 3. Dependency Caching vs. Artifact Isolation (5+ Parallel Agents)

To support 5 or more concurrent agents without lock contention or redundant 10-minute compiles:

1. **Isolated per worktree:**
   - `CARGO_TARGET_DIR=/home/chengjisheng/omg-dev/targets/<slot>`
   - Worktree-local `.nsh/` build metadata
   - Ephemeral `NEX_HOME` and `XDG_CONFIG_HOME` (`mktemp -d`) per test run with `NEX_NO_DAEMON=1`
2. **Shared safely across all worktrees:**
   - `CARGO_HOME=/home/chengjisheng/omg-dev/cache/cargo` (crate downloads & git checkouts)
   - `SCCACHE_DIR=/home/chengjisheng/omg-dev/cache/sccache` (`RUSTC_WRAPPER=sccache`, 20 GiB cap, `CARGO_INCREMENTAL=0`)
   - `GHOSTTY_VT_LIB_DIR=/home/chengjisheng/omg-dev/cache/ghostty-vt-1.0.1` (prebuilt static `libghostty-vt.a`)
   - `HOME=/home/chengjisheng/omg-dev/home` (`~/.nsh/nshms` & TypeScript 7 native binary)
   - `ZIG_GLOBAL_CACHE_DIR` & `BUN_INSTALL_CACHE_DIR`
3. **CPU & memory throttling:**
   - Container hard-capped at 20 vCPU / 28 GiB RAM (leaving 12 vCPU and >30 GiB headroom for Cloud host services and agent processes).
   - `omg-dev` defaults to `CARGO_BUILD_JOBS=4` per worktree (`5 agents × 4 = 20 vCPU`), with `CARGO_PROFILE_DEV_DEBUG=0`. Solo runs can set `OMG_BUILD_JOBS=12`.
4. **Automatic `libghostty-vt` ABI guard:**
   - `omg-dev` only exports `GHOSTTY_VT_LIB_DIR` when `crates/nex-core/Cargo.lock` pins `0.9.0+ghostty-vt.1.0.1` and `cache/ghostty-vt-1.0.1/libghostty-vt.a` exists.
   - If upstream upgrades `ghostty-vt-sys`, `omg-dev` automatically falls back to Zig source compilation; run `omg-dev rebuild-ghostty-vt` once to refresh the shared cache.

---

## 4. Common Commands (`omg-dev`)

Run from inside any worktree on Cloud host **or** inside `omg-dev-ubuntu24`:

```sh
# Status & lifecycle
omg-dev status
omg-dev up
omg-dev down

# Check & build
omg-dev check                           # nsh check (Rust + TypeScript 7)
omg-dev build                           # cargo build nexd + nsh check
omg-dev build release                   # release nexd + nsh build --release

# Rust tests
omg-dev test-rust                       # nex-core + nex-native (--lib) + nexd
omg-dev test-rust nex-core
omg-dev test-rust nex-native
omg-dev test-rust nexd
omg-dev test-rust omg-ssh               # isolated omgd inline-viewer test (unsets LD_LIBRARY_PATH)

# Headless NSH behavior tests (matches .github/workflows/ci.yml)
omg-dev test-headless                   # all headless test files
omg-dev test-headless tests/omg-ssh.test.tsx tests/plugins.test.tsx

# Real Linux GTK4 GUI interactive tests & screenshots (Xvfb)
omg-dev test-gui                        # tests/hover.test.tsx + tests/split-hovered.test.tsx
omg-dev test-gui tests/hover.test.tsx
omg-dev gui-smoke                       # runs scripts/cloud/gui-smoke.test.tsx -> saves 4 PNGs

# Isolated SSH & remote omgd verification
omg-dev ssh-test                        # checks SSH to omg-ssh-target + seeded demo-repo
omg-dev ssh-omgd-e2e                    # real PTY E2E: nexd omg-ssh omg-ssh-test
omg-dev ssh-cut 3                       # drops omg-ssh-target network for 3s then reconnects

# Full pre-handoff gate
omg-dev verify                          # check + test-rust + omg-ssh + headless tests

# Git and caches
git worktree list
omg-dev cache-stats
```

---

## 5. Real Linux GTK4 GUI Testing & Screenshots (Xvfb)

The development image includes `fonts-noto-cjk` so Chinese filenames can be checked visually. On an older image, run `omg-dev exec fc-list :lang=zh family` before reviewing the screens. An empty list means glyphs may be missing even when the text and layout assertions pass. Use an isolated Fontconfig directory for that run or a fresh image. Leave shared containers running.

NSH 0.12.0 natively launches an isolated Xvfb display for `--target linux --headless` while rendering the full real GTK4 + WebKitGTK 6.0 window and supporting real pointer hover, split actions, keyboard input, and PNG screenshots (`app.screenshot(...)`).

`omg-dev test-gui` and `omg-dev gui-smoke` automatically set:
- `LIBGL_ALWAYS_SOFTWARE=1`
- `GSK_RENDERER=cairo` (reliable software rendering without GPU/DRI dependency)
- `SHELL=/usr/bin/zsh` (with `~/.zshrc` present so interactive terminal tests behave deterministically)
- Fresh temporary `NEX_HOME` and `XDG_CONFIG_HOME` with `NEX_NO_DAEMON=1`

`omg-dev gui-smoke` runs [scripts/cloud/gui-smoke.test.tsx](../scripts/cloud/gui-smoke.test.tsx) and saves 4 verified RGBA PNGs under `/home/chengjisheng/omg-dev/artifacts/screenshots/<worktree>/`:
1. `01-main.png` — main window with live `zsh` PTY output (`OMG_CLOUD_LINUX_GUI_OK`)
2. `02-split.png` — side-by-side split pane with pointer hover revealing inactive pane header controls
3. `03-palette.png` — Command Palette overlay with filter match (`splr` -> Split Pane Right)
4. `04-settings.png` — OMG `1.0.0-alpha.2` Settings window with OMG icon and navigation sidebar

To inspect screenshots on Mac:
```sh
scp 'cloud:~/omg-dev/artifacts/screenshots/cloud-dev/*.png' /tmp/omg-shots/
```

---

### Integrated extension tests

Run these from the dedicated worktree after `omg-dev verify`. Only the development container and the isolated `omg-ssh-test` alias participate.

```sh
omg-dev test-gui
omg-dev gui-smoke
omg-dev ssh-omgd-e2e
omg-dev test-rust nexd --test quick_input_ssh -- --ignored
omg-dev exec bun tests/agent-quota-probes.mjs --ssh
omg-dev exec bash scripts/cloud/test-extensions.sh --local
omg-dev exec bash scripts/cloud/test-extensions.sh
```

The last two commands launch the real App under GTK4 + Xvfb and write PNGs to the worktree's `.nsh/extensions/`. The local run uses a temporary foreground executable outside PATH to check one completion against two queued messages. It also exercises Settings, a 560 × 380 window and the 520 × 320 minimum with a sidebar. The SSH run checks Git, expanded diff, pane input, queue confirmation and host-isolated quota. It uses a private ProxyCommand to interrupt only its own SSH traffic. The local percentages are synthetic. Leave the shared test network and both containers running.

---

## 6. Isolated SSH & `omgd` Testing Environment

`omg-ssh-target` is a dedicated Ubuntu 24.04 OpenSSH container on `omg-dev-net` (also bound on loopback `127.0.0.1:22220` only).

- **Test user:** `omgtest` (pubkey-only auth using `/home/chengjisheng/omg-dev/ssh-test/id_ed25519`)
- **Container SSH alias:** `omg-ssh-test` (preconfigured in `/home/chengjisheng/omg-dev/home/.ssh/config`)
- **Staged remote `omgd` runtime:** `/home/omgtest/.local/share/oh-my-ghostty/session-runtime/versions/f5befa0053a96cb10078/` (matching local staged `OMG_RUNTIME_DIR=/home/chengjisheng/omg-dev/runtime/session-runtime`)
- **Seeded remote Git repos for remote Git Inspector testing:**
  - `/home/omgtest/repos/demo-repo` (`main` branch with modified `note.txt`)
  - `/tmp/omg-same-path-test` (`remote-branch`, for local-vs-remote same-path identity conflict tests)
- **Fault injection:** run `omg-dev ssh-cut 5` from the Cloud host while an `omgd` remote session is active to test real TCP partition & reconnect recovery.

### Portable CI and real SSH coverage

GitHub-hosted runners have no private SSH target, test key or staged runtime.
Plain `cargo test` builds the Unix cases and reports those requiring the live
target as ignored. The NSH suites use [cloud-ssh.ts](../tests/cloud-ssh.ts)
to mark only cases that need the isolated host as skipped. The protocol,
mocked failure, local filesystem and local UI cases run on ordinary CI.

Run `omg-dev isolated-ssh verify` before handoff. The wrapper enables the
`cloud-ssh-tests` feature for nexd and the container HOME selects live NSH
cases. A missing target in Cloud still fails the integration tests.
No production SSH credentials are needed on either set of runners.

### Independent SSH capacity for parallel worktrees

Use a private host when other worktrees are consuming the shared `omgd`
session quota. The command starts a short-lived `omgd host` under a fresh
temporary directory on **omg-ssh-test**, runs the requested suite, then
checks that this directory was removed. The existing host stays up.
No shared SSH configuration, network, or other worktree is changed.

```sh
omg-dev isolated-ssh verify
omg-dev isolated-ssh test-rust nexd --test remote_reliability_lifecycle
omg-dev isolated-ssh test-gui tests/remote-reliability-gui.test.tsx
omg-dev isolated-ssh test-gui scripts/cloud/agent-status.test.tsx scripts/cloud/agent-sessions-ssh.test.tsx
omg-dev isolated-ssh test-file-links
omg-dev exec bash scripts/cloud/test-forge.sh --target linux --headless
omg-dev isolated-ssh test-forge
omg-dev isolated-ssh ssh-omgd-e2e
./scripts/cloud/omg-dev exec cargo build --manifest-path crates/nexd/Cargo.toml
./scripts/cloud/omg-dev isolated-ssh test-recovery
./scripts/cloud/omg-dev isolated-ssh test-gui scripts/cloud/workflow.test.tsx scripts/cloud/port-forwarding.test.tsx
```

The [test launcher](../scripts/cloud/isolated-ssh.py) keeps the staged
revision, OpenSSH authentication, actual viewer, relay and PTYs. A temporary
test transport replaces only the runtime state path in the bootstrap command
and refuses an unrecognized command. Rust lifecycle probes query the same
private socket. The negative unreachable-host case is routed to a local failed
proxy without a DNS lookup. This exercises session behavior in isolation.
Run the ordinary `omg-dev ssh-omgd-e2e` as well when testing shared host
discovery or cold startup. Do not clean up other agents' SSH sessions to
make room.

### Linux `LD_LIBRARY_PATH` Note for `omgd`

`crates/nexd` links `ghostty-vt-sys` statically, while `omgd` dynamically loads `$ORIGIN/libghostty-vt.so.1` (OMG's extended `1.0.2-dev` VT runtime). When running `cargo test` from a Zig source build of `ghostty-vt-sys`, Cargo adds `zig-out/lib` (which contains upstream `libghostty-vt.so.1`) to `LD_LIBRARY_PATH`, overriding `omgd`'s ELF `DT_RUNPATH` and causing `VT error -8` (`GHOSTTY_UNSUPPORTED`).

Using `omg-dev` avoids this in two ways:
1. The shared `GHOSTTY_VT_LIB_DIR` cache contains only `libghostty-vt.a` (no `.so`).
2. `omg-dev test-rust omg-ssh` and `omg-dev ssh-omgd-e2e` explicitly unset `LD_LIBRARY_PATH` when invoking `nexd`/`omgd`.

---

## 7. Measured Baseline Performance (Cloud)

| Operation | Cold (no cache) | Warm / Shared Cache | Notes |
| --- | --- | --- | --- |
| Docker images build (`ssh-target` + `dev`) | 7m 26s | — | One-time setup |
| `nsh check` (TypeScript 7 + `nex-native`) | 410s (6m 50s) | **9s** (warm) / **97s** (new cold worktree) | Shared `libghostty-vt.a` + `sccache` cuts new worktree check 4.2x |
| `cargo build nexd` | 188s (3m 08s) | **2s** (warm) / **10s** (new cold worktree) | 18.8x faster on new worktrees |
| `cargo test nex-core` (75 passed, 1 bench ignored) | 46s | ~40s | Mostly runtime of 75 PTY/server tests |
| `cargo test nex-native --lib` (85 passed, 2 ignored) | 50s | ~2s | |
| `cargo test nexd` (19 unit + 1 `start_folder`) | 2s | <1s | |
| `omg-dev test-rust omg-ssh` (1/1 passed) | 3s | **0.8s** test | Isolated PTY + `omgd` bridge + reconnect |
| `omg-dev test-headless` (42/42 files passed) | 10m 36s (incl. 7m 44s first runner build) | **~2m 50s** full / **1–10s** per file | Runner rebuild drops from 3m 59s to 0.4s |
| `omg-dev test-gui` (`hover` + `split-hovered`) | 2m 30s (first Linux GTK4 host build) | **5–7s** per file | Real GTK4 window under Xvfb |
| `omg-dev gui-smoke` (4 RGBA PNG screenshots) | — | **13s** | Main, Split+Hover, Palette, Settings |
| `omg-dev ssh-omgd-e2e` (real SSH to `omg-ssh-target`) | — | **2.1s** | Real OpenSSH + `omgd` remote PTY |
| **5 parallel agents** (`agent-1`..`agent-5` `nexd` build + test) | **17s total wall clock** (0 failures) | ~2s | 4 brand-new cold target dirs concurrently |

---

## 8. Starting an Agent

### Mac session with a Cloud worktree

The agent can stay on the Mac. Start it in the OMG 1.x checkout, read the
project instructions, then use a private Rex session on Cloud for development.
Each agent keeps its own session ID and worktree. The branch checked out by
another Mac session does not select the Cloud base.

```sh
rex hosts
root=/home/chengjisheng/omg-dev
topic=my-unique-topic
session=$(rex -S cloud new "omg-$topic" -c "$root/repo" --json | jq -er .session_id)
rex -S cloud run -s "$session" --focus=false --keep-open --wait --json -c "$root/repo" -- \
  bash -ec 'git fetch --no-tags origin nex/main && git worktree add --no-track -b "nex/$1" "../worktrees/$1" origin/nex/main' bash "$topic"
```

Use the returned `block_ids[0]` for `block`. Repeat this pattern with the
worktree directory for all further commands, recording each new block ID.

```sh
rex -S cloud capture -s "$session" -b "$block" --trim --unwrap
rex -S cloud run -s "$session" --focus=false --keep-open --wait --json \
  -c "$root/worktrees/$topic" -- omg-dev status
```

Close finished command windows with their returned `window_id` when no
longer needed. Keep the session alive while builds are running. Push verified
commits to Cloud's local `origin` and use section 9 for Mac acceptance.

### Agent running directly on Cloud

1. On Cloud create a fresh worktree with a unique name. Pre-provisioned slots are optional. Use a direct child of `worktrees/` so the container can select a dedicated Cargo target directory.

   ```sh
   cd /home/chengjisheng/omg-dev/repo
   git fetch --no-tags origin nex/main
   git worktree add --no-track -b nex/my-topic ../worktrees/my-topic origin/nex/main
   ```

2. Launch Codex from the worktree.

   ```sh
   cd /home/chengjisheng/omg-dev/worktrees/my-topic
   codex
   ```

3. Codex automatically reads `AGENTS.md` in the worktree root and runs all checks/builds/tests via `omg-dev`.

---

## 9. Mac <-> Cloud Git Sync Workflow

No live file synchronization is needed. Exchange code exclusively through Git commits via Cloud's bare hub `/home/chengjisheng/omg-dev/origin.git`.

### One-Time Mac Setup

```sh
cd /Users/chengjisheng/code/test/oh-my-ghostty
git remote add cloud-omg ssh://cloud/home/chengjisheng/omg-dev/origin.git
```

### Migrating a Completed Mac Branch to Cloud

```sh
# On Mac (only committed changes on nex/* branches):
git push --no-tags cloud-omg refs/heads/nex/<topic>:refs/heads/nex/<topic>

# On Cloud:
cd /home/chengjisheng/omg-dev/repo
git fetch --no-tags origin
git worktree add --track -b nex/my-topic ../worktrees/my-topic origin/nex/my-topic
```

### Pulling a Cloud-Verified Branch to Mac for macOS Acceptance & Release

```sh
# On Cloud (inside worktree, after omg-dev verify passes):
git push origin HEAD

# On Mac (in a dedicated Mac acceptance worktree, never touching active worktrees):
git fetch --no-tags cloud-omg
git worktree add ../oh-my-ghostty-accept -b accept/<topic> cloud-omg/nex/<topic>
```

### Updating Cloud `nex/main`

```sh
# Push new nex/main from Mac to Cloud bare hub (safe even while Cloud agents work):
git push --no-tags cloud-omg refs/heads/nex/main:refs/heads/nex/main

# Any Cloud worktree can then rebase onto updated nex/main:
git fetch origin && git rebase origin/nex/main
```

---

## 10. Rebuilding Container Images

If `docker/cloud/Dockerfile.dev` or `docker/cloud/Dockerfile.ssh-target` is updated (for example, bumping NSH or Zig versions):

```sh
cd /home/chengjisheng/omg-dev/worktrees/cloud-dev
docker build -f docker/cloud/Dockerfile.dev \
  --build-arg UID="$(id -u)" --build-arg GID="$(id -g)" --build-arg USERNAME="$(whoami)" \
  -t omg-dev-ubuntu24:latest docker/cloud
docker build -f docker/cloud/Dockerfile.ssh-target \
  -t omg-ssh-target:latest docker/cloud
docker rm -f omg-dev-ubuntu24 omg-ssh-target
omg-dev up
```
