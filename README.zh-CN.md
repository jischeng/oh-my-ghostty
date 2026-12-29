> **OMG 1.x 开发分支 `nex/main`** · [迁移计划与验收标准](docs/omg-1.x.md)
>
> 下面保留的是 Nex 上游说明。安装脚本会安装 Nex。OMG 1.0 尚未发布。

<p align="center"><img src="assets/icons/nex-icon-green-graphite.svg" alt="Nex" width="128"></p>

<h1 align="center">Nex</h1>

<p align="center">
  <b>跨平台终端，支持 macOS、Windows 和 Linux。</b><br>
  <a href="README.md">English</a> · 简体中文
</p>

<table>
  <tr><td colspan="2"><img src="website/public/window-sidebar.webp" alt="Nex：侧栏里的会话，以及分成三个面板的标签页"></td></tr>
  <tr>
    <td width="50%"><img src="website/public/window-toolbar.webp" alt="标签页排在窗口顶部"></td>
    <td width="50%"><img src="website/public/window-compact.webp" alt="紧凑模式：面板铺到窗口边缘，之间只有细线"></td>
  </tr>
</table>

Nex 是一个 [Rex](https://www.superlogical.com/rex) 的开源克隆版本，用于实验 [NSH](https://nsh.dev) 的能力。

## 安装

macOS（Apple 芯片）和 Linux（x86_64）：

```sh
curl -fsSL https://huacnlee.github.io/nex/install.sh | sh
```

Windows（x86_64 和 arm64），在 PowerShell 中运行：

```powershell
irm https://huacnlee.github.io/nex/install.ps1 | iex
```

之后 Nex 会自行更新。

## 功能

- **关闭窗口，程序不会停。** 再次打开 Nex，一切还在原来的位置。
- **会话、标签页和分屏**，把每个项目的终端放在一起。
- **命令面板**，输入几个字母就能找到任何操作。
- **代理状态**，一眼看出哪个编码代理在工作、在等你，或者已经完成。
- **主题**，内置兼容 Rex `SuperDesignTokens` 格式的主题与主题编辑器，也支持导入 Rex、Ghostty 与 iTerm2 主题。
- **内置 Ghostty 的终端引擎。**

## 让编码代理互相协作

Nex 的每个窗格的 PATH 里都有一个 `rex` 命令，用法和 Rex 的一样，不用安装 Rex。一个窗格里的编码代理可以开出新窗格、在里面启动另一个代理、把任务发给它，再读回它的回答。

```sh
B=$(rex run --split right --focus=false -- claude)
rex send --submit -b "$B" '审查这个仓库的 diff，列出你发现的 bug。'
rex capture -b "$B" --trim
```

此外还有 `ls`、`whoami`、`block ls`、`send-key`、`wait` 和 `new`，`rex --help` 会列出全部命令。在“设置 ▸ 插件 ▸ Coding Agents”里可以安装 skill 和会话 hook，教 Claude Code、Codex、OpenCode 和 Pi 使用它；在终端里运行 `rex skill setup` 效果相同。这个命令通过 Nex 数据目录里的 `rex.sock` 连接 Nex 的服务端，只有你自己能打开这个 socket（macOS 和 Linux）。

## 快捷键

| 操作 | macOS | Windows / Linux |
|---|---|---|
| 命令面板 | ⇧⌘P | Ctrl+Shift+P |
| 新建标签页 | ⌘T | Ctrl+Shift+T |
| 向右 / 向下分屏 | ⌘D / ⇧⌘D | Ctrl+Shift+D / Ctrl+Shift+E |
| 放大面板 | ⇧⌘Enter | Ctrl+Shift+Z |
| 切换会话 | ⌘K | Ctrl+Shift+K |
| 查找 | ⌘F | Ctrl+Shift+F |

全部快捷键都可以在“设置 → 快捷键”中查看和修改，也可以在那里换成 [Omarchy](https://omarchy.org) 键位（Linux 默认使用）。

## 隐私

Nex 会匿名统计打开了哪些界面，以及分屏等少量操作，并附上 Nex 和系统的版本。终端里的内容、名称和路径都不会发送。
可以在 Settings → General → Share anonymous usage 关闭。

## 卸载

macOS 和 Linux：

```sh
curl -fsSL https://huacnlee.github.io/nex/install.sh | sh -s -- --uninstall
```

Windows：

```powershell
& ([scriptblock]::Create((irm https://huacnlee.github.io/nex/install.ps1))) -Uninstall
```

## 参与开发

见 [CONTRIBUTING.md](CONTRIBUTING.md)。

## 致谢

[Native Shell](https://nsh.dev)、[Ghostty](https://ghostty.org) 的 libghostty-vt、[Lucide](https://lucide.dev) 图标，以及
[Rex](https://www.superlogical.com/rex) 的设计与主题配色方案。

内置的 Rex 主题色板与 `--super-*` 设计 token 定义（`src/state/rex-themes.json`）版权归 Superlogical 所有，详见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。

Nex 是独立项目，与 Superlogical 及 Rex 的作者没有关联，也未获得其认可或支持。
