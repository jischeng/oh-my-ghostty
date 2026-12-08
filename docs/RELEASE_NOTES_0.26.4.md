# OMG 0.26.4 · Ghostty 1.4.1-dev

<!-- Release notes for OMG 0.26.4 -->
OMG 0.26.4 updates Oh My Ghostty since `v0.26.3`.

## Highlights

- **Workspace last-tab close stays in window & fullscreen**:
  - Closing the final tab of a workspace now seamlessly switches to the previous (or nearest adjacent) non-empty workspace in the same host window instead of tearing down the window, exiting fullscreen, and stranding other workspaces in the background (`ecc31f015`).
  - When every workspace in the window has been emptied, closing the final tab closes the window as expected.
- **Background session badge accuracy on tab close**:
  - Immediately suppresses explicitly closing sessions in `SessionRuntimeBackgroundStore` and `SessionRuntimeCloseQueue` so closing a tab or workspace no longer flashes or leaves a stale `1` badge in the top-left background button (`d227dc339`).
- **Quick Input line-height & scroll stability**:
  - Locked uniform line height across ASCII, CJK, and IME marked text, disabled non-contiguous layout and extra font leading to prevent scroll jitter, and extended the post-resize render freeze across local/remote draft settle (`62ab9ed54`, `acdbcf8a6`, `defe64228`).

## Version and distribution

- OMG **0.26.4**, bundle version **84**.
- Ghostty **1.4.1-dev**, revision `7a8ff4d992edd2aad7537e5bef73ec911aa126bf` (unchanged from `0.26.3`).
- Includes the changes since the published `v0.26.3` tag.
- macOS release apps and DMGs are **persistently self-signed; not notarized**.
  macOS Gatekeeper may block the first launch; users who trust the download can
  review and allow it in **System Settings → Privacy & Security**. Do not
  disable Gatekeeper globally. Sparkle updates retain their separate EdDSA
  signature on the universal DMG enclosure.
- The `arm64`, `x86_64`, and `universal` macOS apps bundle the local universal
  relay, mobile support helper, and Linux (`x86_64`, `aarch64`) remote session
  runtime artifacts.
- iOS physical device installation requires signing with the user's own Apple ID
  (a free Personal Team Apple ID works via `OMG-Mobile-0.26.4-ios-installer.tar.gz`,
  or via a sideloader using `OMG-Mobile-0.26.4-ios-unsigned.ipa`).

## Validation

- Routine change-selected quality gates and packaged artifact checks recorded by
  `dist/macos/omg_release.py` (see `.release-build/0.26.4/release-summary.md`).
- Optional `.interactiveDesktop` native drag/focus suites, XCUITest, and full TCC
  upgrade experiments were **not run** unless explicitly noted above.
