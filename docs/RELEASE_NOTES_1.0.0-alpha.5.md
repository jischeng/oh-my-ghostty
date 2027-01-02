# OMG 1.0.0-alpha.5

OMG 1.0.0-alpha.5 continues the OMG 1.x alpha series, rebuilt on
[Nex](https://github.com/huacnlee/nex) with NSH, TSX and Rust.

> [!WARNING]
> This is an **alpha**. Updating from 0.x is a one-way switch to a different app:
> 0.x settings, workspaces, scrollback and local session history are not migrated
> and may be overwritten. To go back, install the
> [0.26.8 DMG](https://github.com/jischeng/oh-my-ghostty/releases/tag/v0.26.8) manually.

## Changes since 1.0.0-alpha.4

- **Crisper macOS text**: enabled grayscale `antialiased` font smoothing on the
  main, Settings and Diagnostics windows so CJK and light-on-dark UI text no
  longer looks thickened or soft on macOS.
- **NSH 0.12.0 runtime**: upgraded NSH toolchain and native crates from 0.11.1
  to 0.12.0 for faster rendering, lower idle memory usage and improved macOS
  menu/input handling.
- **Issues & PRs (Forge)**: GitHub-style card layout, persistent Storage cache
  for faster reopening and fixed row hover bounds.
- **Agents & thinking levels**: native Tern-style level slider driven by each
  model's own ACP thinking options, plus refined composer and picker controls.
- **Inbox sidebar**: status grouping by default, compact header capsule,
  combined grouping/sort controls and keyboard focus preservation across menus
  and filters.
- **Managed SSH hosts**: checks remote `omgd` runtime revision before opening
  managed SSH sessions and installs missing runtimes without falling back to a
  local shell.

## Version and distribution

- OMG **1.0.0-alpha.5**, bundle version **102**, bundle ID `com.jischeng.omg`.
- macOS 14 or later on **Apple silicon only**. Intel Macs and macOS 13 stay on 0.26.8.
- Persistently self-signed with the same certificate as 0.x; **not notarized**.
  Gatekeeper may block the first manual launch: allow it in
  System Settings → Privacy & Security. Do not disable Gatekeeper globally.
- 0.x updates through its Sparkle feed (EdDSA-signed DMG). 1.x checks for later
  releases through `latest.json` signed with the nsh updater key.
- Data lives in `~/Library/Application Support/omg` and plugins in `~/.config/omg`.
- The iOS companion (OMG Mobile) is unchanged and not yet supported by 1.x.
