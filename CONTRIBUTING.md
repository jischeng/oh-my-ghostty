# Contributing to OMG 1.x

See [the OMG plan](docs/omg-1.x.md) for branch, runtime, and release decisions.
The upstream notes below describe the Nex baseline. The development app uses
`omg-nex-dev` for its default data and plugin directories; release builds
(`scripts/package-omg-release.sh`) compile in `omg` and `com.jischeng.omg`. Upstream publishing
jobs are disabled here.

For protocol 10, use the [remote runtime guide](docs/remote-runtime.md) to build
omgd, package the macOS development app and run the isolated OpenSSH tests.
The remote runtime is independent of the app installed on the developer's Mac.

## Nex upstream notes

Nex is a TSX app on [NSH](https://nsh.dev) with Rust of its own: a session server and a libghostty terminal view.

## Design follows Rex

Nex is a clone of [Rex](https://www.superlogical.com/rex). Its interaction design and UI design follow Rex on purpose:
layout, spacing, colours, controls, tabs and their hover and close buttons, menus, shortcuts and how each of them
behaves. Rex's screenshots and the specs in `docs/design` are the reference.

We don't accept changes to Rex's design, even when they look like an improvement: a pull request that makes Nex look
or behave differently from Rex will be closed. Welcome instead:

- Fixes where Nex differs from Rex. Show the Rex screenshot, or the spec in `docs/design`, it should match.
- Bug fixes and performance work that leave the design as it is.
- Platform support Rex lacks (Windows, Linux), kept as close to Rex's look and feel as the platform allows.

## Layout

```text
App.tsx                 the app root: windows, shortcuts, overlays
src/ui/                 the design system: tokens, icons, buttons, controls, forms, popover chrome, marks, dialogs
src/nex/                the session server's model and typed requests (TSX side)
src/state/              settings, themes, commands (every action and its shortcut), closing rules, notices
src/workspace/          toolbar (session pill, tabs), panes placed from the layout, titles
src/overlays/           command palette and its pages, session switcher, activity, find bar, notices
src/settings/           the Settings window and its pages, the theme editor
src/onboarding/         first-run onboarding
src/diagnostics/        the Diagnostics window (Developer mode): the terminal traffic trace
ext/nex-native/         the app's Rust (nshm): the connection, NexTerminal (the libghostty terminal view), stats
crates/nex-core/        protocol, libghostty emulator wrapper, split layouts, the session server, the client
crates/nexd/            the session server as its own process
website/                the website, and the address the installers are served from
docs/design/            Rex's design, measured from its screenshots
docs/DESIGN.md          the design system and motion inventory
docs/performance.md     benchmarks and how to rerun them
```

## How it works

- **Session server** (`nex-core::server`). It runs inside the app, or as `nexd` when installed, so programs outlive
  the window. Each pane is a program in a pseudo-terminal (ConPTY on Windows) with an emulator thread owning its
  libghostty terminal: it answers the program's queries, records title, directory (OSC 7), prompts (OSC 133),
  notifications (OSC 9/777), progress (OSC 9;4) and activity (OSC 7501), and streams output to the app. Attaching
  sends a libghostty snapshot ordered before the live stream, so every byte arrives once.
- **Terminal view** (`ext/nex-native`). Output feeds a libghostty terminal on the engine thread; at most once per
  display frame its render state says which rows changed, and only those rows' canvases are drawn again. Text is
  placed by cell; box drawing is drawn as shapes. Keys, mouse and paste are encoded by libghostty; selection uses
  its gestures and search its incremental search. Terminal bytes never reach JavaScript.
- **Interface** (TSX). Built only from `src/ui` and the theme tokens in `theme.json`; see `docs/DESIGN.md`.

## Commands

```sh
nsh check                    # cargo check + TypeScript
nsh run                      # the app (Win32 on Windows)
scripts/demo.sh              # demo mode for recording (scripts/demo.ps1 on Windows), see below
NEX_HOME=$TMP/nex NEX_NO_DAEMON=1 nsh test        # headless behavior tests, isolated from your own sessions
nsh test tests/visual.test.tsx --target windows   # screenshots of the real window
cd crates/nex-core && cargo test                  # core: protocol, emulator, layout, server
cd ext/nex-native && cargo test                   # terminal view: paint, keys
cd crates/nexd && cargo build --release           # the session server; put nexd beside the app or on PATH
```

Demo mode (`scripts/demo.sh`, `scripts/demo.ps1`) builds `crates/nex-demo` and starts Nex with `NEX_DEMO` naming it,
on a throwaway `NEX_HOME` and server: three sessions of scripted work around NSH (an agent working on it beside an
introduction to it and its example app hot reloading, packaging for six platforms, git), an agent waiting for a
permission (Enter answers it), a deploy. Nothing of your own sessions, paths or host name shows.

Environment: `NEX_HOME` (where the server writes its endpoint), `NEX_NO_DAEMON` (never start `nexd`),
`NEX_SHELL` (the shell new panes start), `NEX_SERVER_BIN` (where `nexd` is), `NEX_REX_LISTEN` (Rex control
endpoints, like `nexd --rex-listen`), `NEX_REX_ALLOW_ANONYMOUS` (allow non-loopback TCP Rex listeners).

`nexd --rex-listen unix://PATH` (or `HOST:PORT`, plus `--rex-allow-anonymous` for non-loopback TCP) serves the Rex
control API and terminal data stream (`rex.data.terminal.v1`) for the `rex` CLI and Rex app. The Rex protocol has no
transport authentication; keep TCP listeners on loopback or behind a trusted tunnel. The endpoint also appears in
`nexd --status`.

On Windows MSVC, libghostty-vt's prebuilt library links with `rust-lld` (`.cargo/config.toml`); no Zig is needed.

On Windows, Nex runs shells through the current ConPTY (Microsoft's `conpty.dll` and `OpenConsole.exe`), not the one
Windows ships, which mangles a prompt's OSC 133 marks (Nushell then scrolls the screen a line per key typed).
`scripts/fetch-conpty.sh <dir>` puts it beside a program: the release does it for `Nex.exe`; do it once for the
development host (`.nsh/rust/target/debug`) and beside `nexd.exe` when you install it.

## Releases

A tag `vX.Y.Z` builds the packages and publishes the release (`.github/workflows/release.yml`), with the updater's
manifest: `latest.json`, signed with the key whose public half is `nsh.json`'s `updater.publicKey`. Installed apps
check it at `releases/latest/download/latest.json` and refuse an unsigned or altered one. The secret half is the
repository secret `NEX_UPDATE_KEY` (the text of `nsh keygen`'s `.secret` file); keep a copy offline: a new key means
installed apps stop updating until they are reinstalled.

## Website

`website/` is https://huacnlee.github.io/nex/ (Astro, with [Bun](https://bun.sh)): `bun install`, then `bun run dev`,
`bun run build` and `bun run test`. `.github/workflows/website.yml` publishes it from `main`. It serves the repository's
own `install.sh` and `install.ps1`.

## Rules

- Build interfaces from `src/ui`; a missing look becomes a `ui` variant first. File names in `src/ui` are lowercase.
- Colours come from theme tokens; never raw hex in presentation code (a theme's own colours are data).
- Show only what works: no controls that do nothing.
- Every action is a command in `src/state/commands.ts`, with a shortcut where Rex has one, and in the palette.
- Don't copy code from other Rex clients; Rex's screenshots and the specs in `docs/design` are the reference.

## Pull requests

Every change goes through a topic branch and a pull request, releases and CI fixes included. Never push to `main`
directly or bypass the required checks.

Submit **one pull request that does one thing**: it is easier to review and faster to merge. A refactor needed to
fix a fault at its root is part of that one thing (reproduce the defect, trace the faulty state to its origin,
migrate the callers and remove the paths it made obsolete); unrelated refactors, clean-up and formatting are not.
Don't paper over a fault with retries, swallowed errors or guards you can't explain.

AI-assisted contributions are welcome, including pull requests whose code was entirely generated. What matters is
that the change is needed, follows the existing patterns and the rules above, and is tested; the contributor is
responsible for the result. Before opening one:

- The problem is real and the change is necessary.
- It is tested at the layer that owns the behavior: `nsh test` for the interface (`tests/`, `App.test.tsx`),
  `cargo test` for `crates/nex-core` and `ext/nex-native`.
- A visible change has before / after screenshots of the real window (`--target windows` or `macos`), and, where it
  follows Rex's design, the screenshot in `docs/screenshots` it was measured against.
- The pull request title says what changed for someone using Nex: release notes are made from pull request titles.

The description follows `.github/pull_request_template.md`. A change to the session server's protocol
(`crates/nex-core/src/proto.rs`) says so: new requests are appended at the end of `Request` (postcard numbers them by
position), and a running `nexd` must be restarted for the app to use them.

## Commits and pull request titles

Commit subjects and pull request titles name the area first, then say what changed as an imperative sentence:

```
<area>: <What the change does>
```

- The area is the part of Nex the change is mostly about, in lower case: `panes`, `sidebar`, `toolbar`, `palette`,
  `settings`, `onboarding`, `keymap` (commands and shortcuts), `theme` (tokens and colours), `ui` (the design
  system in `src/ui`), `terminal` (`ext/nex-native`), `server` (`crates/nex-core`, `nexd`), `windows`, `macos`,
  `update`, `docs`, `ci`. Name one area only: when a change spans several, name the part it is mostly about.
- The sentence starts with a capital letter, uses the imperative mood, has no trailing period and fits in about 72
  characters with its area. It says what the change does for someone using Nex, not which files moved:
  `panes: Dock a pane dragged onto another's edge`, not `panes: Update Panes.tsx`.
- No conventional prefixes (`fix:`, `feat:`, `chore:`). Pull requests are squash merged and GitHub appends their
  number: `sidebar: Resize by dragging its edge (#12)`.
- The body (optional for small changes) explains why, wrapped at 72 columns: the problem, the approach and what it
  costs.

Examples:

```
panes: Dock a pane dragged onto another's edge, or swap with its middle
sidebar: Slide open and closed, and resize by dragging its edge
keymap: Show Super in Omarchy's shortcuts whatever key stands in for it
terminal: Drag the pane when Super is held instead of selecting text
server: Add DockPane to move a pane beside another
windows: Toggle full screen with the window's own mode
```
