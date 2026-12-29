# OMG 1.x 开发路线

2026 年 12 月 29 日建立 `nex/main`，首个稳定版目标为 **OMG 1.0.0**。
源码标识为 `1.0.0-alpha.1`。沿用 OMG 的 1024 像素应用图标。开发 Bundle ID 为 `com.jischeng.omg.nex.dev`，避免和 0.x、OMG Dev、原版 Nex 冲突。默认数据目录和插件目录名为 `omg-nex-dev`。显式的 `NEX_HOME` 和 `NEX_SERVER_BIN` 会覆盖默认路径，请给测试使用单独的目录和二进制。上游更新与统计已停用。仓库内的上游安装脚本仍指向 Nex。

## 为什么继续做 OMG

目标是让本地和远程开发更顺手，同时尽量少维护一套终端基础设施。判断一个功能是否值得留下，看日常工作中会不会主动使用它。上游能满足同一需求时，优先采用上游实现，删除重复的定制代码。

选择 Nex 的直接原因是 Git 的使用体验。此前移植到 Rex 的四个插件很少被实际使用，尤其是 Git。把 Git TUI 放进额外的终端分屏，需要额外处理分屏比例、焦点和目录跟随。1.x 要让用户在原来的终端旁检查代码，关掉 Git 面板后能立即继续输入。验收要看这段操作是否顺手，插件数量没有参考价值。

## 当前进度与下一步

2026 年 12 月 29 日更新。`nex/remote-runtime` 基于 `nex/main` 的 `0a198e97b`，下表中的运行时进度对应这个专题分支。

| 状态 | 已有证据 | 还缺什么 |
| --- | --- | --- |
| 开发基线已建立 | `7cb370225` 建立独立分支，`a2a0a127f` 恢复 [OMG 标识](../nsh.json) 与图标并隔离数据 | 正式发行签名、独立安装、升级和回退验证 |
| 远程开发基础已验证 | [协议 9](remote-runtime.md) 统一上下文、远端分屏继承、独立命令流和运行时打包。[真实 SSH 测试](../crates/nexd/tests/omg_real_ssh.rs) 覆盖 macOS、Linux、断网和主机验证失败 | 跨 `nexd` 重启恢复、首次部署和实际外网环境验证 |
| Git Inspector 只读版已实现 | `nex/git-inspector` 在协议 9 上接入[右侧面板、变更、历史和 Diff](git-inspector.md)，已验证启停、本地 Git 与 OpenSSH 回环 | 真实外网体验、写操作的目标复核和动态扩展加载 |

### 建议的实施顺序

1. **以窗格上下文为入口。** 宿主已经提供 [focusedPaneTarget](../src/nex/client.ts) 和 [runPaneCommand](../src/nex/actions.ts)。新功能拿不到目标时暂停请求，焦点、连接或目录变更后丢弃旧结果。参考[接入约定](remote-runtime.md)和[测试](../tests/pane-context.test.ts)。
2. **用一个可关闭的 Git 面板验证插件方案。** 先在两个本地仓库打开终端，切换窗格或目录，查看分支、变更文件和选中文件的只读 Diff。开关侧栏不创建 PTY、不改变分屏比例，关闭后键盘回到原窗格。再接历史和远端查询，暂存与提交前重新校验目标主机和工作树。
3. **验证远程 Git。** 复用当前 SSH 窗格的 relay，在本地和远端同名目录间切换，确认仓库、Diff 和操作结果都跟随正确目标。继续用真实 SSH 故障测试覆盖挂起和恢复。
4. **再接 Quick Input。** 两个窗格各写一份草稿并分别排队。切换、关闭或重连时，历史可以查回，待发送内容不会改投其他窗格。

## 分支与来源

| 引用 | 用途 |
| --- | --- |
| `main` | OMG 0.x。迁移参考点为 `e74d541d4800d96e361f69d3b6178b7daba0296d`，保留原有发布历史 |
| `nex/main` | OMG 1.x 集成分支，直接从 [huacnlee/nex](https://github.com/huacnlee/nex/commit/a25a96fc0ac45b112dfb47d28723cacdcb1fc1c0) 的 `a25a96fc0ac45b112dfb47d28723cacdcb1fc1c0` 起步 |
| `nex/<topic>` | 从 `nex/main` 切出，完成后以 `nex/main` 为评审目标。首批建议用 `nex/git-inspector` 和 `nex/remote-runtime` |

两条产品线没有共同祖先。保留 Nex 历史便于比较上游变化。按需提取旧版实现和测试，记录来源并保留适用的许可声明。将来切换默认分支时保留 0.x 历史，避免强推或合并两套无关的目录树。

本地用 `nex-upstream` 只读跟踪 `huacnlee/nex` 的 `main`。在已配置该远端的工作树中检查上游变化：

```sh
git fetch --no-tags nex-upstream
git log --left-right --oneline nex/main...nex-upstream/main
```

## 远程终端

详细步骤见[运行时开发和验收](remote-runtime.md)。构建已与 0.x 应用解耦，macOS 开发版可以从锁定的源码独立编译 omgd 并打包。

```sh
python3 scripts/build-omgd.py
scripts/package-omg-macos.sh
python3 scripts/test-omg-ssh.py "$PWD/target/omgd/session-runtime"
```

用命令面板的 **Connect via OMG SSH...** 输入 OpenSSH 别名或 `user@host`。远端须已安装同一 `revision`，首次接入禁用自动部署。协议 9 的 `NewSshTab` 让服务端掌握目标和私有控制通道。普通分屏继承主机及已确认目录，**Split with Local Shell** 显式另开本地窗格。原有 `nexd omg-ssh` 命令行入口仍可独立使用。

## 已确定的架构边界

| 归属 | 职责 |
| --- | --- |
| Nex | 窗口、Session、Tab、分屏、焦点、本地 PTY 和终端渲染。沿用[现有设计系统](DESIGN.md)，尽量缩小与上游的差异 |
| OMG 运行时 | 保留远端 PTY、SSH relay、快照和重连能力。每个远端 PTY 的 UUID 与 Nex 的 Session 分开管理 |
| OMG 宿主与 Rust 服务 | 管理 Inspector、底部输入区、编辑区、生命周期和焦点恢复。提供可信的主机与目录信息，统一执行 Git 和文件操作。远端失败时禁止转到本地执行 |
| 可信功能插件 | 用 NSH / TSX 实现 Git、文件、快速输入等界面并注册命令。插件停用后，基础终端仍可完整使用 |

先以 Git 验证 NSH 扩展能否承载原生界面。独立打包和动态加载尚未验证，现有 Lua 插件继续用于命令、快捷键与自动化。暂缓第三方市场、公开 SDK 和自研渲染器。优先移植旧版的有效交互、协议和测试用例，按需复用代码。

## 迁移优先级

| 阶段 | 计划范围 |
| --- | --- |
| P0 | 最小插件宿主、本地与远程 Git Inspector、Diff、SSH 会话恢复、Quick Input 草稿、队列与历史 |
| P1 | 文件浏览、Agent 状态与历史、额度、AI 命名和提交信息 |
| P2 | Workspace 分组与切换、Markdown、轻量编辑、端口转发、移动端兼容性评估 |

Workspace 组织 Nex Session。左右栏宽度、当前工作区随窗口保存，面板显示偏好随 Workspace 保存，分屏布局归 Tab，草稿与队列归 Pane。Git 仓库状态按主机和工作树隔离。

## 开发与发布

- 上游构建命令见 [CONTRIBUTING.md](../CONTRIBUTING.md#commands)。按顺序运行检查和测试。无界面测试分别隔离 `NEX_HOME` 与 `XDG_CONFIG_HOME`，使用 `NEX_NO_DAEMON=1`。真实断线测试需要另起隔离服务。
- 安装开发版本前，先隔离应用标识、数据目录、插件配置、套接字、更新和统计服务。仅替换 OMG Dev，保护现有 OMG、Nex 及运行中的会话。
- 1.0 发布前验证正常启动、签名连续性、安装包、更新签名、0.x 升级与回退，以及真实 SSH 开发。保留 Nex 的 [LICENSE](../LICENSE) 和 [第三方声明](../THIRD_PARTY_NOTICES.md)，复核拟分发资源。
- 版本按 `1.0.0-alpha.N`、`1.0.0-beta.N`、`1.0.0-rc.N`、`1.0.0` 推进。Alpha 验证 Git 和远程原型，Beta 用完整 P0 进行日常开发，RC 集中验证主要 P1 和稳定性。当前源码版本不代表已完成 Alpha 验收。
- Ghostty 历史版本标签已清理，`v1.0.0` 可用。此前约定的 `omg-v` 前缀仍是原方案，正式发版前统一标签格式、打包工具和更新源。现有 Nex 发布和网站部署作业仅供上游仓库使用。
