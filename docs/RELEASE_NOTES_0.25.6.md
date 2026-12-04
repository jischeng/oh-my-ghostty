# OMG 0.25.6 · Ghostty 1.4.1-dev

OMG 0.25.6 is a bug-fix release for SSH remote Agent discovery since `v0.25.5`.

## Highlights

- **SSH Agent conversations are now bound to the pane's own TTY.** Remote
  conversation discovery only uses a TTY reported for that pane by its managed
  `omgd` record or shell metadata. A foreground Agent running elsewhere on the
  same host can no longer supply the pane's title or resume ID
  (`7e509e058`).
- **Discovery results are revalidated when pane state changes.** Until the pane
  has a TTY, it still accepts conversation IDs from its own Hook or TAP events;
  once shell metadata provides a TTY the unbound pane is probed again. Results
  are applied only while the SSH connection and terminal identity still match the
  original request, so switching pane or reconnecting does not leak a stale
  conversation title or resume entry (`3447c6b0b`).
- `docs/PLUGIN_DEVELOPMENT.md` documents the TTY requirement for SSH conversation
  discovery.

## Version and distribution

- OMG **0.25.6**, bundle version **75**.
- Ghostty **1.4.1-dev**, revision `7a8ff4d992edd2aad7537e5bef73ec911aa126bf` (unchanged from `0.25.5`).
- Includes the changes since the published `v0.25.5` tag.
- macOS release apps and DMGs are **persistently self-signed; not notarized**.
  macOS Gatekeeper may block the first launch; users who trust the download can
  review and allow it in **System Settings → Privacy & Security**. Do not
  disable Gatekeeper globally. Sparkle updates retain their separate EdDSA
  signature on the universal DMG enclosure.
- The `arm64`, `x86_64`, and `universal` macOS apps bundle the local universal
  relay, mobile support helper, and Linux (`x86_64`, `aarch64`) remote session
  runtime artifacts.
- iOS physical device installation requires signing with the user's own Apple ID
  (a free Personal Team Apple ID works via `OMG-Mobile-0.25.6-ios-installer.tar.gz`,
  or via a sideloader using `OMG-Mobile-0.25.6-ios-unsigned.ipa`).

## Validation

- Routine change-selected quality gates and packaged artifact checks recorded by
  `dist/macos/omg_release.py` (see `.release-build/0.25.6/release-summary.md`).
- Optional `.interactiveDesktop` native drag/focus suites, XCUITest, and full TCC
  upgrade experiments were **not run** unless explicitly noted above.
