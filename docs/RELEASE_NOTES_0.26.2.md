# OMG 0.26.2 · Ghostty 1.4.1-dev

<!-- Release notes for OMG 0.26.2 -->
OMG 0.26.2 updates Oh My Ghostty since `v0.26.1`.

## Highlights

- **Flicker-free splits, sidebars, Quick Input, and tab switches**:
  - Replaced SwiftUI split-subtree reconstruction with a native AppKit split container (`NativeSplitTreeHost`) that reuses pane views and updates geometry in a single `CATransaction`.
  - Flattened shell/Quick Input layout passes, retained and hid the vertical tab sidebar instead of tearing it down on collapse, filled sidebar-collapse backdrop complements cleanly, and added smooth 165ms cubic ease-out transitions wired to `TerminalSurfaceResizeInteraction`.
  - Eliminated first-switch vertical sidebar flash and catch-up slide animations when jumping to unvisited or fullscreen tabs.
  - Decoupled visual renderer resizes from Zig's 25ms PTY coalesce timer and avoided 15ms main-thread sync-draw stalls during coalesced resizes and DEC 2026 (`synchronized_output`).
  - Added a host-side render freeze gate (`ghostty_surface_omg_set_render_freeze`) and extended Zig `post_resize` partial-screen `CSI J` holding so Quick Input automatic draft import/replace round-trips and post-`SIGWINCH` TUI redraws stay flicker-free.
- **Quick Input persistence & agent status fixes**:
  - Persist Quick Input drafts/queues across app restarts and keep tabs in Inbox Continue (`655e493cf`).
  - Preserve acknowledged OSC 7501 terminal fingerprints across `clear -> done` replays (e.g., Pi external-editor round-trips) so acknowledged completions do not re-trigger `done` (`8f9a63820`).
  - Clear stale Antigravity `_bg` sentinels on completion (`98512ecd8`) and forward inline SSH click acknowledgements via relay control frames (`ad08a8196`).
- **Standalone `omg` CLI & JSON-RPC v1 control plane**:
  - Upgraded OMG's control-plane server to JSON-RPC v1 and bundled the standalone Rust `omg` CLI (`b3c67dedf`, `f4b1a0385`, `5b189320c`).

## Version and distribution

- OMG **0.26.2**, bundle version **82**.
- Ghostty **1.4.1-dev**, revision `7a8ff4d992edd2aad7537e5bef73ec911aa126bf` (unchanged from `0.26.1`).
- Includes the changes since the published `v0.26.1` tag.
- macOS release apps and DMGs are **persistently self-signed; not notarized**.
  macOS Gatekeeper may block the first launch; users who trust the download can
  review and allow it in **System Settings → Privacy & Security**. Do not
  disable Gatekeeper globally. Sparkle updates retain their separate EdDSA
  signature on the universal DMG enclosure.
- The `arm64`, `x86_64`, and `universal` macOS apps bundle the local universal
  relay, mobile support helper, and Linux (`x86_64`, `aarch64`) remote session
  runtime artifacts.
- iOS physical device installation requires signing with the user's own Apple ID
  (a free Personal Team Apple ID works via `OMG-Mobile-0.26.2-ios-installer.tar.gz`,
  or via a sideloader using `OMG-Mobile-0.26.2-ios-unsigned.ipa`).

## Validation

- Routine change-selected quality gates and packaged artifact checks recorded by
  `dist/macos/omg_release.py` (see `.release-build/0.26.2/release-summary.md`).
- Optional `.interactiveDesktop` native drag/focus suites, XCUITest, and full TCC
  upgrade experiments were **not run** unless explicitly noted above.
