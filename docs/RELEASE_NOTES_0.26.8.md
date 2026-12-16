# OMG 0.26.8 · Ghostty 1.4.1-dev

<!-- Release notes for OMG 0.26.8 -->
OMG 0.26.8 updates Oh My Ghostty since `v0.26.7`.

## Highlights

- **Smooth Split Pane Dragging & Live Resize Grid Overlay**:
  - Avoided replacing existing leaf `NSHostingView.rootView` and redundant `layoutSubtreeIfNeeded()` calls during active split divider drags, and kept divider `node`/`ratio` synchronized in `mouseDragged` (`809781609`).
  - Projected live `columns × rows` from backing size and cell metrics in `SurfaceResizeOverlay` while deferred split resizes are in flight (`809781609`).
- **Cross-Tab Detached Daemon Isolation (`codex app-server`)**:
  - Required explicit `--pid` hook owners to belong to the target pane's PTY session ancestry and blocked non-Hermes events from detached daemons outside the PTY session, preventing shared background daemons such as `codex app-server --managed-daemon` from overwriting another tab's sidebar title, agent icon, or resume metadata (`94903e00a`).

## Version and distribution

- OMG **0.26.8**, bundle version **88**.
- Ghostty **1.4.1-dev**, revision `7a8ff4d992edd2aad7537e5bef73ec911aa126bf` (unchanged from `0.26.7`).
- Includes the changes since the published `v0.26.7` tag.
- macOS release apps and DMGs are **persistently self-signed; not notarized**.
  macOS Gatekeeper may block the first launch; users who trust the download can
  review and allow it in **System Settings → Privacy & Security**. Do not
  disable Gatekeeper globally. Sparkle updates retain their separate EdDSA
  signature on the universal DMG enclosure.
- The `arm64`, `x86_64`, and `universal` macOS apps bundle the local universal
  relay, mobile support helper, and Linux (`x86_64`, `aarch64`) remote session
  runtime artifacts.
- iOS physical device installation requires signing with the user's own Apple ID
  (a free Personal Team Apple ID works via `OMG-Mobile-0.26.8-ios-installer.tar.gz`,
  or via a sideloader using `OMG-Mobile-0.26.8-ios-unsigned.ipa`).

## Validation

- Routine change-selected quality gates and packaged artifact checks recorded by
  `dist/macos/omg_release.py` (see `.release-build/0.26.8/release-summary.md`).
- Optional `.interactiveDesktop` native drag/focus suites, XCUITest, and full TCC
  upgrade experiments were **not run** unless explicitly noted above.
