<p align="center"><img src="assets/icon/omg.png" alt="OMG" width="112"></p>

<h1 align="center">Oh My Ghostty · OMG</h1>

English · [简体中文](README.zh-CN.md)

OMG is a terminal workspace for local and remote development. The 1.x line builds on [Nex](https://github.com/huacnlee/nex) and keeps its sessions, tabs, panes and terminal rendering.

**1.0.0-alpha.5 is the current OMG 1.x alpha release** (macOS, Apple silicon). OMG 0.x installs update to it in place. The release app uses `com.jischeng.omg` and the `omg` data and plugin directories; the development app keeps its own bundle identity, session store and plugin folder. Upstream updates and usage reporting are disabled.

- [Agent Sessions](src/extensions/agent-sessions/README.md) · [Quick Input](src/extensions/quick-input/README.md) · [Agent Quota](src/extensions/agent-quota/README.md) · [AI Rename](src/extensions/ai-rename/README.md) · [Tab Groups](src/extensions/tab-groups/README.md)
- [Agent Status](src/extensions/agent-status/README.md) · [Agent icon themes](src/extensions/agent-icons/README.md) · [Terminal file links](docs/terminal-file-links.md)
- [OMG agent skill and CLI (Chinese)](docs/agent-integration.md)
- [Remote runtime and SSH verification (Chinese)](docs/remote-runtime.md)
- [Migration plan and acceptance criteria (Chinese)](docs/omg-1.x.md)
- [Develop from source](CONTRIBUTING.md#commands)
- [Git Inspector](docs/git-inspector.md)
- [Design system](docs/DESIGN.md)

The upstream website and installation scripts in this tree install Nex.

## Credits

[Native Shell](https://nsh.dev), [Ghostty](https://ghostty.org)'s libghostty-vt, [Lucide](https://lucide.dev) icons, [earshot](https://github.com/Leonxlnx/earshot) sounds, and
the design and theme palettes of [Rex](https://www.superlogical.com/rex).

The built-in Rex theme palettes and `--super-*` design token definitions (`src/state/rex-themes.json`) are Copyright © Superlogical; see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

Nex is an independent project, not affiliated with, endorsed by or supported by Superlogical or the authors of Rex.
