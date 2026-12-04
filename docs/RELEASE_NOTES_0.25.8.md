# OMG 0.25.8 · Ghostty 1.4.1-dev

OMG 0.25.8 updates Oh My Ghostty since `v0.25.7`.

## Highlights

- **Antigravity quota account & tier improvements**: Show the Antigravity account email in the quota panel, capture subscription tier directly from the new-pane banner, and share quota cache immediately across local and SSH hosts using the same account (`364213a23`, `587970657`, `22c423606`).
- **Tab close protection & workspace move visibility**: Require close confirmation when closing tabs with active inline SSH sessions or active agents (unless `confirm-close-surface = false`), separate workspace move actions from close actions in the tab context menu, bump recency on workspace moves so moved tabs surface in Inbox, and add workspace/tab lifecycle logging (`3c80205a9`).
- **Local helper dylib staging**: Copy and repair `libghostty-vt` dylibs when staging the local `session-runtime` helper (`440b3b973`).

## Version and distribution

- OMG **0.25.8**, bundle version **77**.
- Ghostty **1.4.1-dev**, revision `7a8ff4d992edd2aad7537e5bef73ec911aa126bf` (unchanged from `0.25.7`).
- Includes the changes since the published `v0.25.7` tag.
- macOS release apps and DMGs are **persistently self-signed; not notarized**.
  macOS Gatekeeper may block the first launch; users who trust the download can
  review and allow it in **System Settings → Privacy & Security**. Do not
  disable Gatekeeper globally. Sparkle updates retain their separate EdDSA
  signature on the universal DMG enclosure.
- The `arm64`, `x86_64`, and `universal` macOS apps bundle the local universal
  relay, mobile support helper, and Linux (`x86_64`, `aarch64`) remote session
  runtime artifacts.
- iOS physical device installation requires signing with the user's own Apple ID
  (a free Personal Team Apple ID works via `OMG-Mobile-0.25.8-ios-installer.tar.gz`,
  or via a sideloader using `OMG-Mobile-0.25.8-ios-unsigned.ipa`).

## Validation

- Routine change-selected quality gates and packaged artifact checks recorded by
  `dist/macos/omg_release.py` (see `.release-build/0.25.8/release-summary.md`).
- Optional `.interactiveDesktop` native drag/focus suites, XCUITest, and full TCC
  upgrade experiments were **not run** unless explicitly noted above.
