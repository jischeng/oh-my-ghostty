# OMG 1.x 开发路线

2026 年 12 月 29 日建立 `nex/main`，首个稳定版目标为 **OMG 1.0.0**。
源码标识为 `1.0.0-alpha.4`。1.x 从 `1.0.0-alpha.3` 起公开发布，alpha.3 缺少 Sparkle 公钥，0.x 无法升级到它，由 alpha.4 修复。沿用 OMG 的普通、成功、错误和等待确认四套图标。首次引导使用普通和成功图标。Settings → General 可选默认图标。macOS 和 Windows 默认根据未读状态临时切换图标，优先显示等待确认，其次是错误和成功。开发 Bundle ID 为 `com.jischeng.omg.nex.dev`，避免和 0.x、OMG Dev、原版 Nex 冲突。默认数据目录和插件目录名为 `omg-nex-dev`。正式版由 `scripts/package-omg-release.sh` 构建，编译期设置 `OMG_APP_ID=com.jischeng.omg` 与 `OMG_DATA_DIR_NAME=omg`，沿用 0.x 的持久自签名证书，不做公证。0.x 通过 Sparkle appcast 升级到 1.x，1.x 之后通过 nsh 更新器读取 `latest.json`。macOS 不区分大小写，`omg` 与 0.x 的 `OMG` 目录相同，允许覆盖 0.x 数据。显式的 `NEX_HOME` 和 `NEX_SERVER_BIN` 会覆盖默认路径，请给测试使用单独的目录和二进制。上游更新与统计已停用。仓库内的上游安装脚本仍指向 Nex。

## 为什么继续做 OMG

目标是让本地和远程开发更顺手，同时尽量少维护一套终端基础设施。判断一个功能是否值得留下，看日常工作中会不会主动使用它。上游能满足同一需求时，优先采用上游实现，删除重复的定制代码。

选择 Nex 的直接原因是 Git 的使用体验。此前移植到 Rex 的四个插件很少被实际使用，尤其是 Git。把 Git TUI 放进额外的终端分屏，需要额外处理分屏比例、焦点和目录跟随。1.x 要让用户在原来的终端旁检查代码，关掉 Git 面板后能立即继续输入。验收要看这段操作是否顺手，插件数量没有参考价值。

## 当前进度与下一步

### 1.0.0-alpha.2

2026 年 12 月 30 日。Cloud `nex/main` 在 `8a579be` 的并行验收基础上，整合了 Agent 状态与图标、终端文件链接、OMG 命令行、Inspector 拖动和初始工作目录修复。[GTK 性能基线](performance.md)记录了各项测试的环境和测量范围。当前交付为开发源码，未发布安装包。

| 功能 | 本轮完成 | 仍需验证或实现 |
| --- | --- | --- |
| [内置扩展](../src/extensions/builtins.tsx) | 统一登记 Inspector、底部面板、命令、快捷键、设置和生命周期。Files、Git 与议题插件共用[只读编辑区](../src/extensions/editor.tsx)。可在 Settings → Plugins → Built-in 独立启停 | 新面板继续使用现有入口，按实际需求扩展 |
| [Tab Groups](../src/extensions/tab-groups/README.md) | 给侧栏标签加一层可切换的分组，记录各组焦点，支持快捷切回和移动标签 | 新服务只按相同主机和完整 PTY UUID 集合恢复远端标签归属。仅数字编号相同无法恢复 |
| [智能体会话](../src/extensions/agent-sessions/README.md) | 在本地窗格切换终端和 ACP 会话。原生呈现流式 Markdown、计划、工具、Diff 与审批。支持选区引用、按标题、ID 或日期检索当前目录已加载的历史、恢复对话及配置适配器 | 远端尚无双向管道，SSH 窗格禁止启动本地适配器。真实账号和模型需要单独验收 |
| [Agent 图标](../src/extensions/agent-icons/README.md) | OMG Classic 插件提供 0.x 矢量图标。标签可按分屏位置展示各自的程序和状态，也可保留堆叠 | 仅支持可信内置扩展提供资源 |
| [Agent Status](../src/extensions/agent-status/README.md) | 在 Inspector 按主机或目录分组显示终端报告的状态与进度。跳转前复核会话、窗格和连接 | 默认关闭，以保留已分配的侧栏快捷键 |
| [终端文件链接](terminal-file-links.md) | 在来源窗格的已验证主机上打开只读文件，支持路径与行号 | 支持 POSIX 路径，目标失效时停止 |
| [OMG Agent 集成](agent-integration.md) | 提供 OMG 原生命令与智能体操作说明，兼容已有 Rex 命令入口 | 受管 SSH 需要可确认的连接身份 |
| [Quick Input](../src/extensions/quick-input/README.md) | 原生多行输入、按 Pane 隔离的草稿和队列、历史搜索、固定、拖高、中文组词保护。协议 10 在写入交互 PTY 前核对目标、代次、前台和密码态 | SSH 缺少可信前台进程组，仅允许手动发送和手动出队。自动出队限明确开启且能通过系统核验的本地 Agent |
| [Git Inspector](git-inspector.md) | Git、Files 与 Quota 共用右侧面板，拖宽、窄窗覆盖、切换和收起保留终端及分屏。变更与历史 Diff 可展开，Escape 返回 | 写入时复核窗格、仓库和索引。支持文件或分块暂存、取消暂存、提交和 Amend。AI 草稿只取经用户确认的暂存摘录，真实计费服务待验收 |
| [议题与 PR](../src/extensions/forge/README.md) | 在当前本地或 OMG SSH 窗格通过 gh / glab 浏览 GitHub、GitLab 的议题、PR 与 MR。支持切换仓库、状态筛选、搜索、讨论及原生 Diff | 只读，登录信息交给对应主机的 CLI。自托管域名须显式配置 |
| [Files Inspector](../src/extensions/files/README.md) | 跟随当前窗格的已验证目录，支持筛选、子目录搜索和 Git 状态。点击文件进入[原生代码预览](../src/extensions/code-viewer/README.md)。主机或目录变化时关闭旧预览 | 支持离线 Markdown 预览，保留源码与行号定位。仅读取文件，远端需要受管 SSH 连接 |
| [Agent Quota](../src/extensions/agent-quota/README.md) | 按目标主机查询 Codex、Claude、Antigravity，只挂载当前服务，支持账号来源、缓存、刷新及断线清空。远端不读取本机报告 | Codex 账号核对、Claude 报告切换及缓存失效已接入。真实登录数据待验收 |
| [AI Rename](../src/extensions/ai-rename/README.md) | Session、Tab、Pane 使用独立展示名。手动命名优先，显式恢复才清除。默认停用扩展与外部请求。支持命令、设置、受限上下文、冷却、过期结果丢弃 | 需有可识别的 Agent 元数据。未使用真实计费服务 |
| [远端运行时](remote-runtime.md) | 复用受管 SSH、omgd 和 relay。服务端支持检查式输入、主动关闭和[回环端口转发](port-forwarding.md)。协议 11 可与版本 4 至 10 协商。Remote Hosts 支持 SSH 主机选择 | [重启恢复](ssh-recovery.md)仅限原 PTY 仍在的受管 SSH 窗格。尚未支持自动安装远端运行时和嵌套 SSH 的受管身份 |

组合验收命令见 [Cloud 开发环境](CLOUD_DEVELOPMENT.md#independent-ssh-capacity-for-parallel-worktrees)。`test-recovery` 覆盖服务重启、标签组、草稿及未发送队列。`workflow.test.tsx` 验证同一 SSH 文件在 Files 中显示工作区内容，而 Git 草稿只使用暂存内容。

### 如何验收

在同时处理多个 Agent 的环境中，可以运行以下独立验收。每条 SSH 命令都在测试目标内使用专用的临时服务，无需改动共享网络。智能体与模型使用测试替身，不调用计费服务。

```sh
./scripts/cloud/omg-dev isolated-ssh verify
./scripts/cloud/omg-dev isolated-ssh ssh-omgd-e2e
./scripts/cloud/omg-dev isolated-ssh test-file-links
./scripts/cloud/omg-dev isolated-ssh test-rust nexd --test omg_agent -- --ignored
./scripts/cloud/omg-dev isolated-ssh test-gui scripts/cloud/agent-status.test.tsx scripts/cloud/agent-sessions-ssh.test.tsx
./scripts/cloud/omg-dev test-gui scripts/cloud/agent-icons.test.tsx tests/gui/inspector-files.test.tsx
./scripts/cloud/omg-dev isolated-ssh test-recovery
./scripts/cloud/omg-dev isolated-ssh test-gui scripts/cloud/workflow.test.tsx scripts/cloud/port-forwarding.test.tsx
./scripts/cloud/omg-dev test-gui scripts/cloud/history-search.test.tsx scripts/cloud/git-commit-draft.test.tsx scripts/cloud/markdown-gtk.test.tsx tests/agent-quota-integration.test.tsx
./scripts/cloud/omg-dev gui-smoke
```

1. 启动两个本地窗格，在输入区写不同草稿并排队，拖动切换面板后仍可继续输入。查看[主应用测试](../tests/builtin-extensions.test.tsx)，覆盖中文组词、键盘、焦点、启停、关闭、无回显提示、手动命名和恢复。
2. 打开 Git，展开只读 Diff 并切换单栏和双栏。进入 Files，筛选并打开文件，在预览中查找，依次按 Escape 关闭查找和预览。切到 Quota 后只有当前主机的数据。关闭或停用面板不能创建或终止 PTY。[主应用模拟模型测试](../tests/ai-rename-app.test.tsx) 还会核对外发请求次数和内容，排除终端文本与未发送的草稿。
3. Cloud 运行[GTK4 验收脚本](CLOUD_DEVELOPMENT.md#integrated-extension-tests)。本地使用前台程序夹具检查 FIFO 和原始粘贴字节。受管 SSH 与本地分屏共存，在私有代理上断流，核对重连后原 Shell PID、未投递的队列和本地额度隔离。无需中断其他测试的网络。
4. **留给 macOS**。用独立开发 Bundle 复测系统拼音选词、候选窗与 Enter、菜单快捷键冲突、切换窗口和重开后的焦点、原生拖动与 Liquid Glass。再检查 Keychain 存取和删除、终端 termios、前台进程识别、Mac 打包版 omgd 密码状态与重连。Linux 的模拟平台按键测试无法替代这些检查。
5. **发布前另行安排**。验证登录真实服务的额度与密钥权限、外网 SSH、实际日常使用、签名、公证、安装、升级和回退。

## 分支与来源

| 引用 | 用途 |
| --- | --- |
| `main` | OMG 0.x。迁移参考点为 `e74d541d4800d96e361f69d3b6178b7daba0296d`，保留原有发布历史 |
| `nex/main` | OMG 1.x 集成分支，直接从 [huacnlee/nex](https://github.com/huacnlee/nex/commit/a25a96fc0ac45b112dfb47d28723cacdcb1fc1c0) 的 `a25a96fc0ac45b112dfb47d28723cacdcb1fc1c0` 起步 |
| `nex/<topic>` | 从 `nex/main` 切出，完成后以 `nex/main` 为评审目标。本轮集成分支为 `nex/alpha2` |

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

注册入口为 [builtins.tsx](../src/extensions/builtins.tsx)。按需提供 `pane`、`inspector`、`bottom`、`sidebarHeader`、`tabMenu`、`newTabMenu`、`preferences` 和 `commands`。窗格视图可以临时接管键盘，底层 PTY 保持存活。仅面板可见时才需要的资源随组件挂载并用 NSH `cleanup` 释放。常驻监听放入 `activate`，关闭时撤销，应用退出时 `dispose`。新增 Files 等模块无须修改 `App.tsx` 的窗口布局。编辑区与当前目标绑定，目标改变或所属面板卸载时释放。现有 Lua 插件继续用于命令、快捷键与自动化，暂缓第三方市场和公开 SDK。

所有扩展沿用 [Nex Pane 上下文](../src/nex/client.ts)。只读工具捕获一次 `focusedPaneTarget()`，将同一目标传入 `runPaneCommand`，失效时丢弃旧结果。交互输入只走 `submitPaneInput`，不以后台 Shell 命令替代输入。标题展示与用户手动名称分开，任何终端标题或路径都不能决定 SSH 身份。

### 窗格内容和活动

[窗格宿主](../src/extensions/paneHost.ts) 为插件保留目标窗格，核对主机、工作目录、窗格和服务端代次。新标签使用创建回复中的窗格 ID。目录变更、断线、关闭窗格或停用插件时，宿主释放相应实例，旧回调不能操作后来挂载的内容。插件只需实现 [PaneContent](../src/extensions/pane.ts) 的内容、工具、活动上报和清理回调。

[窗格状态](../src/nex/paneState.ts) 分开处理两件事。

- **当前内容**决定键盘去向、标题和程序图标。插件视图可在前台与后台之间切换，隐藏时露出原终端，释放后不能再恢复。手动名称优先。文件预览独占工作区内容列，宽窗保留停靠的右侧栏，窄窗临时避开浮动侧栏。关闭预览后返回原内容。
- **活动来源**决定通知、跳转和已读确认。终端 OSC 7501 和插件各自上报 Blocked、Error、Working、Done、Idle，各自保留活动标题和最近输出时间。标签和收件箱按优先级汇总，活动列表与右侧状态面板保留各个来源。后台活动不改变前台标题。点击某条活动只打开对应来源。

Esc 优先处理当前菜单、查找、预览或窄窗右侧浮层。智能体和终端都是常驻内容。Esc 可以停止智能体正在生成的一轮，但不会隐藏智能体、关闭标签页或分屏。关闭快捷键优先收起视图内的临时内容，再隐藏附加视图或按正常流程关闭独立窗格。输入法组字时保留原生输入行为。

## 迁移优先级

| 阶段 | 计划范围 |
| --- | --- |
| P0 | 最小插件宿主、本地与远程 Git Inspector、Diff、SSH 会话恢复、Quick Input 草稿、队列与历史 |
| P1 | 文件浏览、Agent 状态、额度、AI 命名和提交信息 |
| P2 | Workspace 分组与切换、Markdown、轻量编辑、端口转发、移动端兼容性评估 |

分屏布局归 Tab，草稿与队列归 Pane。Git 仓库状态按主机和工作树隔离。当前 Inspector 的选择、顺序、数字快捷键修饰键、宽度与开关保存在应用设置。拖动右栏标签调整顺序，在 Shortcuts 选择数字快捷键，在 Plugins 启停插件。后续 Workspace 组织 Nex Session 时再按工作区保存显示偏好。

## 开发与发布

- 上游构建命令见 [CONTRIBUTING.md](../CONTRIBUTING.md#commands)。按顺序运行检查和测试。无界面测试分别隔离 `NEX_HOME` 与 `XDG_CONFIG_HOME`，使用 `NEX_NO_DAEMON=1`。真实断线测试需要另起隔离服务。
- 安装开发版本前，先隔离应用标识、数据目录、插件配置、套接字、更新和统计服务。仅替换 OMG Dev，保护现有 OMG、Nex 及运行中的会话。
- 1.0 发布前验证正常启动、签名连续性、安装包、更新签名、0.x 升级与回退，以及真实 SSH 开发。保留 Nex 的 [LICENSE](../LICENSE) 和 [第三方声明](../THIRD_PARTY_NOTICES.md)，复核拟分发资源。
- 版本按 `1.0.0-alpha.N`、`1.0.0-beta.N`、`1.0.0-rc.N`、`1.0.0` 推进。Alpha 验证 Git 和远程原型，Beta 用完整 P0 进行日常开发，RC 集中验证主要 P1 和稳定性。当前源码版本不代表已完成 Alpha 验收。
- Ghostty 历史版本标签已清理，`v1.0.0` 可用。此前约定的 `omg-v` 前缀仍是原方案，正式发版前统一标签格式、打包工具和更新源。现有 Nex 发布和网站部署作业仅供上游仓库使用。
