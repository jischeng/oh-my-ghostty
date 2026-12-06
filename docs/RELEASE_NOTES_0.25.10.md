# OMG 0.25.10 · Ghostty 1.4.1-dev

OMG 0.25.10 updates Oh My Ghostty since `v0.25.9`.

## Highlights

- **Reliable purple background status for Antigravity subagents**: Fixed two gaps in `antigravityHookCommand` (`hookVersion` 19) so tabs stay purple (`Working in background`) while the root conversation waits on background subagents—using a `presence/<id>.lock` fallback when a newly spawned subagent's `PreInvocation` fires before `conversation_summaries.db` is flushed, and emitting a `_bg` background sentinel when root `Stop` reports `fullyIdle: false` (`be2458dce`).
- **Auto-reconnect SSH port forwards & refined failure UI**: Automatically restore failed OMG-managed SSH port forwards when the cloud/SSH session recovers, and surface clear failure state and retry controls in the Inspector (`2344fae06`).

## Version and distribution

- OMG **0.25.10**, bundle version **79**.
- Ghostty **1.4.1-dev**, revision `7a8ff4d992edd2aad7537e5bef73ec911aa126bf` (unchanged from `0.25.9`).
- Includes the changes since the published `v0.25.9` tag.
- macOS release apps and DMGs are **persistently self-signed; not notarized**.
  macOS Gatekeeper may block the first launch; users who trust the download can
  review and allow it in **System Settings → Privacy & Security**. Do not
  disable Gatekeeper globally. Sparkle updates retain their separate EdDSA
  signature on the universal DMG enclosure.
- The `arm64`, `x86_64`, and `universal` macOS apps bundle the local universal
  relay, mobile support helper, and Linux (`x86_64`, `aarch64`) remote session
  runtime artifacts.
- iOS physical device installation requires signing with the user's own Apple ID
  (a free Personal Team Apple ID works via `OMG-Mobile-0.25.10-ios-installer.tar.gz`,
  or via a sideloader using `OMG-Mobile-0.25.10-ios-unsigned.ipa`).

## Validation

- Routine change-selected quality gates and packaged artifact checks recorded by
  `dist/macos/omg_release.py` (see `.release-build/0.25.10/release-summary.md`).
- Optional `.interactiveDesktop` native drag/focus suites, XCUITest, and full TCC
  upgrade experiments were **not run** unless explicitly noted above.
