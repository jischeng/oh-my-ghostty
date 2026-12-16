# OMG 0.26.7 · Ghostty 1.4.1-dev

<!-- Release notes for OMG 0.26.7 -->
OMG 0.26.7 updates Oh My Ghostty since `v0.26.6`.

## Highlights

- **Qoder CN CLI Support (`qodercn` / `qoderclicn`)**:
  - Added first-class `qodercn` agent support across macOS, session runtime, and iOS—detecting `qoderclicn`, `qodercn`, and `qoder-cn` processes, installing lifecycle hooks in `~/.qoder-cn/settings.json`, indexing/resuming/forking sessions in `~/.qoder-cn/projects`, and supporting Quick Input draft bridging (`bcac8620b`).
- **Split Pane Divider Drag Reliability**:
  - Fixed `SplitDividersOverlayView.hitTest(_:)` converting hit coordinates into the subview instead of from `superview`, which caused split dividers to show the blue hover indicator while ignoring clicks on the divider itself (`59c68b53a`).
- **Native Tab Sidebar Width Sync**:
  - Explicitly synced `NativeTabSidebarHostingView` and `NativeTabSidebarController.view` frames to `VerticalTabSidebarContainer.bounds` on resize/layout and relaxed trailing constraint priorities to `999` during zero-width transitions, eliminating stale empty gaps on the right edge of the sidebar (`74ab7325f`).
- **Expanded Git History Graph Rendering**:
  - Fixed `GitGraphCellView` so expanded commits render converging branch edges from above, omit them from the expansion tail row, and avoid drawing dangling lines below expanded root commits (`79fa0dba4`).

## Version and distribution

- OMG **0.26.7**, bundle version **87**.
- Ghostty **1.4.1-dev**, revision `7a8ff4d992edd2aad7537e5bef73ec911aa126bf` (unchanged from `0.26.6`).
- Includes the changes since the published `v0.26.6` tag.
- macOS release apps and DMGs are **persistently self-signed; not notarized**.
  macOS Gatekeeper may block the first launch; users who trust the download can
  review and allow it in **System Settings → Privacy & Security**. Do not
  disable Gatekeeper globally. Sparkle updates retain their separate EdDSA
  signature on the universal DMG enclosure.
- The `arm64`, `x86_64`, and `universal` macOS apps bundle the local universal
  relay, mobile support helper, and Linux (`x86_64`, `aarch64`) remote session
  runtime artifacts.
- iOS physical device installation requires signing with the user's own Apple ID
  (a free Personal Team Apple ID works via `OMG-Mobile-0.26.7-ios-installer.tar.gz`,
  or via a sideloader using `OMG-Mobile-0.26.7-ios-unsigned.ipa`).

## Validation

- Routine change-selected quality gates and packaged artifact checks recorded by
  `dist/macos/omg_release.py` (see `.release-build/0.26.7/release-summary.md`).
- Optional `.interactiveDesktop` native drag/focus suites, XCUITest, and full TCC
  upgrade experiments were **not run** unless explicitly noted above.
