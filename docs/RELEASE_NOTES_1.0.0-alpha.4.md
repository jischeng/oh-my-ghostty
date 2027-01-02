# OMG 1.0.0-alpha.4

OMG 1.0.0-alpha.4 is the first installable release of the OMG 1.x line, rebuilt on
[Nex](https://github.com/huacnlee/nex) with NSH, TSX and Rust. It replaces the
Ghostty-based OMG 0.x app in place.

> [!WARNING]
> This is an **alpha**. Updating from 0.x is a one-way switch to a different app:
> 0.x settings, workspaces, scrollback and local session history are not migrated
> and may be overwritten. To go back, install the
> [0.26.8 DMG](https://github.com/jischeng/oh-my-ghostty/releases/tag/v0.26.8) manually.

## Changes since 1.0.0-alpha.3

- 0.x can update in place: alpha.3 omitted the Sparkle public key, so 0.x rejected
  it as "improperly signed". alpha.4 keeps `SUPublicEDKey`.

## Highlights

- **Workspace**: Nex sessions, tabs and splits with tab groups, a workspace
  switcher and stable sidebar hover bounds.
- **Remote development**: managed SSH panes over `omgd` with reconnect, restart
  recovery of surviving PTYs, loopback port forwarding and an SSH host picker.
- **Built-in plugins** (each can be turned off in Settings → Plugins):
  - Agents: terminal and ACP agent sessions with streamed Markdown, plans, tools,
    diffs, approvals, context usage, reasoning levels and in-session permission
    switching.
  - Git Inspector, Files Inspector and a native read-only code and Markdown viewer.
  - **Issues & PRs (new)**: read-only GitHub and GitLab issues, pull/merge requests,
    review threads and CI results beside the active terminal, via `gh` and `glab`.
  - Quick Input with per-pane drafts, queues and history; Agent Status, Agent
    Quota, AI Rename, agent icons and terminal file links.
- **Localization**: English and Simplified Chinese.

## Version and distribution

- OMG **1.0.0-alpha.4**, bundle version **101**, bundle ID `com.jischeng.omg`.
- macOS 14 or later on **Apple silicon only**. Intel Macs and macOS 13 stay on 0.26.8.
- Persistently self-signed with the same certificate as 0.x; **not notarized**.
  Gatekeeper may block the first manual launch: allow it in
  System Settings → Privacy & Security. Do not disable Gatekeeper globally.
- 0.x updates through its Sparkle feed (EdDSA-signed DMG). 1.x checks for later
  releases through `latest.json` signed with the new nsh updater key.
- Data lives in `~/Library/Application Support/omg` and plugins in `~/.config/omg`.
- The iOS companion (OMG Mobile) is unchanged and not yet supported by 1.x.

## Known issues

- On the Cloud test host, the SSH fault-injection suites (`remote_reliability_faults`)
  and six SSH/remote GUI suites currently fail: remote panes exit before becoming
  ready. The same failures occur on the previous commit, so they are not caused by
  this release's changes, but remote reconnect behavior has not been re-verified.
- Agents cannot start local adapters inside SSH panes yet; Quick Input only sends
  manually in SSH panes.
- The remote runtime is not installed automatically; the target host needs the
  same `omgd` revision.
- Real accounts for Agents, Quota and AI Rename have only been tested with test doubles.
