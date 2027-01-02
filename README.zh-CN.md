<p align="center"><img src="assets/icon/omg.png" alt="OMG" width="112"></p>

<h1 align="center">Oh My Ghostty · OMG</h1>

[English](README.md) · 简体中文

OMG 是面向本地与远程开发的终端工作区。1.x 基于 [Nex](https://github.com/huacnlee/nex)，沿用它的会话、标签页、分屏和终端渲染。

**1.0.0-alpha.4 是 OMG 1.x 当前的 Alpha 发布版**（macOS，Apple 芯片）。已安装的 OMG 0.x 会直接更新到该版本。正式版使用 `com.jischeng.omg` 和 `omg` 数据及插件目录；开发版继续使用独立的应用标识、会话和插件目录。上游自动更新和使用统计已关闭。

- [智能体会话](src/extensions/agent-sessions/README.md) · [Quick Input](src/extensions/quick-input/README.md) · [Agent Quota](src/extensions/agent-quota/README.md) · [AI Rename](src/extensions/ai-rename/README.md) · [标签组](src/extensions/tab-groups/README.md)
- [智能体状态](src/extensions/agent-status/README.md) · [智能体图标](src/extensions/agent-icons/README.md) · [终端文件链接](docs/terminal-file-links.md)
- [OMG Agent 技能与命令行](docs/agent-integration.md)
- [远程开发、独立构建和 SSH 验证](docs/remote-runtime.md)
- [迁移计划与验收标准](docs/omg-1.x.md)
- [从源码开发](CONTRIBUTING.md#commands)
- [Git 侧栏与验证方法](docs/git-inspector.md)
- [设计规范](docs/DESIGN.md)

仓库保留的 Nex 网站及安装脚本仅供对照上游。它们安装的是 Nex。

## 致谢

[Native Shell](https://nsh.dev)、[Ghostty](https://ghostty.org) 的 libghostty-vt、[Lucide](https://lucide.dev) 图标，以及
[Rex](https://www.superlogical.com/rex) 的设计与主题配色方案。

内置的 Rex 主题色板与 `--super-*` 设计 token 定义（`src/state/rex-themes.json`）版权归 Superlogical 所有，详见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。

Nex 是独立项目，与 Superlogical 及 Rex 的作者没有关联，也未获得其认可或支持。
