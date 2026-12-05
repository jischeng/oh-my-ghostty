# OMG 0.25.9 · Ghostty 1.4.1-dev

OMG 0.25.9 updates Oh My Ghostty since `v0.25.8`.

## Highlights

- **Option to disable Ghostty `Cmd+Enter`**: Added a new toggle in **Settings → Shortcuts** (`keyboard.disableGhosttyCmdEnter`) to unbind Ghostty's default `Cmd+Enter` fullscreen shortcut while keeping `⌃⌘F` and `⇧⌘↩` intact (`e442e1c09`).
- **Cached SSH port forward state across tab switches**: Kept live SSH session port-forwarding state and remote listener probe freshness cached across tab switches and inspector toggles so switching tabs within the same SSH session displays the active status immediately without redundant re-probing (`ea468cccc`).
- **Faster local agent session file lookup**: Added a shared in-memory session path cache and targeted fast-path lookup for local agent transcripts so "Copy Session File Path" and "Reveal in Finder" appear and respond promptly (`6cce940ad`, `351b090bd`, `79f27466a`).
- **QuickInput workflow, scrolling, and history styling fixes**: Automatically import the current agent draft when QuickInput opens with an empty composer (without clobbering existing input), eliminate AppKit/SwiftUI scrolling jank, and preserve proper text color and typography when navigating Up from an empty prompt (`360c5d381`).

## Version and distribution

- OMG **0.25.9**, bundle version **78**.
- Ghostty **1.4.1-dev**, revision `7a8ff4d992edd2aad7537e5bef73ec911aa126bf` (unchanged from `0.25.8`).
- Includes the changes since the published `v0.25.8` tag.
- macOS release apps and DMGs are **persistently self-signed; not notarized**.
  macOS Gatekeeper may block the first launch; users who trust the download can
  review and allow it in **System Settings → Privacy & Security**. Do not
  disable Gatekeeper globally. Sparkle updates retain their separate EdDSA
  signature on the universal DMG enclosure.
- The `arm64`, `x86_64`, and `universal` macOS apps bundle the local universal
  relay, mobile support helper, and Linux (`x86_64`, `aarch64`) remote session
  runtime artifacts.
- iOS physical device installation requires signing with the user's own Apple ID
  (a free Personal Team Apple ID works via `OMG-Mobile-0.25.9-ios-installer.tar.gz`,
  or via a sideloader using `OMG-Mobile-0.25.9-ios-unsigned.ipa`).

## Validation

- Routine change-selected quality gates and packaged artifact checks recorded by
  `dist/macos/omg_release.py` (see `.release-build/0.25.9/release-summary.md`).
- Optional `.interactiveDesktop` native drag/focus suites, XCUITest, and full TCC
  upgrade experiments were **not run** unless explicitly noted above.
