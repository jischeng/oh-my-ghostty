# OMG 0.26.3 · Ghostty 1.4.1-dev

<!-- Release notes for OMG 0.26.3 -->
OMG 0.26.3 updates Oh My Ghostty since `v0.26.2`.

## Highlights

- **Antigravity (`agy`) background & `/swarm` status hardening**:
  - Declared `nativeStatus.osc7501TracksBackground` for Antigravity so Tier 1 `done`, `idle`, and `error` authoritatively purge orphaned background sub-contexts—including killed swarm workers that never fired a `Stop` hook—instead of leaving tabs/status bars stuck on "Working in background" (`d318b331a`, `35cf97a8a`, `c0303e58d`).
  - Purged stale background contexts during `omg-agent-sync` / runtime snapshot replay and Tier 1 `state=clear`, dropped late-arriving Tier 2 background `working` hooks after Tier 1 settlement, and added `omg_context=*` wildcard sub-context cleanup on root `Stop` (`hookVersion` 21) plus accurate SQLite sibling filtering (`35cf97a8a`, `c0303e58d`).
  - Aligned iOS `RuntimeActivitySnapshot` (`RuntimeFrame.swift`) Tier 1 `idle` and background-tracking authority with `session-runtime` (`daf2192e1`).

## Version and distribution

- OMG **0.26.3**, bundle version **83**.
- Ghostty **1.4.1-dev**, revision `7a8ff4d992edd2aad7537e5bef73ec911aa126bf` (unchanged from `0.26.2`).
- Includes the changes since the published `v0.26.2` tag.
- macOS release apps and DMGs are **persistently self-signed; not notarized**.
  macOS Gatekeeper may block the first launch; users who trust the download can
  review and allow it in **System Settings → Privacy & Security**. Do not
  disable Gatekeeper globally. Sparkle updates retain their separate EdDSA
  signature on the universal DMG enclosure.
- The `arm64`, `x86_64`, and `universal` macOS apps bundle the local universal
  relay, mobile support helper, and Linux (`x86_64`, `aarch64`) remote session
  runtime artifacts.
- iOS physical device installation requires signing with the user's own Apple ID
  (a free Personal Team Apple ID works via `OMG-Mobile-0.26.3-ios-installer.tar.gz`,
  or via a sideloader using `OMG-Mobile-0.26.3-ios-unsigned.ipa`).

## Validation

- Routine change-selected quality gates and packaged artifact checks recorded by
  `dist/macos/omg_release.py` (see `.release-build/0.26.3/release-summary.md`).
- Optional `.interactiveDesktop` native drag/focus suites, XCUITest, and full TCC
  upgrade experiments were **not run** unless explicitly noted above.
