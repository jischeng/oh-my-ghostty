# OMG 0.26.1 · Ghostty 1.4.1-dev

OMG 0.26.1 updates Oh My Ghostty since `v0.26.0`.

## Highlights

- **Agent status acknowledgement sync fixes (`3b87a5367`)**:
  - Clear stale same-agent Tier 2/3 `done`/`error` hook records when a Tier 1 status protocol (`OSC 7501` / `TAP`) self-transitions from `done`/`error` back to `idle` (while preserving `working -> idle` error hooks such as Claude `StopFailure`).
  - Re-sync runtime `ACKNOWLEDGE` (`'C'`) to `omgd` when a replayed `'G'` (`omg-agent-sync`) snapshot matches a persisted `acknowledgedAgentStatus`, preventing prior-turn `done` records from lingering in `omgd` across `'O'`/`'G'` revision races.
  - Forward watermarked `ACKNOWLEDGE` (`'C'`) frames from inline SSH sessions (`omgd inline`) to the remote `omgd` host on genuine user input when `activity_acknowledge` is supported.

## Version and distribution

- OMG **0.26.1**, bundle version **81**.
- Ghostty **1.4.1-dev**, revision `7a8ff4d992edd2aad7537e5bef73ec911aa126bf` (unchanged from `0.26.0`).
- Includes the changes since the published `v0.26.0` tag.
- macOS release apps and DMGs are **persistently self-signed; not notarized**.
  macOS Gatekeeper may block the first launch; users who trust the download can
  review and allow it in **System Settings → Privacy & Security**. Do not
  disable Gatekeeper globally. Sparkle updates retain their separate EdDSA
  signature on the universal DMG enclosure.
- The `arm64`, `x86_64`, and `universal` macOS apps bundle the local universal
  relay, mobile support helper, and Linux (`x86_64`, `aarch64`) remote session
  runtime artifacts.
- iOS physical device installation requires signing with the user's own Apple ID
  (a free Personal Team Apple ID works via `OMG-Mobile-0.26.1-ios-installer.tar.gz`,
  or via a sideloader using `OMG-Mobile-0.26.1-ios-unsigned.ipa`).

## Validation

- Routine change-selected quality gates and packaged artifact checks recorded by
  `dist/macos/omg_release.py` (see `.release-build/0.26.1/release-summary.md`).
- Optional `.interactiveDesktop` native drag/focus suites, XCUITest, and full TCC
  upgrade experiments were **not run** unless explicitly noted above.
