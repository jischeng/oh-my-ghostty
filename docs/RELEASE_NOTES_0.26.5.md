# OMG 0.26.5 · Ghostty 1.4.1-dev

<!-- Release notes for OMG 0.26.5 -->
OMG 0.26.5 updates Oh My Ghostty since `v0.26.4`.

## Highlights

- **Unified & flicker-free post-resize rendering (`renderFreeze`)**:
  - Unified the post-resize render freeze lifecycle and allowed early unfreeze once terminal redraws settle, eliminating redundant hold time while preventing intermediate blank/torn frames (`789cd9266`, `9865ffcb1`, `de1614b01`).
  - Improved resilience across rapid `Cmd+B` transitions, split resize handoffs, mid-stream sync holds, SSH connections, and `agy`'s 3-phase post-resize wipe / hidden-cursor redraws (`b323148c7`, `8ee70f3d5`, `ba874efdd`, `39ca6a2ea`, `ae7423f08`, `8163777c6`).
- **Quick Input smoothness & main-thread performance**:
  - Decoupled Quick Input's docked slide animation from terminal layout transitions, froze docked slides during resize, and trimmed SwiftUI/open-layout churn (`bb6ff9ec7`, `ae7423f08`, `789cd9266`).
  - Moved `/bin/ps` process probing and draft bridge I/O off `MainActor` to keep typing and panel toggling responsive (`53898c253`).

## Version and distribution

- OMG **0.26.5**, bundle version **85**.
- Ghostty **1.4.1-dev**, revision `7a8ff4d992edd2aad7537e5bef73ec911aa126bf` (unchanged from `0.26.4`).
- Includes the changes since the published `v0.26.4` tag.
- macOS release apps and DMGs are **persistently self-signed; not notarized**.
  macOS Gatekeeper may block the first launch; users who trust the download can
  review and allow it in **System Settings → Privacy & Security**. Do not
  disable Gatekeeper globally. Sparkle updates retain their separate EdDSA
  signature on the universal DMG enclosure.
- The `arm64`, `x86_64`, and `universal` macOS apps bundle the local universal
  relay, mobile support helper, and Linux (`x86_64`, `aarch64`) remote session
  runtime artifacts.
- iOS physical device installation requires signing with the user's own Apple ID
  (a free Personal Team Apple ID works via `OMG-Mobile-0.26.5-ios-installer.tar.gz`,
  or via a sideloader using `OMG-Mobile-0.26.5-ios-unsigned.ipa`).

## Validation

- Routine change-selected quality gates and packaged artifact checks recorded by
  `dist/macos/omg_release.py` (see `.release-build/0.26.5/release-summary.md`).
- Optional `.interactiveDesktop` native drag/focus suites, XCUITest, and full TCC
  upgrade experiments were **not run** unless explicitly noted above.
