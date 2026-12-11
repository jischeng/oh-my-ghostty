# OMG 0.26.6 · Ghostty 1.4.1-dev

<!-- Release notes for OMG 0.26.6 -->
OMG 0.26.6 updates Oh My Ghostty since `v0.26.5`.

## Highlights

- **Lossless Undo Close & Configurable Retention (`Cmd+Shift+T` / `Cmd+Z`)**:
  - Added configurable **Close undo retention** (`sessions.closeUndoRetentionMinutes`, default **3 minutes**): closing tabs or split panes suspends their underlying runtime sessions within the retention window so `Cmd+Shift+T` / `Cmd+Z` reattaches the live local/SSH process seamlessly; after expiration, undoing opens a fresh terminal in the same directory and workspace (`ea2f862c7`, `b9e6b3b45`).
  - Routed undone tabs, splits, and windows through `TerminalWorkspaceCoordinator` so they reattach to their original workspace and shared tab layout without detached windows or screen flashes, and remembered each workspace's last local working directory when reopening an emptied workspace (`ea2f862c7`).
  - Cleared `surface.id`-keyed agent attention and Dock states on close, guarded SSH Hook onboarding banners against failed/exited panes, and updated close confirmation copy to reflect the retention window (`ea2f862c7`, `ea4291b8c`).
- **Intent-Driven Sidebar & Inspector Transitions**:
  - Replaced heuristic `wasSelectedInTabGroup` animation checks with explicit toggle generation tracking so the vertical tab sidebar and inspector animate only on direct user toggles (`Cmd+B` / toolbar actions) and snap synchronously on tab switches, workspace switches, and session restores (`e902db700`).
- **Markdown Preview Editor Shortcuts**:
  - Routed `Cmd+W` and editor-level shortcuts cleanly in Markdown Preview mode and unfocused source panes so closing the last Markdown document dismisses the editor and returns focus to the terminal instead of closing the terminal tab (`87fd9aa90`).
- **Agent Status Stability**:
  - Debounced transient background working phase transitions to prevent brief status flicker (`a7338e7b5`).

## Version and distribution

- OMG **0.26.6**, bundle version **86**.
- Ghostty **1.4.1-dev**, revision `7a8ff4d992edd2aad7537e5bef73ec911aa126bf` (unchanged from `0.26.5`).
- Includes the changes since the published `v0.26.5` tag.
- macOS release apps and DMGs are **persistently self-signed; not notarized**.
  macOS Gatekeeper may block the first launch; users who trust the download can
  review and allow it in **System Settings → Privacy & Security**. Do not
  disable Gatekeeper globally. Sparkle updates retain their separate EdDSA
  signature on the universal DMG enclosure.
- The `arm64`, `x86_64`, and `universal` macOS apps bundle the local universal
  relay, mobile support helper, and Linux (`x86_64`, `aarch64`) remote session
  runtime artifacts.
- iOS physical device installation requires signing with the user's own Apple ID
  (a free Personal Team Apple ID works via `OMG-Mobile-0.26.6-ios-installer.tar.gz`,
  or via a sideloader using `OMG-Mobile-0.26.6-ios-unsigned.ipa`).

## Validation

- Routine change-selected quality gates and packaged artifact checks recorded by
  `dist/macos/omg_release.py` (see `.release-build/0.26.6/release-summary.md`).
- Optional `.interactiveDesktop` native drag/focus suites, XCUITest, and full TCC
  upgrade experiments were **not run** unless explicitly noted above.
