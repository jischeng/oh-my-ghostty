# OMG 0.26.0 · Ghostty 1.4.1-dev

OMG 0.26.0 updates Oh My Ghostty since `v0.25.10`.

## Highlights

- **macOS Notification Center & Banner fixes**:
  - Keep foreground notifications in macOS Notification Center (`UNNotificationPresentationOptions.list`) instead of disappearing after banner dismissal (`4330bc216`).
  - Fix the first-run notification authorization race and main-thread isolation in `showDesktopNotification`, unify authorization options (`[.alert, .sound, .badge]`), and suppress custom agent sound tones when the target terminal surface is already focused (`4330bc216`).
  - Add macOS Notification Center permission status, **Allow Notifications** / **Send Test** / **System Settings…** actions, and `notify-on-command-finish*` settings to **Settings → General → Notifications** (`4330bc216`).
- **Dynamic Agent Status App Icon & Dock Bounce**:
  - Add a dynamic Agent status Dock/app icon controller and a setting to toggle Dock icon bounce on terminal bell (`ea1fcaa5f`).
  - Ship native `OMG.icon` assets and refresh LaunchServices icon cache during OMG Dev installation (`12633dd53`).

## Version and distribution

- OMG **0.26.0**, bundle version **80**.
- Ghostty **1.4.1-dev**, revision `7a8ff4d992edd2aad7537e5bef73ec911aa126bf` (unchanged from `0.25.10`).
- Includes the changes since the published `v0.25.10` tag.
- macOS release apps and DMGs are **persistently self-signed; not notarized**.
  macOS Gatekeeper may block the first launch; users who trust the download can
  review and allow it in **System Settings → Privacy & Security**. Do not
  disable Gatekeeper globally. Sparkle updates retain their separate EdDSA
  signature on the universal DMG enclosure.
- The `arm64`, `x86_64`, and `universal` macOS apps bundle the local universal
  relay, mobile support helper, and Linux (`x86_64`, `aarch64`) remote session
  runtime artifacts.
- iOS physical device installation requires signing with the user's own Apple ID
  (a free Personal Team Apple ID works via `OMG-Mobile-0.26.0-ios-installer.tar.gz`,
  or via a sideloader using `OMG-Mobile-0.26.0-ios-unsigned.ipa`).

## Validation

- Routine change-selected quality gates and packaged artifact checks recorded by
  `dist/macos/omg_release.py` (see `.release-build/0.26.0/release-summary.md`).
- Optional `.interactiveDesktop` native drag/focus suites, XCUITest, and full TCC
  upgrade experiments were **not run** unless explicitly noted above.
