# OMG 0.25.7 · Ghostty 1.4.1-dev

OMG 0.25.7 updates Oh My Ghostty since `v0.25.6`.

## Highlights

- **SSH session agent quota in Inspector**: Display subscription quota for Codex, Claude Code, and Antigravity sessions running over SSH in the right Info pane, with per-host cache isolation, remote Codex reset-card consumption, and opt-in remote Claude status line setup (`fa3a6154e`).
- **Quota account & plan layout**: Show the subscription plan capsule badge (`Plus`, `Pro`, `Max`, `Ultra`) next to the account email row, and populate account email from `codex app-server` and Claude's `.claude.json` metadata (`fec978fb6`).

## Version and distribution

- OMG **0.25.7**, bundle version **76**.
- Ghostty **1.4.1-dev**, revision `7a8ff4d992edd2aad7537e5bef73ec911aa126bf` (unchanged from `0.25.6`).
- Includes the changes since the published `v0.25.6` tag.
- macOS release apps and DMGs are **persistently self-signed; not notarized**.
  macOS Gatekeeper may block the first launch; users who trust the download can
  review and allow it in **System Settings → Privacy & Security**. Do not
  disable Gatekeeper globally. Sparkle updates retain their separate EdDSA
  signature on the universal DMG enclosure.
- The `arm64`, `x86_64`, and `universal` macOS apps bundle the local universal
  relay, mobile support helper, and Linux (`x86_64`, `aarch64`) remote session
  runtime artifacts.
- iOS physical device installation requires signing with the user's own Apple ID
  (a free Personal Team Apple ID works via `OMG-Mobile-0.25.7-ios-installer.tar.gz`,
  or via a sideloader using `OMG-Mobile-0.25.7-ios-unsigned.ipa`).

## Validation

- Routine change-selected quality gates and packaged artifact checks recorded by
  `dist/macos/omg_release.py` (see `.release-build/0.25.7/release-summary.md`).
- Optional `.interactiveDesktop` native drag/focus suites, XCUITest, and full TCC
  upgrade experiments were **not run** unless explicitly noted above.
