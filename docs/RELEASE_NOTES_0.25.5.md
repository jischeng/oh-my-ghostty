# OMG 0.25.5 · Ghostty 1.4.1-dev

OMG 0.25.5 improves background task status recognition across OSC 7501 and Agent hooks, adds on-demand Agent quota inspection in the Info pane, adds Devin CLI and Trae CLI integrations, and refines native macOS UI controls.

## Highlights

### Background Agent Task Status Recognition

- **OSC 7501 child task phase inference.** Non-empty child `id` records (`working`) emitted under an active root/ancestor OSC 7501 session (such as Claude Code background tasks and subagents) are now recognized as `background` phase (purple breathing indicator) without clearing unacknowledged root `done` or `error` states.
- **Tier 1 / Tier 2 background arbitration.** Active Tier 2 Hook `working(background)` subagents now surface over same-agent Tier 1 `done` / `idle` states—and over waiting root `working` states when the Tier 2 root Hook has already settled (`done`/`idle`), enabling purple background indicators for Antigravity (`agy`) subagents and Codex subagents.
- **Codex subagent hooks.** Registered `SubagentStart` and `SubagentStop` hooks for Codex (`hookVersion` bumped to `18`).

### Agent Quota Inspection & Integrations

- **On-demand Agent quota in Info pane.** Displays live Agent quota usage in the Inspector Info pane, with `agy usage --json` support, 15-minute shared auto-refresh gated on active foreground windows, an explicit Antigravity manual toggle, and Claude hook host-guard hardening so compatible CLIs do not misreport as Claude Code.
- **Devin CLI & Trae CLI integrations.** Added Devin CLI and Trae CLI agent manifests, hooks, and official Trae monochrome SVG icon.

### macOS Native UI Refinements

- **Native Markdown mode switcher.** Replaced the custom Markdown preview mode toggle in the editor with a native `NSSegmentedControl`.
- **Background Sessions popover layout.** Pinned the Background Sessions document view width to its scroll content view to prevent horizontal clipping and layout drift.

## Version and distribution

- OMG **0.25.5**, bundle version **74**.
- Ghostty **1.4.1-dev**, revision `7a8ff4d992edd2aad7537e5bef73ec911aa126bf` (unchanged from `0.25.4`).
- Includes the changes since the published `v0.25.4` tag.
- macOS release apps and DMGs are **persistently self-signed; not notarized**.
  macOS Gatekeeper may block the first launch; users who trust the download can
  review and allow it in **System Settings → Privacy & Security**. Do not
  disable Gatekeeper globally. Sparkle updates retain their separate EdDSA
  signature on the universal DMG enclosure.
- The `arm64`, `x86_64`, and `universal` macOS apps bundle the local universal
  relay, mobile support helper, and Linux (`x86_64`, `aarch64`) remote session
  runtime artifacts.
- iOS physical device installation requires signing with the user's own Apple ID
  (a free Personal Team Apple ID works via `OMG-Mobile-0.25.5-ios-installer.tar.gz`,
  or via a sideloader using `OMG-Mobile-0.25.5-ios-unsigned.ipa`).

## Validation

- Routine change-selected quality gates and packaged artifact checks recorded by
  `dist/macos/omg_release.py` (see `.release-build/0.25.5/release-summary.md`).
- Optional `.interactiveDesktop` native drag/focus suites, XCUITest, full TCC or
  Sparkle UI upgrade experiments, Rosetta `x86_64` execution, and live remote
  Linux host containment checks were **not run** unless explicitly noted above.
