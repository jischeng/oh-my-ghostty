# OMG Lua 可扩展性体系设计（Rex 启发）

- 状态：已确认（经预开发 Review 修订，可按阶段 0 启动实施）
- 日期：2026-12-09
- 分支：`feat/lua-extensibility`（基于 `main` fb512bbde）
- 范围：macOS 宿主、本地控制面、新增 `omg-lua` 运行时；iOS 与远端主机只划定边界
- 关系：本文落地后将取代 [oh-my-ghostty-architecture.md](oh-my-ghostty-architecture.md) 第 4.2 节的 wire format 与第 7 节的能力清单（见第 16 节），其余原则保持不变

本文所有“现状”结论均已在本 worktree 中按文件与行号核对；链接使用相对仓库路径。凡是关于 Rex 的描述，来源是 [Rex Docs](https://www.superlogical.com/rex/docs/) 的 Markdown 版本（2026-12-09 抓取），无法核实的条目明确标注“未核实”。

## 1. 背景、目标与非目标

### 1.1 背景

Superlogical Rex 是基于 libghostty 的终端加多路复用器，用一个 Lua 5.1 的 `init.lua` 统一完成快捷键、按键序列、按键模式、自定义动作、命令面板交互、布局与浮层、事件响应和外部命令执行。OMG 已经拥有完整的 Ghostty macOS 宿主、工作区/标签/分屏拓扑、`omgd` 持久会话、原生 Editor/Viewer、Inspector 与本地控制 socket，但缺少一个用户可编程的统一入口，也缺少面向第三方的可加载扩展机制。

### 1.2 目标

1. 用户可在 `init.lua` 中声明动作、快捷键（含 `>` 序列和模式）、事件处理、命令面板交互、浮层布局和 Dock 区域的扩展内容，并通过 `omg config check|reload` 安全迭代。
2. 只有一个扩展控制面：在现有 NDJSON JSON-RPC 2.0 `v1.sock` 之上演进出 v2 协议，CLI、`init.lua`、第三方插件和未来 SDK 共用。
3. Lua 运行在独立进程 `omg-lua`，崩溃、死循环或内存失控不影响 UI 与 PTY。
4. 空间模型保持三种正交机制：Dock、Base（平铺）、Layer（浮层），各自职责单一。
5. 统一的 Block 抽象覆盖终端、Editor、Viewer 和声明式原生组件，不引入 WebView。
6. 信任分级：用户 `init.lua` 与本机 CLI 同级（完全信任）；第三方插件按能力声明最小授权、写操作审计。
7. 可选的 `compat/rex.lua` 让纯 Lua 的 Rex 配置和插件以最小修改运行。
8. 每个阶段都是正确设计的完整增量，不为“先能用”留下需要推倒的临时结构。

### 1.3 非目标

- 不做 Server-first 重写：拓扑仍归 macOS 宿主所有，`omgd` 仍是持久会话注册表（[HOST_RUNTIME.md](../session-runtime/HOST_RUNTIME.md#L3-L7)）。
- 不把左侧 Vertical Tabs、右侧 Inspector、docked QuickInput 改造成 Layer。
- 不支持 Rex 的 `--block-dir` 二进制 Block 插件协议、`rex.call` 私有 RPC 和 `$REX_*` CLI 工具。
- 不开放任意第三方可执行文件加载；第三方扩展只能是运行在 `omg-lua` 沙箱中的 Lua 代码。
- 不提供原始终端输出流（`rawTerminalOutput` 继续默认拒绝，见架构文档第 5.1 节）。
- 不在 iOS 端运行 Lua；远端主机不运行 `omg-lua`。

## 2. Rex 参考事实（已核实）

| 主题     | Rex 行为                                                                                          | 来源                         |
| -------- | ------------------------------------------------------------------------------------------------- | ---------------------------- |
| 语言     | Lua 5.1，完整标准库；`io.popen`、`os.execute` 抛错                                                | reference/lua                |
| 运行位置 | 配置文件在加载它的 server 进程内运行                                                              | reference/lua                |
| 重载     | 不监视文件；`rex config check`/`reload`；语法错误时保留上一次成功加载                             | customize/config             |
| 动作     | `rex.action{name,title,run,description,category,keywords,args,repeats}`                           | reference/lua                |
| 动作时限 | `run` 有 30 秒上限；`ui.*` 等待时间不计入                                                         | customize/actions、custom-ui |
| 快捷键   | `rex.bind(key, action[, args])` 或 `rex.bind(key, fn)`                                            | reference/lua                |
| 序列     | `ctrl+b>c`；Esc 取消；同键既绑定又作前缀时新者覆盖旧者并告警                                      | customize/key-sequences      |
| 模式     | `mode/key`；`client.mode.enter{name,once}`；`exclusive`；Esc 退出；模式内只能绑定动作名           | customize/key-modes          |
| 优先级   | 客户端默认 < 配置文件 < 应用内设置的快捷键                                                        | customize/keyboard-shortcuts |
| 事件     | `rex.on(event, fn(ctx, ev))`；`terminal.child_exited` 等                                          | reference/events             |
| UI       | `rex.ui.pick{title,placeholder,value,confirm,timeout,items,multiple,allow_other}`、`rex.ui.input` | customize/custom-ui          |
| 布局     | `rex.layout.block{flavor,options}`、`horizontal(ratio,a,b)`、`vertical(ratio,a,b)`                | reference/lua                |
| 浮层     | `session.new_layer{session_id, window_id?, bounds, layout, focus?, idempotency_key?}`             | reference/api                |
| 命令     | `rex.exec(argv, opts)`、`rex.exec.start`、`rex.exec.session`                                      | reference/lua                |

需要修正或补充的认知：

1. **`rex.on` 在 Rex 的配置文件中不生效。** reference/lua 的可用性表把 `rex.on` 在 “Config, at load” 列标为 Warning、“later” 列标为 Error，事件处理只在 `rex do` 脚本中可用。OMG 的 `omg-lua` 是常驻进程，`init.lua` 中注册事件处理是有意的超集设计（见第 8.4 节）。
2. **`bounds` 的线上格式是数组 `[x, y, w, h]`**（相对窗口宽高的分数，必须完全落在窗口内），不是带键的表。
3. **`rex.bind(key, fn)` 的 `return true` 表示“已处理”**，这依赖 Lua 与按键分发在同一进程。OMG 的 Lua 在另一个进程，按键是否被消费必须在注册时声明（见第 10.4 节）。
4. **`ui.*` 只能在动作的 `run` 及其直接调用的函数中使用**；在 `rex do` 中返回 `unsupported`。
5. **`rex.ui.*` 在命令面板中呈现**，不是独立浮层。
6. **Block 插件文档未核实。** `/rex/docs/build/block-plugins` 需要登录，未登录返回 404；`--block-dir DIR` 与 `--block-plugin-reload` 两个 CLI 参数已在 reference/cli 中核实。
7. Rex 的 “window” 在客户端上表现为 tab（`client.tab.new`），与本文“rex.window ≈ omg.tab”的映射一致。

## 3. 现状盘点（代码核对）

### 3.1 本地控制面

| 项目   | 现状                                                                                                                    | 证据                                                                                             |
| ------ | ----------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| 路径   | `<AppSupport>/<channel 目录>/control/v1.sock`，过长回退 `/tmp`                                                          | [OMGControlProtocol.swift](../macos/Sources/Features/Control/OMGControlProtocol.swift#L72-L117)  |
| 权限   | 目录 0700、socket 0600、`getpeereid` 同 UID、最多 256 连接                                                              | [OMGControlServer.swift](../macos/Sources/Features/Control/OMGControlServer.swift#L94)           |
| 分帧   | NDJSON，单帧上限 1 MiB；超限直接断开                                                                                    | [OMGControlProtocol.swift](../macos/Sources/Features/Control/OMGControlProtocol.swift#L8-L13)    |
| 版本   | `protocolVersion = 1` 只出现在 `ping`/`doctor` 结果中；无握手                                                           | [OMGControlProtocol.swift](../macos/Sources/Features/Control/OMGControlProtocol.swift#L8)        |
| 方法   | `ping`、`doctor`、`workspace.*`、`window.*`、`tab.*`、`pane.*`、`run`、`quick_terminal.*`、`editor.open`、`viewer.open` | [OMGControlProtocol.swift](../macos/Sources/Features/Control/OMGControlProtocol.swift#L15-L51)   |
| 通知   | 仅 `pane.event`                                                                                                         | [OMGControlProtocol.swift](../macos/Sources/Features/Control/OMGControlProtocol.swift#L292-L301) |
| 线程   | socket I/O 在一个串行队列，请求逐个跳到 MainActor                                                                       | [OMGControlService.swift](../macos/Sources/Features/Control/OMGControlService.swift#L138)        |
| 长请求 | `pane.wait`、`run --wait`、`editor.open --wait` 挂起回复，不阻塞线程                                                    | [OMGControlService.swift](../macos/Sources/Features/Control/OMGControlService.swift#L958-L1009)  |
| CLI    | Rust 阻塞 `std::os::unix::net::UnixStream`，每请求一个连接                                                              | [transport.rs](../session-runtime/src/omg_cli/transport.rs#L364-L388)                            |

**事件只有三种实际发出（已证实）。** `emitPaneEvent` 仅有三个调用点：`command_finished`（[OMGControlService.swift](../macos/Sources/Features/Control/OMGControlService.swift#L235)）、`child_exited`（[#L279](../macos/Sources/Features/Control/OMGControlService.swift#L279)）、`closed`（[#L298](../macos/Sources/Features/Control/OMGControlService.swift#L298)）。载荷里的 `title`/`cwd` 字段恒为 `nil`。

**现有缺陷与文档偏差（v2 需一并修正）：**

1. 订阅表无界、无退订方法、事件名不校验、无序号与快照。
2. 无背压：发送失败（`EAGAIN`）即断开连接（[OMGControlProtocol.swift](../macos/Sources/Features/Control/OMGControlProtocol.swift#L421-L432)）。推断（未运行验证）：接近 1 MiB 的 `pane.read` 回复在内核缓冲区满时也可能被中途断开。
3. [PLUGIN_DEVELOPMENT.md](PLUGIN_DEVELOPMENT.md) “Local control socket” 一节列出了 `title_changed`、`cwd_changed`、`focused`，代码从未发出；`-32004` 已定义但从未返回；socket 解析顺序写反（代码中 `--socket` 优先于 `OMG_CONTROL_SOCKET`，[transport.rs](../session-runtime/src/omg_cli/transport.rs#L187-L203)）。
4. 不带 `timeout_ms` 的 `pane.wait` 永久挂起；CLI 读回复也没有超时。

### 3.2 未发布的插件 wire 协议

[PluginProtocol.swift](../macos/Sources/Features/Plugins/PluginProtocol.swift) 定义 4 字节大端长度前缀加 JSON 的帧格式、`hello`/`welcome` 握手和 11 个 `PluginCapability`；[PluginHost.swift](../macos/Sources/Features/Plugins/PluginHost.swift) 定义 manifest、安装目录、能力求交与 `TabActivityStore`。

- 编解码、握手与路由**只在测试中实例化**，从未启动任何插件进程（[PLUGIN_DEVELOPMENT.md](PLUGIN_DEVELOPMENT.md#L1110-L1111)）。
- **但这两个文件不能直接删除。** 生产代码依赖其中的数据类型：`TabActivityState` 五态（[PluginProtocol.swift](../macos/Sources/Features/Plugins/PluginProtocol.swift#L28-L34)）、`TabActivity`、`PluginTabIcon`、`PluginSessionStatus`、`TabActivityStore`（[AppDelegate.swift](../macos/Sources/App/AppDelegate.swift#L130)）、`PluginManifest`（`builtin.ssh` 目录项）以及被 QuickInput 复用的 `maximumFrameLength`。
- `TabActivityStore` 在生产中**没有写入者**；真实 Agent 状态走 `TerminalController.agentActivities`（[TerminalController.swift](../macos/Sources/Features/Terminal/TerminalController.swift#L467)）。
- [check_omg_docs.py](../dist/check_omg_docs.py#L60-L81) **无条件读取** `PluginProtocol.swift`，并要求文档包含 `currentVersion == N` 与全部能力名。

### 3.3 Dock、Base 与现有浮层

- `NativeTerminalShell` 是 `leading | center | trailing` 三段（[NativeTerminalShell.swift](../macos/Sources/Features/Inspector/NativeTerminalShell.swift#L107-L121)），帧在 `applyFrames()` 手工计算（[#L808](../macos/Sources/Features/Inspector/NativeTerminalShell.swift#L808)）。该文件为 fork 自有。
- center 内容是 `AgentQuickInputDock` 包着 `TerminalSplitTreeView`（[TerminalView.swift](../macos/Sources/Features/Terminal/TerminalView.swift#L107)）。docked QuickInput 在 center 内部挤压终端，不是独立 Dock 列。
- `SplitTree<ViewType: NSView & Codable & Identifiable>`（[SplitTree.swift](../macos/Sources/Features/Splits/SplitTree.swift#L5)）是上游文件，**唯一实例化是 `SplitTree<Ghostty.SurfaceView>`**，约 20 个文件直接调用 SurfaceView API；编码版本 `currentVersion = 1` 严格校验。
- **Editor/Viewer 不是 SplitTree 叶子。** 它们覆盖在一个终端叶子上方，终端在下层继续运行（[TerminalSplitTreeView.swift](../macos/Sources/Features/Splits/TerminalSplitTreeView.swift#L81)、[EditorWorkspaceHost.swift](../macos/Sources/Features/Editor/EditorWorkspaceHost.swift#L29)）；“在分屏中打开”实际是先新建 shell 分屏再覆盖（[TerminalPathOpener.swift](../macos/Sources/Features/Editor/TerminalPathOpener.swift#L470-L500)）。
- 命令面板挂在 `TerminalView` 的 ZStack 中，覆盖整个窗口，包括左右栏（[TerminalView.swift](../macos/Sources/Features/Terminal/TerminalView.swift#L167-L189)）；条目在每次渲染时计算，无注册表（[TerminalCommandPalette.swift](../macos/Sources/Features/Command%20Palette/TerminalCommandPalette.swift#L71-L117)）。
- 恢复格式（AppKit v9 与 `TerminalWorkspaceSessionState`）都不记录任何非终端叶子。

### 3.4 扩展槽现状

| 槽位                | 现状                                                         | 证据                                                                                                                 |
| ------------------- | ------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------- |
| Inspector 插件 pane | 有 `registerPluginPane`/`updatePluginContent`，按 owner 校验 | [InspectorRegistry.swift](../macos/Sources/Features/Inspector/InspectorRegistry.swift#L429-L502)                     |
| Inspector 动作      | `InspectorPaneActionKind` 封闭且面向具体功能，无通用插件动作 | [InspectorRegistry.swift](../macos/Sources/Features/Inspector/InspectorRegistry.swift#L181-L211)                     |
| Inspector 内容      | 封闭枚举；`.fields`/`.list` **完全不接动作回调**             | [RightInspectorHost.swift](../macos/Sources/Features/Inspector/RightInspectorHost.swift#L585-L617)                   |
| Tab 图标/元数据     | 有 Composite provider 接口，但始终以空数组构造               | [VerticalTabBarView.swift](../macos/Sources/Features/Terminal/Tabs/VerticalTabBarView.swift#L559-L656)               |
| Tab 右键菜单        | 硬编码，无扩展点                                             | [NativeTabOutlineController.swift](../macos/Sources/Features/Terminal/Tabs/NativeTabOutlineController.swift#L30-L91) |
| 命令面板            | 无注册表；只能通过 Ghostty `command-palette-entry`           | [TerminalCommandPalette.swift](../macos/Sources/Features/Command%20Palette/TerminalCommandPalette.swift#L181-L195)   |

### 3.5 按键路由

- `AppDelegate.localEventKeyDown` 第一行是 `EditorCommandRouter.shared.handle(event)`（[AppDelegate.swift](../macos/Sources/App/AppDelegate.swift#L846-L847)）；之后的上游 Ghostty 回退逻辑只在没有 main window 时运行。
- **还存在第二个按键监视器**：每个 `TerminalController` 安装自己的 local keyDown monitor（[TerminalController.swift](../macos/Sources/Features/Terminal/TerminalController.swift#L809-L813)），处理工作区快捷键、History、Inspector 槽位、QuickInput 开关和 `⌥⌘` 方向键。Apple 不保证多个 local monitor 之间的调用顺序。
- 输入法 marked text 检查分散在各处；`EditorCommandRouter.handle` 与 `handleQuickInputKeyEvent` 本身没有检查。
- Ghostty 的 keybind、`keySequence` 和 `keyTables` 全部在 Zig 核心解析；Swift 只显示指示器（[SurfaceView_AppKit.swift](../macos/Sources/Ghostty/Surface%20View/SurfaceView_AppKit.swift#L2123-L2177)）。
- 没有统一快捷键注册表；最完整的冲突检测是 `TerminalWorkspaceStore.shortcutConflict`（[TerminalWorkspaceStore.swift](../macos/Sources/Features/Terminal/Workspaces/TerminalWorkspaceStore.swift#L272-L300)），会通过 `ghostty_config_key_is_binding` 检查 Ghostty 绑定。

### 3.6 构建与通道

- `session-runtime` 是唯一 Rust crate，无 workspace，Rust 工具链未固定；它交叉编译 Linux `omgd`（[build-session-runtime.py](../dist/macos/build-session-runtime.py#L196-L241)），因此 **mlua/Lua C 源码不得进入 `session-runtime/Cargo.toml`**。
- `omg` CLI 由脚本在 xcodebuild 之后 lipo 并拷入 `Contents/Resources/bin`，以 `com.jischeng.omg.cli` 签名（[sign_omg_app.sh](../dist/macos/sign_omg_app.sh#L123-L130)）。自签名发布关闭 hardened runtime（[sign_omg_app.sh](../dist/macos/sign_omg_app.sh#L4)）。
- OMG 设置按通道分目录：`~/.config/oh-my-ghostty[-dev|-dev-workspace|-dev-pty]/settings.json`（[OhMyGhosttySettings.swift](../macos/Sources/Features/Settings/OhMyGhosttySettings.swift#L48-L53)）；Ghostty 自身配置不分通道。
- 测试选择器中 `session-runtime/**` 既不在 `MODULES` 也不在 `NO_SWIFT_GLOBS`，改动会触发全部 Swift 套件（[omg_test_plan.py](../dist/omg_test_plan.py#L286-L289)）。

## 4. 概念模型

### 4.1 容器与内容

```mermaid
flowchart TD
  W[用户窗口] --> WS[工作区]
  WS --> T[Tab]
  T --> B[Base 平铺树]
  T --> L[Layer 栈]
  B --> K[Block]
  L --> K
  K --> C[内容]
```

- **容器**：用户窗口 → 当前工作区 → Tab → Base 平铺树或 Layer 内的布局树。容器只描述位置、尺寸、焦点和归属，不拥有进程。
- **内容（Block 背后的实体）**：本地 PTY/VT 会话、`omgd` 托管会话、原生 Editor/Viewer 文档、声明式原生组件。内容可以在容器之间移动（例如把浮层终端放回平铺区），身份不变。
- OMG 的工作区以 `(windowSessionID, workspaceID)` 管理标签组，同一工作区可以出现在多个用户窗口中（架构文档第 6.2.1 节）。因此 API 中的 Tab 始终带有所属窗口与工作区。

### 4.2 与 Rex 的概念映射

| Rex            | OMG                           | 说明                                   |
| -------------- | ----------------------------- | -------------------------------------- |
| server         | macOS 宿主进程                | 拓扑归宿主；OMG 无独立拓扑服务器       |
| session        | workspace（在某个用户窗口中） | Rex session 跨客户端，OMG 工作区跨窗口 |
| window         | tab                           | 一个 `TerminalController`              |
| layout / split | Base 平铺树                   | `SplitTree`                            |
| floating layer | Layer                         | 只覆盖 center 区域                     |
| block          | Block                         | 统一叶子抽象                           |
| terminal block | `omg.terminal` Block          | 背后可以是本地 PTY 或 `omgd` 会话      |
| —              | `omg.session`                 | OMG 新增：显式的 `omgd` 持久会话       |

`omg.session` 专指 `omgd` 会话（内容），不复用 Rex 的 session 含义，避免与工作区混淆；兼容层把 `rex.session.*` 翻译到 `omg.workspace/tab/layer`。

### 4.3 三种正交空间机制

| 机制  | 作用范围                              | 对 center 的影响     | 归属                       |
| ----- | ------------------------------------- | -------------------- | -------------------------- |
| Dock  | 窗口级：左栏、右栏、docked QuickInput | 挤压并重排           | `NativeTerminalShell` 不变 |
| Base  | Tab 级平铺                            | 对剩余空间按比例切分 | `SplitTree`                |
| Layer | Tab 级浮层，只覆盖 center 的内容区    | 不挤压，叠加         | 新增 fork 模块             |

- Dock 参数是像素宽度与显隐；Base 参数是比例切分；Layer 参数是归一化坐标、Z 序和焦点栈。三者不合并，避免一个模型同时承载互斥参数。
- Layer 不使用时不存在任何视图或开销。
- 插件不能移动或替换 Dock 区域本身，只能通过第 9 节的扩展槽向 Dock 中的指定位置提供内容。

## 5. 控制面 v2

### 5.1 设计决策

1. **唯一控制面**：继续使用 NDJSON JSON-RPC 2.0 和现有 socket 路径 `control/v1.sock`。文件名只是固定路径，协议版本在连接内协商；保留路径避免已有 shell 中的旧 CLI 和 `$EDITOR=omg edit --wait` 失效。
2. **v1 完全兼容**：未发送 `client.hello` 的连接按 v1 处理，主体为 `user`，可调用全部 v1 方法，行为不变（修复缺陷除外）。
3. **双向 JSON-RPC**：v2 连接中宿主也可以向客户端发请求（例如 `action.invoke`），客户端回复。JSON-RPC 2.0 允许双方同时充当请求方；id 空间按方向独立。宿主侧 `OMGControlFrame` 需从仅解码请求（`decodeRequest`）扩展为通用帧区分：含 `method` 与 `id` 为请求，含 `method` 无 `id` 为通知，含 `result`/`error` 与 `id` 为回复。
4. **单一事实源 schema**：方法、参数、结果、事件和能力由仓库中的机器可读 schema 描述（建议目录 `control-protocol/schema/`），Swift 契约测试、Rust 类型、`omg api list|describe` 都从它生成或校验。
5. **废弃 4 字节长度前缀格式**，吸收其概念（见第 5.9 节）。

### 5.2 握手与能力协商

客户端请求：

```json
{
  "jsonrpc": "2.0",
  "id": 1,
  "method": "client.hello",
  "params": {
    "protocol": { "min": 2, "max": 2 },
    "client": {
      "kind": "lua",
      "name": "omg-lua",
      "version": "0.27.0",
      "instance": "user"
    },
    "token": "<OMG_LUA_TOKEN，可选>",
    "capabilities": [
      "events",
      "actions",
      "keymap",
      "ui.prompt",
      "layer",
      "slots"
    ],
    "features": ["server_requests", "cancel"]
  }
}
```

宿主回复：

```json
{
  "jsonrpc": "2.0",
  "id": 1,
  "result": {
    "protocol": 2,
    "principal": { "kind": "user" },
    "granted": ["events", "actions", "keymap", "ui.prompt", "layer", "slots"],
    "host": { "app_version": "0.27.0", "channel": "release" },
    "limits": { "max_frame_bytes": 1048576, "max_pending_events": 4096 }
  }
}
```

- 版本不相交时返回 `-32011`，不做猜测性降级（延续架构文档第 4.2 节）。
- `principal` 由宿主决定，不由客户端声明：
  - 无 token：`user`（同 UID 的 CLI 与脚本）。
  - 宿主为受监管的 `omg-lua` 实例生成的一次性 token，并校验对端 PID（`LOCAL_PEERPID`）与受监管子进程一致：`user` 实例得到 `user`，第三方实例得到 `plugin:<id>`。阶段 0 需在 [OMGControlServer.swift](../macos/Sources/Features/Control/OMGControlServer.swift#L163-L180) 的 `acceptPending` 中补读 `getsockopt(fd, SOL_LOCAL, LOCAL_PEERPID, ...)` 并记录到 `OMGControlConnection`（当前仅校验 `getpeereid`）。
- `granted` 是“请求能力 ∩ manifest 声明 ∩ 主体允许”的交集，运行期不能扩大。
- 宿主在 hello 之后才向该连接发送服务端请求；v1 连接永远不会收到服务端请求。

### 5.3 方法族

| 族       | 方法                                                                                                   | 说明                                                             |
| -------- | ------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------- |
| 连接     | `client.hello`、`client.ready`、`client.bye`                                                           | `ready` 携带 generation，用于原子切换重载；`omg do` 不发 `ready` |
| 元数据   | `api.list`、`api.describe`                                                                             | 从 schema 生成                                                   |
| 拓扑     | `workspace.*`、`window.*`、`tab.*`、`pane.*`                                                           | 保留 v1，补 `tab.move`、`pane.move`、`pane.swap`、`pane.resize`  |
| 运行     | `run`、`editor.open`、`viewer.open`                                                                    | 保留 v1                                                          |
| 事件     | `events.subscribe`、`events.unsubscribe`、`events.snapshot`                                            | 取代 `pane.events`（保留为别名）                                 |
| 动作     | `action.register`、`action.unregister`、`action.invoke`、`action.list`                                 | 宿主→客户端的 `action.invoke` 为服务端请求                       |
| 按键     | `keymap.apply`、`keymap.list`、`keymap.check`、`keybinding.invoke`、`mode.enter`、`mode.exit`          | 整体替换，按 generation；`keybinding.invoke` 为服务端通知        |
| 交互     | `ui.pick`、`ui.input`、`ui.notify`                                                                     | `pick`/`input` 为挂起式 RPC；`notify` 为非阻塞系统通知           |
| 浮层     | `layer.open`、`layer.close`、`layer.update`、`layer.raise`、`layer.lower`、`layer.focus`、`layer.list` | 见第 11 节                                                       |
| Block    | `block.list`、`block.describe`、`block.call`、`block.move`、`block.float`、`block.dock`                | 见第 12 节                                                       |
| 会话内容 | `session.list`、`session.attach`、`session.terminate`                                                  | `omgd` 会话（与 `client.*` 连接生命周期彻底分离）                |
| 扩展槽   | `slot.inspector.*`、`slot.tab.*`、`slot.status.*`                                                      | 见第 9 节                                                        |
| 配置     | `config.reload`、`config.status`                                                                       | 由宿主转交监管器                                                 |

方法名一律 `族.动作`，参数与结果使用 snake_case，与 v1 一致。

### 5.4 挂起式 RPC 与取消

`ui.pick`、`ui.input`、`pane.wait`、`editor.open --wait` 统一为“挂起式请求”：宿主保留请求，直到产生结果、超时、取消或连接断开。

- 取消：客户端发送通知 `$/cancel {"id": <请求 id>}`；宿主撤下 UI 并以 `-32012` 回复原请求。
- 超时：`ui.pick`/`ui.input` 默认 300 秒、上限 3600 秒（与 Rex 一致）；v1 连接的 `pane.wait` 保持原有默认超时不变，v2 下支持显式超时与 `$/cancel` 取消（CLI 默认在 Ctrl-C 时发送取消）。`ui.notify` 为非阻塞通知，不进入弹窗排队。
- `ui.*` 结果统一为 `{"status":"ok|cancelled|timeout|busy|no_window|unsupported","value":...}`，不把用户取消当作错误。
- 同一窗口同时只呈现一个 `ui.*`；其他请求排队，排队上限 8，超出返回 `busy`。
- 连接断开时撤下其所有 UI、按键模式、浮层（非持久浮层）与扩展槽内容。

### 5.5 事件模型

订阅：

```json
{
  "jsonrpc": "2.0",
  "id": 7,
  "method": "events.subscribe",
  "params": {
    "topics": [
      "pane.title_changed",
      "pane.command_finished",
      "tab.activity_changed"
    ],
    "filter": { "tab_id": "…" },
    "snapshot": true
  }
}
```

回复 `{"subscription":"s1","seq":120,"snapshot":{...}}`；之后的通知：

```json
{
  "jsonrpc": "2.0",
  "method": "event",
  "params": {
    "subscription": "s1",
    "seq": 121,
    "topic": "pane.title_changed",
    "ts_ms": 1765278000000,
    "data": { "pane_id": "…", "tab_id": "…", "title": "vim" }
  }
}
```

主题目录（未知主题在订阅时返回 `-32602`）：

| 主题前缀     | 事件                                                                          | 现有数据来源                                                |
| ------------ | ----------------------------------------------------------------------------- | ----------------------------------------------------------- |
| `pane.`      | `opened`、`closed`、`focused`、`title_changed`、`cwd_changed`、`bell`         | `SurfaceView` 标题、pwd、聚焦                               |
| `pane.`      | `command_finished`、`child_exited`                                            | 现有三处发出点（补透出 `duration_ms`，不含 `command` 文本） |
| `pane.`      | `progress_changed`、`process_changed`、`input_blocked_changed`                | OSC 9;4、前台 PID 采样、Secure Input                        |
| `agent.`     | `activity_changed`                                                            | `agentActivities` 五态与 attention 种类                     |
| `tab.`       | `created`、`closed`、`selected`、`title_changed`、`moved`、`activity_changed` | 工作区状态                                                  |
| `workspace.` | `created`、`renamed`、`deleted`、`switched`                                   | `TerminalWorkspaceState`                                    |
| `window.`    | `created`、`closed`、`focused`                                                | 控制器生命周期                                              |
| `layer.`     | `opened`、`closed`、`focused`、`bounds_changed`                               | 新增                                                        |
| `block.`     | `created`、`closed`、`moved`                                                  | 新增                                                        |
| `config.`    | `reloaded`、`failed`                                                          | 监管器（`config.ready` 为 `omg-lua` 本地生命周期事件）      |
| `keymap.`    | `changed`、`mode_changed`                                                     | 按键路由                                                    |

- `agent.activity_changed` 的 `state` 取值严格为 `idle|working|done|needsAttention|error`（[PluginProtocol.swift](../macos/Sources/Features/Plugins/PluginProtocol.swift#L28-L34)）。
- `pane.process_changed` 复用现有每秒一次的前台进程组采样，只在变化时发出，不新增轮询。
- 不提供原始输出事件；读取屏幕仍走 `pane.read`，受 Secure Input 与只读状态约束。

### 5.6 背压

1. 每个连接一个有界发送队列（默认 4096 帧或 8 MiB），由可写事件驱动写出，**替换“`EAGAIN` 即断开”**，同时修复大回复被中途断开的风险。
2. 回复与服务端请求走优先通道，永不丢弃；超出硬上限（32 MiB）才断开。
3. 事件可合并：`title_changed`、`cwd_changed`、`bounds_changed`、`progress_changed` 按 `(topic, 对象 id)` 只保留最新值。
4. 不可合并事件溢出时丢弃，并在队列恢复后发送一次 `events.overflow {subscription, dropped, last_seq}`；客户端据 `seq` 缺口调用 `events.snapshot` 重新同步。
5. 事件扇出在后台队列编码，主线程只投递一次。

### 5.7 错误码

保留 v1 全部错误码（-32700 至 -32005），新增：

| 码     | 含义                       |
| ------ | -------------------------- |
| -32010 | 能力未授予                 |
| -32011 | 协议版本不兼容或未完成握手 |
| -32012 | 请求已取消                 |
| -32013 | 资源忙（例如 UI 排队已满） |
| -32014 | generation 过期或冲突      |
| -32015 | 超出速率或数量上限         |
| -32016 | 当前上下文不支持           |

`-32004` 要么在 v2 中真正用于“目标 pane 在执行中关闭”，要么从文档删除；建议前者，`pane.wait` 的 `reason:"closed"` 仍作为成功结果保留。

### 5.8 Rust 侧协议 crate

新增纯 Rust、无平台依赖的 `control-protocol/` crate：只含 serde 类型、方法与主题常量、错误码、NDJSON 编解码。`session-runtime`（`omg` CLI）和 `lua-runtime` 都以 path 依赖引用；它能交叉编译到 Linux，不影响 `omgd`。

### 5.9 对 `PluginProtocol.swift`/`PluginHost.swift` 的处置：退役 wire，吸收概念

1. **退役**：4 字节长度前缀帧、`PluginWireMessage`、`PluginHello`/`PluginWelcome`、`PluginMessageRouter` 与相关测试。理由：从未上线、与控制面重复、两套协议会导致能力与审计逻辑分叉。
2. **吸收**：nonce 握手 → `client.hello` token；能力求交 → v2 授权；`TabActivityStore` 的 owner/revision/TTL 租约 → 扩展槽租约（第 9 节）；失败码 → v2 错误码。
3. **搬迁**：`TabActivityState`、`TabActivity`、`PluginTabIcon`、`TabAttentionKind`、`TabActivityPhase`、`PluginSessionStatus`、`TabActivityStore` 先**原样移动**到新的 fork 文件（例如 `Features/Plugins/TabActivityModel.swift`），不改语义；QuickInput 改用自己的长度常量。
4. **manifest**：`PluginManifest` 演进为 v2 manifest（第 13.3 节）；`builtin.ssh` 目录项保留。
5. **同一提交**更新 [check_omg_docs.py](../dist/check_omg_docs.py#L60-L81)：改为从 v2 能力注册表读取能力名，并要求 [PLUGIN_DEVELOPMENT.md](PLUGIN_DEVELOPMENT.md) 记录 `protocol == 2`；同步改写该文档的 “API and protocol versioning”、“Wire format”、“Capabilities” 三节（AGENTS.md 要求插件 API 变更同提交更新文档与测试）。

## 6. `omg-lua` 运行时

### 6.1 进程与 crate

- 新 crate：`lua-runtime/`，产物 `omg-lua`，独立 `Cargo.toml` 与 `Cargo.lock`，只面向 macOS（arm64 与 x86_64，lipo 为 universal）。
- 位置：`Contents/Resources/bin/omg-lua`，签名标识 `com.jischeng.omg.lua`。
- 依赖：`mlua`（`vendored`、`async`、`serialize`）、`tokio`（current-thread 运行时）、`control-protocol`。
- 构建：新增 `dist/macos/build-lua-runtime.py`（参照 `build-mobile-support.py`），并接入 `install-dev.sh`、`install-pty-dev.sh`、`build-release.sh`、`package-release.sh`、`sign_omg_app.sh`、`omg_signing.py` 及其测试、`omg_release.py` 的门禁命令。不改 Xcode 工程。
- 同时为 Rust 增加 `rust-toolchain.toml`，固定两个 crate 的编译器版本。

### 6.2 Lua 引擎评估

| 选项          | 优点                                                 | 缺点                                                                        |
| ------------- | ---------------------------------------------------- | --------------------------------------------------------------------------- |
| PUC Lua 5.1.5 | 与 Rex 语义一致；mlua 支持内存上限与指令钩子；体积小 | 上游冻结；性能一般                                                          |
| LuaJIT 2.1    | 5.1 语义、性能最好                                   | FFI 可绕过沙箱，必须移除；JIT 下钩子不可靠；mlua 不支持其内存上限；滚动发布 |
| Luau          | 为不可信代码设计的沙箱、类型检查、活跃维护           | 无 `io`，`os` 只剩时间函数，`setfenv` 受限；Rex 与 Neovim 生态的 Lua 需修改 |
| Lua 5.4       | 维护中，整数类型                                     | 与 Rex 不兼容（`setfenv`、`unpack`、`module`）                              |

**已锁定：PUC Lua 5.1.5（mlua `lua51` + `vendored`）。** 配置脚本不是性能热点；5.1 语义与 Rex、Neovim、LuaLS 的默认目标一致；沙箱所需的内存上限、指令计数钩子和每块环境（`setfenv`）都可用。阶段 1 开工前需先做 30 分钟最小 Rust PoC，验证 `mlua`（`lua51` + `vendored` + `async` + `set_hook` + `set_memory_limit`）在 macOS `arm64`/`x86_64` universal 交叉编译下的行为；若遇到阻断再切换至 Lua 5.4 + 轻量 5.1 垫片。是否改用 Luau 作为第三方插件引擎在阶段 6 前复评。

### 6.3 并发模型

- 单线程 tokio current-thread 运行时加 `LocalSet`；`Lua` 状态不跨线程。
- 每个动作、事件处理、计时器回调是一个独立协程任务。`omg.ui.pick`、`omg.exec`、`omg.sleep` 等在 Lua 中看起来是同步调用，底层通过 mlua 的 async 函数挂起协程。
  - **Lua 5.1 协程边界保护**：PUC Lua 5.1 不支持跨 C/`pcall`/metamethod 边界 yield。`omg-lua` 启动时以协程安全的纯 Lua 包装替换全局 `pcall`/`xpcall`（使 `pcall(omg.ui.pick, ...)` 可正常工作），并在文档中明确 metamethod 内不得调用异步 `omg.*` API。
- **CPU 时间片**：指令计数钩子每 10 万条指令检查一次；单个任务连续运行超过 200 ms 不让出即在任务状态上置**粘性取消标记**（`cancelled = true`）并抛出错误，且任何 `pcall`/`xpcall` 在检测到粘性取消标记时必须继续向上冒泡而不吞掉错误，确保超时任务被彻底终止、运行时继续服务其他任务。
- **墙钟预算**：动作默认 30 秒（与 Rex 一致），等待用户回答 `ui.*` 的时间不计入；超时取消任务及其启动的命令。
- **内存上限**：`user` 实例默认 512 MiB，第三方实例默认 64 MiB（mlua `set_memory_limit`）。

### 6.4 传输

- tokio `UnixStream`，按行分帧，单帧上限 1 MiB，与宿主一致。
- 完整的双向 JSON-RPC peer：出站请求表、入站请求分发、`$/cancel`、心跳（`ping` 每 10 秒，45 秒无响应视为断开，沿用 `omgd` relay 的参数）。
- 现有阻塞 [transport.rs](../session-runtime/src/omg_cli/transport.rs) 只服务一次性 CLI，保持不变；共享的是 `control-protocol` 中的类型与编解码。

### 6.5 生命周期与监管

```mermaid
flowchart TD
  A[宿主启动] --> B{存在 init.lua}
  B -->|否| Z[不启动进程]
  B -->|是| C[生成 token 并启动]
  C --> D[hello 与加载]
  D --> E{加载成功}
  E -->|是| F[ready 并提交]
  E -->|否| G[保留旧代并报告]
```

- **由谁启动**：宿主中新增的 fork 模块 `LuaRuntimeSupervisor`，在控制面监听成功之后启动（紧邻 [AppDelegate.swift](../macos/Sources/App/AppDelegate.swift#L367-L368) 的启动点，测试环境下不启动）。`omg-lua` 生命周期与 App 相同，不使用 launchd；父进程退出时通过 `getppid` 检测自行退出（沿用 `omgd` relay 做法）。
- **零成本**：没有 `init.lua` 且没有启用的第三方插件时不启动任何进程，延续架构文档“无外部插件时无额外子进程”的退出条件。
- **重载是原子的**：`config.reload` 启动新实例；新实例加载成功并发送 `client.ready {generation}` 后，宿主一次性提交其动作、按键表与扩展槽内容，然后终止旧实例。加载失败（语法错误、`init.lua` 顶层抛错）时旧实例和旧内容保持不变，错误通过通知与 `omg config status` 呈现。这与 Rex“保留上一次成功加载”的语义一致，又不需要在同一 Lua 状态中回滚。`omg do` 启动的一次性脚本实例不发送 `client.ready`，不参与 generation 切换，也不覆盖常驻 `init.lua` 注册的动作、按键表或扩展槽。
- **部分错误**：单个 `omg.bind` 或 `omg.action` 参数错误只跳过该条，记录 `文件:行` 警告，其余继续加载（与 Rex 一致）。
- **崩溃退避**：0.5 秒 × 2^n，上限 30 秒；2 分钟内崩溃 5 次则停用并提示，`omg config reload` 或设置页按钮重新启用。
- **跨重载状态**：`omg.state` 提供按实例隔离的小型 JSON 键值存储（`<AppSupport>/<channel>/lua/state/<instance>.json`，0600，上限 1 MiB），其余 Lua 全局状态不跨重载。
- **不监视文件**：默认显式重载，命令面板提供 “Reload Lua Config”。是否加入自动重载列为开放问题。

### 6.6 路径

| 通道          | `init.lua`                                       |
| ------------- | ------------------------------------------------ |
| Release       | `~/.config/oh-my-ghostty/init.lua`               |
| Dev           | `~/.config/oh-my-ghostty-dev/init.lua`           |
| Dev Workspace | `~/.config/oh-my-ghostty-dev-workspace/init.lua` |
| Dev PTY       | `~/.config/oh-my-ghostty-dev-pty/init.lua`       |

- 与 `settings.json` 同目录，由同一处通道逻辑计算（[OhMyGhosttySettings.swift](../macos/Sources/Features/Settings/OhMyGhosttySettings.swift#L48-L53)），保证 Dev 安装永远不读 Release 配置。
- `package.path` 为 `<配置目录>/lua/?.lua;<配置目录>/lua/?/init.lua`，再追加应用包内的 `Resources/lua/?.lua`（内置模块与 `omg.compat.rex`）。
- 第三方插件沿用现有安装布局：`<AppSupport>/<channel>/Plugins/<id>/`，数据在 `PluginData/<id>/`。

### 6.7 CLI

| 命令                                                | 行为                                               |
| --------------------------------------------------- | -------------------------------------------------- |
| `omg config path`                                   | 打印当前通道的 `init.lua` 路径                     |
| `omg config check [path]`                           | 离线启动 `omg-lua check`，报告语法与 API 参数错误  |
| `omg config check --live`                           | 额外询问运行中的宿主，报告按键冲突与未知动作       |
| `omg config reload`                                 | 原子重载                                           |
| `omg config status`                                 | 当前 generation、实例状态、最近错误                |
| `omg do <script> [args…]`                           | 启动独立 `omg-lua run`，以 `user` 身份连接执行脚本 |
| `omg do <file> --action <name>`                     | 加载文件并只运行一个动作，不影响运行中的配置       |
| `omg api list` / `describe <m>` / `call <m> [json]` | 基于 schema                                        |
| `omg events [--topic …]`                            | 泛化后的事件流，`omg pane events` 保留             |
| `omg keymap`                                        | 合并后的按键表及每条的来源                         |

`omg do` 中 `ui.*` 返回 `unsupported`（与 Rex 一致），事件处理和计时器可用，脚本顶层结束且无活动任务时退出。

### 6.8 沙箱

`user` 实例（完全信任，等同本机 CLI）：

- 完整标准库，但 `os.execute`、`io.popen` 抛错并提示改用 `omg.exec`；`os.exit` 抛错（防止终止运行时）。
- `omg.exec(argv, opts)`：不经 shell；`timeout` 默认 30 秒；`stdout`/`stderr` 默认各截断到 1 MiB，可调上限 16 MiB，结果带 `truncated`；子进程在独立进程组中，所属任务结束时 SIGTERM，2 秒后 SIGKILL，除非 `detach = true`。
- `omg.call(method, params)`：原样调用控制面任意方法。

第三方实例（最小权限）：

- 标准库子集：基础库（去掉 `dofile`、`loadfile`，`load`/`loadstring` 只接受文本并强制插件环境）、`string`、`table`、`math`、`coroutine`、`os.clock/time/date`；无 `io`、无 `debug`、无 `package.loadlib`。
- `require` 只能解析插件自身目录。
- 文件访问只有 `omg.fs`，限定在 `PluginData/<id>/`。
- 没有网络 API。
- 每个 `omg.*` 函数在运行时先按能力快速拒绝，宿主再做权威校验。

## 7. Lua API 概览（`omg.*`）

### 7.1 可用性

| API                                                         | `init.lua` 加载期 | `init.lua` 回调内 | `omg do`      |
| ----------------------------------------------------------- | ----------------- | ----------------- | ------------- |
| `omg.bind`、`omg.unbind`、`omg.mode`                        | 是                | 否                | 无效果        |
| `omg.action`                                                | 是                | 否                | 是            |
| `omg.on`、`omg.off`                                         | 是                | 是                | 是            |
| `omg.ui.pick`、`omg.ui.input`                               | 否                | 仅动作内          | `unsupported` |
| `omg.ui.notify`                                             | 否                | 是（含事件内）    | 是            |
| 拓扑、Layer、Block、扩展槽调用                              | 否（尚无 ready）  | 是                | 是            |
| `omg.exec`、`omg.after`、`omg.every`、`omg.json`、`omg.log` | 是                | 是                | 是            |

加载期禁止拓扑调用的原因：`client.ready` 之前宿主尚未提交该 generation；需要启动时布局请使用 `omg.on("config.ready", fn)`（由 `omg-lua` 在宿主确认 `client.ready` 后在本地触发，不经控制面 `events.subscribe` 订阅）。

### 7.2 命名空间

| 命名空间                                                | 主要函数                                             |
| ------------------------------------------------------- | ---------------------------------------------------- |
| `omg.action` / `omg.invoke`                             | 定义、调用动作                                       |
| `omg.bind` / `omg.unbind` / `omg.mode` / `omg.bindings` | 按键                                                 |
| `omg.on` / `omg.off` / `omg.wait`                       | 事件                                                 |
| `omg.ui`                                                | `pick`、`input`、`notify`                            |
| `omg.workspace` / `omg.tab` / `omg.pane`                | 拓扑查询与操作                                       |
| `omg.session`                                           | `omgd` 会话：`list`、`attach`、`terminate`           |
| `omg.layout`                                            | `block`、`horizontal`、`vertical`                    |
| `omg.layer`                                             | `open`、`close`、`toggle`、`update`、`focus`、`list` |
| `omg.block`                                             | 句柄：`b:read{}`、`b:send{}`、`b:close()`            |
| `omg.inspector` / `omg.tabs` / `omg.status`             | 扩展槽                                               |
| `omg.exec` / `omg.after` / `omg.every` / `omg.sleep`    | 进程与计时                                           |
| `omg.json` / `omg.log` / `omg.state` / `omg.api`        | 工具                                                 |

所有调用返回 `result` 或 `nil, err`，不抛错（与 Rex 一致）；`err` 是带 `code` 与 `message` 的表，`tostring(err)` 得到可读消息。

### 7.3 示例

```lua
-- ~/.config/oh-my-ghostty/init.lua
local leader = "ctrl+space>"

omg.bind(leader .. "z", "pane.zoom")
omg.bind(leader .. "shift+5", "pane.split", { direction = "right" })

omg.mode("resize", { exclusive = true })
omg.bind(leader .. "r", "mode.enter", { name = "resize" })
omg.bind("resize/left", "pane.resize", { direction = "left", amount = 5 })
omg.bind("resize/right", "pane.resize", { direction = "right", amount = 5 })

omg.action{
  name = "open_project",
  title = "Open Project…",
  category = "Workflows",
  run = function(ctx)
    local r = omg.exec({ "zoxide", "query", "-l" }, { timeout = 5 })
    if not r or not r.ok then return end
    local items = {}
    for dir in r.stdout:gmatch("[^\n]+") do
      items[#items + 1] = { id = dir, title = dir:match("[^/]+$"), subtitle = dir, icon = "folder" }
    end
    local dir = omg.ui.pick{ title = "Open project", items = items }
    if not dir then return end
    omg.tab.new{
      layout = omg.layout.horizontal(0.6,
        omg.layout.block{ flavor = "omg.terminal", options = { cwd = dir } },
        omg.layout.block{ flavor = "omg.terminal", options = { cwd = dir, command = { "lazygit" } } }),
    }
  end,
}
omg.bind("cmd+shift+o", "open_project")

-- 每个 Tab 一个可切换的浮动草稿终端，背后是 omgd 持久会话
omg.action{
  name = "scratch",
  title = "Toggle Scratch Terminal",
  run = function(ctx)
    omg.layer.toggle{
      key = "scratch",
      bounds = { 0.1, 0.1, 0.8, 0.7 },
      layout = omg.layout.block{
        flavor = "omg.terminal",
        options = { session = "persistent" },
      },
      on_close = "detach",
    }
  end,
}
omg.bind("cmd+`", "scratch")

omg.on("pane.command_finished", function(ctx, ev)
  if ev.exit_code ~= 0 and ev.duration_ms and ev.duration_ms > 10000 then
    omg.ui.notify{
      title = "Command failed",
      body = string.format("Exit %d (%.1fs)", ev.exit_code, ev.duration_ms / 1000),
    }
  end
end)
```

## 8. 动作、事件与 UI

### 8.1 动作

- `omg.action{name, title, run, description?, category?, keywords?, args?, repeats?, palette?}` 与 Rex 字段一致，额外的 `palette`（默认 `true`）控制是否进入命令面板。
- 动作名全局唯一：内置动作使用 `族.动作`（如 `pane.split`），用户动作只允许小写字母、数字与下划线，第三方动作自动加前缀 `<plugin-id>.`。
- 宿主维护动作注册表：内置动作由宿主实现；Lua 动作由宿主通过 `action.invoke` 服务端请求回调到所属连接。
- `ctx` 包含 `workspace_id`、`window_id`、`tab_id`、`pane_id`、`block_id`、`layer_id?`、`origin`（`key|palette|event|timer|cli|menu`）。

### 8.2 内置动作目录

首批与 v1 方法对齐：`tab.new|close|next|previous|goto`、`pane.split|close|zoom|focus|resize|swap`、`workspace.switch|new`、`layer.close|focus_next`、`mode.enter|exit|exit_all`、`palette.open`、`quick_input.toggle`、`inspector.toggle`、`sidebar.toggle`、`pane.send_key`、`config.reload`。动作目录由 schema 生成，`omg api list --actions` 可查。

### 8.3 UI

- `omg.ui.pick`/`omg.ui.input` 参数与 Rex 一致（`items` 最多 2000 项；`multiple`；`allow_other` 返回 `{text=…}`；`icon` 使用 SF Symbols 名的白名单子集）。
- 呈现复用现有原生命令面板控制器（[OMGCommandPaletteController.swift](../macos/Sources/Features/Command%20Palette/OMGCommandPaletteController.swift#L20)），保持 IME、键盘导航与外观一致。
- `omg.ui.pick` / `omg.ui.input` 只能在动作执行期间调用（与 Rex 一致），避免后台脚本随时弹窗打断用户输入。
- `omg.ui.notify` 走现有系统通知通道（非阻塞、不抢焦点），在动作与事件回调内均可用，受系统通知权限与速率上限约束。

### 8.4 事件处理

- `omg.on(topic, fn(ctx, ev))` 在 `init.lua` 中可用（相对 Rex 的有意超集）：`omg-lua` 常驻，订阅在 `ready` 后由运行时统一发起，处理函数以协程运行，受第 6.3 节的预算约束。
- 运行时按已注册主题合并为最少订阅，并在 `seq` 出现缺口时自动 `events.snapshot`，向 Lua 发出 `events.resynced`。
- `ev` 直接带主题字段（与 Rex 一致），同时保留 `ev.topic` 与 `ev.data`。

## 9. 扩展槽（Dock 区域的定制）

### 9.1 原则

- 插件不能拿到 `NSView`、`NSWindow` 或 SwiftUI View，只能提交声明式数据（延续 [inspector.md](architecture/inspector.md) 的边界）。
- 每份内容都是**租约**：键为 `(owner, slot, target)`，带单调递增 revision 与可选 TTL；连接断开、目标关闭、显式清除或 TTL 到期时撤销。实现复用 `TabActivityStore` 已有的校验逻辑。
- 多来源仲裁固定：用户手动设置 > Agent 状态 > `user` 实例 > 第三方插件（按安装顺序），不使用“最后写入者获胜”。

### 9.2 Inspector pane

```lua
omg.inspector.pane{
  id = "ports",
  title = "Ports",
  icon = "network",
  render = function(ctx)
    return omg.ui.list{
      items = { { id = "3000", title = "localhost:3000", actions = { "open", "kill" } } },
    }
  end,
  on_action = function(ctx, action, item_id) end,
}
```

宿主侧改造：

1. `InspectorPaneContent` 新增通用声明式内容 `.declarative(InspectorNode)`，节点集：`section`、`text`、`markdown`、`fields`、`list`（行可带动作）、`button`、`toggle`、`progress`、`separator`、`empty`。节点数与文本长度有上限。
2. `InspectorPaneActionKind` 新增 `.plugin(actionID: String, itemID: String?, payload: JSONValue?)`，由 `RightInspectorHost` 为声明式内容接线，回调经 registry 的 `actionHandlers` 路由到 owner 连接。
3. `presentationDidChange` 不再硬编码 Git/Files/Info 的 pane id，对所有已注册 pane 发出 `appeared`/`disappeared`，插件据此懒计算。
4. 推送更新通过 `slot.inspector.update{pane_id, tab_id?, content, revision}`，映射到现有 `updatePluginContent`。

### 9.3 Vertical Tabs

- `slot.tab.decorate{tab_id, revision, ttl?, icon?, badge?, subtitle?, tooltip?}`：通过现有 `CompositeGhosttyTabIconProvider` 与 `CompositeGhosttyTabMetadataProvider`（目前空数组构造）注入。
- 插件装饰进入独立的 accessory 位置，不能覆盖 focused Surface 的 Agent logo、working ring 与右侧状态槽（架构文档第 6.1 节的展示规则不变）。
- `slot.tab.menu{items=[{id,title,action}]}`：在 `NativeTabContextMenu.make` 中追加一个由宿主绘制分隔线的扩展分区，点击调用对应动作。
- Horizontal Tabs 保持 Ghostty 原生呈现，不显示插件装饰（与现有原则一致）。

### 9.4 命令面板

新增 `ExtensionCommandStore`（fork 文件，`@Published`），作为 `TerminalCommandPaletteView.commandOptions` 的又一个来源；`CommandOption` 用动作名作为稳定 id，不再每次生成新 UUID，以保持选择与排序稳定。

### 9.5 状态

`omg.status.set{pane_id, state, message?, ttl?}` 中 `state` 取五态之一，作为一个虚拟 Agent 上下文（`omg-lua-<owner>`）进入现有每 Surface 最多 32 个上下文的归一化管线（[plugin-status-contract.md](plugin-status-contract.md)），因此自动获得 Vertical Tabs、Inbox 和通知的一致呈现与清理语义。

### 9.6 QuickInput

QuickInput 仍是 Dock，不开放视图定制。扩展只能通过动作调用 `quick_input.toggle`、`quick_input.insert{text}`（只写草稿，不发送）；发送到 PTY 仍需用户按键确认（架构文档第 5.3 节）。

## 10. 按键与模式路由

### 10.1 单一分发器

新增 fork 文件 `OMGKeyDispatcher`。上游 `AppDelegate.localEventKeyDown` 中现有的一行 `EditorCommandRouter.shared.handle(event)` 替换为一行 `OMGKeyDispatcher.shared.handle(event)`，不增加其他上游改动。`TerminalController` 自己的 local monitor 迁入分发器作为一个阶段，消除两个 monitor 之间顺序不确定的问题。

```mermaid
flowchart TD
  E[keyDown] --> G{marked text 或 sheet}
  G -->|是| P[放行]
  G -->|否| C{捕获者存在}
  C -->|是| Q[交给捕获者]
  C -->|否| R[编辑器路由]
  R --> S[OMG 序列与模式]
  S --> U[用户与内置绑定]
  U --> P
```

阶段顺序：

1. **守卫**：first responder 有 marked text、存在 attached sheet、处于原生 Tab Overview（`window.tabGroup?.isOverviewVisible == true` 时保留 `Esc` 关闭 Overview，原位于 [AppDelegate.swift](../macos/Sources/App/AppDelegate.swift#L852-L858)）、事件不属于 OMG 终端窗口时一律放行或走系统行为。在分发器统一做一次，各处分散的检查可以逐步收敛。
2. **捕获者**：快捷键录制按钮、正在呈现的 `ui.*`、焦点在声明式 Layer 组件中时，按键先交给它们。
3. **编辑器路由**：现有 `EditorCommandRouter`（Monaco、Markdown 预览、Inspector 复制）。注意：[EditorCommandRouter.swift](../macos/Sources/Features/Editor/EditorCommandRouter.swift#L180-L191) 当前在分发编辑器前硬编码拦截了 `tabNumberModifiers + 1..9` 切 Tab；阶段 2 必须把该逻辑从 `EditorCommandRouter` 抽离到第 6 阶段绑定表（按 Settings 显式修改 vs 内置默认分层），避免其绕过 `exclusive` 模式或阻止 Lua 覆盖 `⌘1`–`⌘9`。
4. **Ghostty 核心序列进行中**：focused Surface 的 `keySequence` 或 `keyTables` 非空时放行，由 Zig 核心继续处理。
5. **OMG 序列与模式**：进行中的 `>` 前缀和模式栈（最新进入的模式先匹配；`exclusive` 模式吞掉未绑定按键；Esc 退出当前模式或取消序列，除非模式绑定了 Esc）。
6. **绑定表**：按第 10.2 节的优先级匹配用户与内置绑定。
7. 未命中则放行给 AppKit（菜单 key equivalent、Surface、PTY）。

### 10.2 冲突与优先级

从高到低：

1. Settings > Shortcuts 中用户**显式修改过**的 OMG 快捷键（等于默认值的不算显式）。
2. `user` 实例的 `omg.bind`。
3. OMG 内置默认快捷键（工作区、QuickInput、Inspector 槽位等）。
4. Ghostty keybind（默认与用户 Ghostty 配置）以及菜单快捷键。

- 这与 Rex 的“默认 < 配置文件 < 应用内设置”一致；Lua 绑定会遮蔽同键的 Ghostty keybind 和菜单项，是否接受该取舍列为开放问题。
- `omg.unbind` 可以解除 OMG 内置默认绑定；Ghostty 自身绑定仍用 Ghostty 配置的 `keybind = …=unbind` 解除。
- 所有遮蔽关系由 `keymap.check` 计算，`omg config check --live` 与 `omg keymap` 列出双方来源（`init.lua:12`、`Settings`、`ghostty config`）；Settings > Shortcuts 的冲突提示扩展为包含 Lua 绑定。冲突检测基于现有 `ghostty_config_key_is_binding`。
- 序列与单键冲突沿用 Rex 规则：同一按键不能既立即执行又作为前缀，后声明者生效并告警。
- 第三方插件**不能直接绑定按键**，只能提供带建议快捷键的动作，由用户在 `init.lua` 或设置中采纳；这样第三方无法劫持常用按键或制造输入拒绝服务。

### 10.3 上下文

`omg.bind(key, action, args, { when = "terminal|editor|layer|any" })`，默认 `terminal_or_layer`：焦点在文本输入（Monaco、QuickInput Composer、Settings 输入框）时用户绑定不触发，除非显式 `when = "any"`。这保证编辑器与输入框的原生按键（`⌘A/C/V/Z`、方向键、IME）不被意外劫持。

### 10.4 Lua 函数绑定

`omg.bind(key, fn)` 在注册时由运行时分配回调 id，按键表中记录为“消费型绑定”。按下时宿主立即消费按键并发送 `keybinding.invoke`，**不等待 Lua 返回**：在事件 monitor 中同步等待 IPC 会卡住主线程。因此 Rex 中 `return true` 的语义不被支持；需要同时把按键交给终端时使用 `{ passthrough = true }`。模式内只能绑定动作名（与 Rex 一致）。

### 10.5 按键记法

与 Rex 相同：`cmd+shift+p`、`ctrl+b>c`、`mode/key`；修饰键 `cmd|ctrl|alt|shift`（`super`、`opt` 为别名）；默认按逻辑键（受键盘布局影响），`code:KeyA` 形式指定物理键。解析与规范化在 `omg-lua` 与宿主共享同一份 schema 测试向量。

## 11. Layer 设计

### 11.1 挂载点

- 在 `TerminalShellNativeView`（fork 自有）中新增 `layerHost`，作为 `centerHost` 之上的兄弟视图，在 `applyFrames()` 中与 center 同帧（[NativeTerminalShell.swift](../macos/Sources/Features/Inspector/NativeTerminalShell.swift#L808)）。
- 归一化坐标的参考矩形是 `centerHost.bounds`（左右栏之间的中间工作区）。注：Tab 级 [AgentQuickInput.swift](../macos/Sources/Features/QuickInput/AgentQuickInput.swift#L1268-L1276) 的 `AgentQuickInputDockContainer` 高度为 0，真正的 docked composer 按分屏叶子挂载在 [TerminalSplitTreeView.swift](../macos/Sources/Features/Splits/TerminalSplitTreeView.swift#L76)（`AgentQuickInputPaneDock`）内，多 split 时不存在统一的“Tab 级扣除 docked QuickInput 后的矩形”，因此 Layer 统一以 `centerHost.bounds` 为参照，不依赖从 Tab 级扣减 per-pane QuickInput。
- 不覆盖左右栏，这一点由挂载位置保证，而不是由坐标裁剪保证。
- 空 Layer 栈时 `layerHost` 不存在于视图树中；`hitTest` 在浮层以外区域直接穿透，复用 QuickInput 浮动卡片的穿透与遮挡协议（不纳入 `centerBackdropRects`，后者仅服务于 `centerHost` 后方背景补集）。

### 11.2 数据模型

```text
TabLayerStack (每 Tab 一个, fork)
  layers: [Layer]            // Z 序，末尾在最上
  focusStack: [FocusRecord]  // 打开时压栈，关闭时出栈
Layer
  id, key?, owner, bounds (x, y, w, h 归一化)
  layout: BlockTree          // fork 自有布局树
  options: modal, escape, outside_click, on_close, persist
```

- `BlockTree` 是 fork 自有的布局树，叶子可以是终端 Surface，也可以是原生 Block 视图，**不使用** `SplitTree<Ghostty.SurfaceView>`，因此纯原生组件浮层不需要任何 PTY。
- `key` 提供每 Tab 幂等：`omg.layer.toggle{key=…}` 在存在时关闭或聚焦，不存在时创建；控制面同时支持 `idempotency_key`（与 Rex 一致）。
- 上限：每 Tab 最多 8 个 Layer、每个 Layer 最多 8 个 Block。

### 11.3 焦点

- 打开带 `focus = true` 的 Layer 时，把当前 first responder 对应的 Block id 压入 `focusStack`。
- 关闭时出栈，并校验目标仍存在；不存在则回到 Base 中最近一次聚焦的 Block。
- `⌥⌘` 方向键在 Layer 内只在该 Layer 的 `BlockTree` 中导航（焦点陷阱）；`layer.focus_next` 在 Layer 与 Base 之间循环。
- 宿主在 `BaseTerminalController.ghosttyDidFocusSplit` 前增加一个小型 adapter：如果 focused Surface 属于 Layer，就把方向导航交给 `TabLayerStack`。这是上游文件中唯一需要的焦点相关改动。

### 11.4 关闭规则

- **Esc**：只在焦点 Block 不是终端，或 Layer 显式声明 `escape = "close"` 时关闭。终端程序（vim、fzf、lazygit）必须收到 Esc。
- **外部点击**：`outside_click = "close"` 只作为纯原生组件 Layer 的默认值；终端 Layer 默认忽略外部点击。
- **进程退出**：终端 Block 默认在命令退出后关闭（`exit.on_completion`，与 Rex 一致）；全部 Block 关闭时 Layer 关闭。
- `on_close = "terminate"`（默认）结束内容；`"detach"` 只用于 `omgd` 会话，关闭视图但保留会话，下次 `toggle` 时重新 attach。

### 11.5 与宿主其他功能的衔接

浮层中的终端 Surface 不在 `surfaceTree` 中，但必须被宿主其余功能看到：

- 新增 fork 协议 `TabSurfaceEnumerating`，由 `TerminalController` 通过 extension 实现，返回“Base 树 + 全部 Layer”中的 Surface。控制面 `pane.list`、Agent 状态、标题解析、关闭确认、Secure Input 检查改为通过它枚举。
- Surface 关闭通知与分屏操作通知在上游 [BaseTerminalController.swift](../macos/Sources/Features/Terminal/BaseTerminalController.swift#L903-L1029) 中按 `surfaceTree` 查找；增加 adapter 调用点：在 `surfaceTree` 找不到时交给 `TabLayerStack`。
- AppKit `layerHost` 需桥接 SwiftUI `@FocusedValue`（`ghosttySurfaceView`、`ghosttySurfacePwd`、`ghosttySurfaceCellSize`，见 [SurfaceView.swift](../macos/Sources/Ghostty/Surface%20View/SurfaceView.swift#L99-L101)），确保菜单与工具栏命令在焦点位于 Layer 内时正常工作。
- Vertical Tabs 的标题与 logo 仍只取 focused Surface；焦点在 Layer 内时，Layer 中的 Surface 就是 focused Surface。

### 11.6 持久化与 `omgd`

- 默认不持久化：Layer 是临时工作面。
- `persist = true` 的 Layer 写入 `TerminalWorkspaceSessionState` 的旁路表（按 Tab id 记录 Layer 描述、bounds、布局与 Block 描述），**不改变** `SplitTree` 的编码版本。
- [TerminalWorkspaceSessionState.swift](../macos/Sources/Features/Terminal/Workspaces/TerminalWorkspaceSessionState.swift#L187-L220) 在 `prepareRuntimeQuit(_:)` 与 `remapPaneIDsForRestoreTabs()` 中会重映射 `paneID`；持久化 Layer 旁路表（以及阶段 5 的 `PaneContentDeck` 旁路表）必须在上述两处同步重映射 `paneID`，并允许 `focusedSurface` 落在 Layer 内。
- 持久化 Layer 中的终端 Block 必须由 `omgd` 托管：恢复时按会话 id 重新 attach，PTY 与历史连续；本地普通 Exec 终端不可恢复进程，所以不允许 `persist` 与非 `omgd` 终端同时出现（参数校验时拒绝）。

## 12. Block 设计

### 12.1 统一描述

```json
{
  "id": "block:…",
  "flavor": "omg.terminal",
  "container": { "kind": "base", "tab_id": "…" },
  "label": "tests",
  "content": { "pane_id": "…", "session_id": "…" }
}
```

| flavor         | 内容                                 | 选项                                                        |
| -------------- | ------------------------------------ | ----------------------------------------------------------- |
| `omg.terminal` | Ghostty Surface；本地 Exec 或 `omgd` | `command`、`cwd`、`env`、`session`、`initial_input`、`exit` |
| `omg.editor`   | 原生 Editor 文档                     | `path`、`line`                                              |
| `omg.viewer`   | 原生 Viewer / Markdown 预览          | `path`                                                      |
| `omg.widget`   | 声明式原生组件                       | `content`（第 9.2 节节点集）、`on_action`                   |

- 终端 Block 的 `id` 与 `pane_id`（`SurfaceView.id`）相同，保持 `OMG_PANE_ID` 锚点不变。
- `omg.widget` 的节点集与 Inspector 声明式内容是同一套，宿主用一套 SwiftUI/AppKit 渲染器，不引入 WebView，不接受 Rex `--block-dir` 二进制协议。

### 12.2 非终端 Block 进入 Base 平铺

可选方案：

| 方案                                  | 上游冲突                 | 代价                           |
| ------------------------------------- | ------------------------ | ------------------------------ |
| A：覆盖式叶子（推广现有 Editor 模式） | 无新增                   | 每个非终端叶子下方保留一个终端 |
| B：`SplitTree<PaneLeaf>` 泛化         | 约 20 个文件，多数是上游 | 需要单独批准的迁移             |
| C：无 PTY 的 headless SurfaceView     | 上游 Surface 代码        | 违背上游边界                   |

**建议采用 A，并把它定义为正式语义而不是权宜之计。** Base 中的每个格子始终是一个终端，Editor、Viewer、Widget 是覆盖在该终端上的内容层；用户随时可以揭开回到终端。这与现有 Editor 体验一致，恢复格式只需旁路表，不触碰上游 `SplitTree`。

- 把 `EditorWorkspaceHost` / `NativeEditorContentDeck` 推广为通用 `PaneContentDeck`（fork），按 Surface id 管理覆盖内容；Editor 迁移到该机制之上，成为第一个使用者。
- 不需要终端的纯组件优先放在 Layer 或 Dock 扩展槽中，那里没有隐藏 PTY 的代价。
- 方案 B 仍是长期选项，列为开放问题，前提是按 AGENTS.md 做单独的迁移评审。

### 12.3 Block 操作

`block.move`（在 Base 中移动或在 Layer 之间移动）、`block.float`（从 Base 移入新 Layer）、`block.dock`（从 Layer 放回 Base 的指定位置）、`block.call`（按 flavor 定义的方法，终端为 `read`、`send`、`title`、`pwd`、`process`）。终端 Block 在容器之间移动时 Surface 实例与 PTY 不重建。阶段 5 实施 `block.float`/`dock` 前需先做一次专项 Spike，验证 `Ghostty.SurfaceView` 在 SwiftUI `TerminalSplitLeaf` 与 AppKit `TabLayerStack` 之间跨容器 reparent 时 Metal 渲染层与 `SurfacePresentationLease` 不出现闪烁或提前释放。

## 13. 安全与信任

### 13.1 信任分级

| 主体          | 来源                           | 权限                     |
| ------------- | ------------------------------ | ------------------------ |
| `user`        | 本机 CLI、`omg do`、`init.lua` | 全部方法，等同用户       |
| `plugin:<id>` | 第三方 Lua 插件实例            | manifest 能力 ∩ 用户授权 |
| 内置          | 应用内 Swift 代码              | 不经控制面               |

**同 UID 的现实**：任何同 UID 进程都能连接 socket 并以 `user` 身份调用。因此第三方隔离的前提是：第三方代码只能是运行在 `omg-lua` 沙箱中的 Lua，没有任何原始 socket、`io` 或进程 API，无法自己连接 socket；`omg-lua` 本身由 OMG 签名发布。宿主对插件连接再做一次能力校验（纵深防御）。这也是架构文档“第三方可执行代码必须等到系统沙箱完成后开放”原则的延续。

### 13.2 能力

| 能力             | 覆盖                                     | 风险               |
| ---------------- | ---------------------------------------- | ------------------ |
| `events`         | 订阅非敏感事件                           | 低                 |
| `actions`        | 注册动作（命令面板）                     | 低                 |
| `ui.prompt`      | `ui.pick`、`ui.input`、`ui.notify`       | 低                 |
| `slots`          | Inspector pane、Tab 装饰、Tab 菜单、状态 | 低                 |
| `layer`          | 打开浮层（不含终端 Block）               | 中                 |
| `topology.write` | 新建/关闭/移动 Tab 与 pane、终端 Block   | 中                 |
| `pane.read`      | 读屏幕文本                               | 高，默认拒绝       |
| `pane.write`     | 向 PTY 发送文本                          | 高，每次需用户确认 |
| `process.exec`   | `omg.exec`                               | 等同完全信任       |

- `process.exec` 等同完全信任：插件可以执行 `omg` CLI 绕过所有能力。安装时必须以“等同完全信任”的措辞单独确认，不能随其他能力一并勾选。
- 现有 `PluginCapability` 名称映射：`terminalEvents`→`events`、`tabIcon`/`tabMetadata`/`inspectorPane`/`sidebarModel`→`slots`、`commands`→`actions`、`quickInput`→`ui.prompt`、`terminalControl`→`pane.write`、`rawTerminalOutput` 保持不提供；`settingsContribution` 推迟。
- 插件写操作（拓扑变更、`pane.write`、Layer）写入 `<AppSupport>/<channel>/extensions/audit.log`（0600，按大小轮转），记录时间、插件、方法、目标与长度，不记录正文。

### 13.3 第三方插件 manifest v2

```json
{
  "id": "com.example.ports",
  "version": "1.2.0",
  "entry": "init.lua",
  "protocol": 2,
  "capabilities": ["events", "actions", "slots"],
  "minimum_host_version": "0.30.0",
  "suggested_bindings": [
    { "key": "cmd+shift+k", "action": "com.example.ports.show" }
  ]
}
```

- 每个已启用插件运行一个独立的 `omg-lua` 实例（故障隔离），延续架构文档第 4.1 节“每插件一个受监管子进程”。
- 安装、升级与签名校验流程不在本文首批范围（第 15 节阶段 6 单独设计）；在那之前只能加载用户手动放入插件目录并在设置中启用的插件。

### 13.4 远端与 iOS 边界

- `omg-lua` 只在 Mac 本地运行；`omg.exec` 在 Mac 上执行（与 Rex for Mac 一致）。
- SSH Pane 中的远端 `omg` 仍不能控制本地 GUI（与现状一致）。
- 远端执行（类似 `rex.exec.session`）若要支持，应复用 `SSHSessionTransport` 的 exact connection 与既有超时/输出上限，作为独立能力，不在首批范围。
- iOS 不运行 Lua；iOS 镜像的拓扑中可以看到 Lua 创建的 Tab 与 `omgd` 会话，但看不到 Layer 与扩展槽内容。

## 14. Rex 兼容层

`Resources/lua/omg/compat/rex.lua`，用户通过 `require("omg.compat.rex")` 获得全局 `rex`。只覆盖纯 Lua 配置与插件。

| Rex API                                                                    | 兼容 | 说明                                                                                |
| -------------------------------------------------------------------------- | ---- | ----------------------------------------------------------------------------------- |
| `rex.bind` / `rex.unbind`                                                  | 是   | 动作名经映射表翻译；`fn` 的 `return true` 不生效                                    |
| `rex.mode` / `rex.bindings` / `rex.modes`                                  | 是   |                                                                                     |
| `rex.action` / `rex.invoke`                                                | 是   |                                                                                     |
| `rex.ui.pick` / `rex.ui.input`                                             | 是   | 图标名映射；未知图标回退默认                                                        |
| `rex.on` / `rex.wait`                                                      | 是   | 在 `init.lua` 中也可用（超集）                                                      |
| `rex.layout.*`                                                             | 是   | `com.superlogical.terminal.shell` → `omg.terminal`                                  |
| `rex.session.new_window`                                                   | 是   | → `omg.tab.new`                                                                     |
| `rex.session.new_split`                                                    | 是   | → `omg.pane.split`                                                                  |
| `rex.session.new_layer`                                                    | 是   | `bounds` 数组 → Layer                                                               |
| `rex.session.close_layer` / `resize_layer` / `raise_layer` / `lower_layer` | 是   |                                                                                     |
| `rex.session.focus_*` / `zoom_block` / `swap_blocks` / `move_block`        | 是   |                                                                                     |
| `rex.session.float_block` / `detach_block`                                 | 部分 | detach 映射为 `omgd` 会话脱离                                                       |
| `rex.session.set_*label`                                                   | 部分 | 工作区与 Tab 改名；Block label 为 OMG 新增元数据                                    |
| `rex.session.own_block` / `list_clients`                                   | 否   | 无多客户端所有权模型                                                                |
| `rex.block` / `rex.block.call`（terminal）                                 | 部分 | `format`、`write`、`input`、`title`、`pwd`、`process`、`size`；其余返回 unsupported |
| `rex.client.queue` / `rex.client.perform`                                  | 部分 | 映射到内置动作                                                                      |
| `rex.exec` / `rex.exec.start`                                              | 是   |                                                                                     |
| `rex.exec.session`                                                         | 否   | 远端执行不在首批                                                                    |
| `rex.after` / `rex.every` / `rex.sleep` / `rex.stop`                       | 是   |                                                                                     |
| `rex.json.*` / `rex.log`                                                   | 是   |                                                                                     |
| `rex.set`                                                                  | 部分 | 只支持映射到 OMG 设置的键；`resume.*` 规则未核实是否可映射                          |
| `rex.match.*`                                                              | 否   | 依赖 Rex Resume Rules，未核实对应关系                                               |
| `rex.host` / `rex.server` / `rex.servers`                                  | 否   | 无多服务器模型                                                                      |
| `rex.call`                                                                 | 否   | 私有 RPC，明确不支持                                                                |
| `--block-dir` Block 插件                                                   | 否   | 二进制协议，明确不支持；协议文档未核实                                              |
| `$REX_*` CLI 工具                                                          | 否   | 明确不支持                                                                          |

动作名映射表（如 `client.tab.new`→`tab.new`、`pane.split`→`pane.split`）随兼容层发布并有测试；未映射的动作名在加载时告警。

## 15. 分阶段交付

每个阶段都交付最终形态的一部分，不引入后续需要推翻的临时结构。

| 阶段 | 内容                                 | 主要依赖 |
| ---- | ------------------------------------ | -------- |
| 0    | 控制面 v2 基础                       | 无       |
| 1    | `omg-lua` 与 `init.lua`              | 0        |
| 2    | 按键分发器、绑定与模式               | 1        |
| 3    | 扩展槽                               | 1        |
| 4    | Layer                                | 2        |
| 5    | Base 中的 Block 与 `PaneContentDeck` | 4        |
| 6    | 第三方插件                           | 3、4     |
| 7    | Rex 兼容层                           | 4        |

**阶段 0：控制面 v2 基础。** schema 与 `control-protocol` crate（同步接入 `dist/macos/build-session-runtime.py` 与 `dist/macos/omg_release.py`）；`client.hello/ready/bye`、`LOCAL_PEERPID` 校验、能力与主体；双向帧解码与 `$/cancel`；有界发送队列与事件合并；`events.*` 与完整主题目录（含 title、cwd、focus、`command_finished.duration_ms`、Agent 五态、Tab、工作区）；`api.list|describe`；退役插件 wire、搬迁数据类型、更新 `check_omg_docs.py` 与 PLUGIN_DEVELOPMENT.md，修正第 3.1 节的文档偏差。
退出条件：v1 CLI 全部命令行为不变；慢消费者不导致断开（只产生 overflow）；分帧、超限、畸形消息、取消、握手失败均有 Swift 与 Rust 测试；同一组 schema 测试向量在两侧通过；`check_omg_docs.py` 通过。

**阶段 1：`omg-lua` 与 `init.lua`。** crate 与构建、签名、发布门禁接入；监管器（启动、token、退避、原子重载）；`omg.action`、`omg.on`、`omg.ui.*`、`omg.exec`、计时器、`omg.json`、`omg.log`、`omg.state`；命令面板 `ExtensionCommandStore`；`omg config *`、`omg do`。
退出条件：无 `init.lua` 时无子进程；语法错误重载保留旧代；死循环任务 200 ms 内被终止且 UI 无卡顿；`omg-lua` 被 kill 后按退避恢复，其动作与 UI 被撤销；Dev 通道不读取 Release 配置。

**阶段 2：按键分发器。** `OMGKeyDispatcher` 取代上游中的一行调用；迁入 `TerminalController` 的 monitor；`omg.bind`（含序列、模式、`when`）；冲突计算、`omg keymap`、Settings 冲突提示。
退出条件：IME 组合输入、Monaco、Markdown 预览、QuickInput Composer 中原生按键不受影响；Ghostty 核心序列与 key table 进行中不被拦截；现有工作区、QuickInput、Inspector 快捷键行为不变；冲突报告覆盖四个来源。

**阶段 3：扩展槽。** Inspector 声明式内容与通用插件动作；Tab 装饰与菜单；`omg.status`。
退出条件：断开、Tab 关闭、TTL 到期均撤销内容；插件装饰不能覆盖 Agent 状态展示；Inspector 未打开时插件 pane 不触发计算。

**阶段 4：Layer。** `layerHost`、`TabLayerStack`、`BlockTree`；终端与 widget Block；焦点栈与关闭规则；`TabSurfaceEnumerating` 与关闭/焦点 adapter；`omgd` 支撑的持久 Layer。
退出条件：Layer 不覆盖左右栏与 docked QuickInput；Esc 正确进入终端程序；Layer 内终端出现在 `pane.list` 与 Agent 状态中；持久 Layer 重启后 attach 原会话；无 Layer 时视图树与帧耗时不变。

**阶段 5：Base 中的 Block。** `PaneContentDeck` 与 Editor 迁移；`block.*` 与 `block.float|dock`；旁路表持久化覆盖内容。
退出条件：Editor 现有测试全部通过；终端 Block 在 Base 与 Layer 间移动不重建 Surface。

**阶段 6：第三方插件。** manifest v2、每插件实例、沙箱、能力授权 UI、审计日志、安装与升级流程（单独设计文档）。
退出条件：插件无法访问未授权方法与文件；`process.exec` 单独确认；崩溃插件被停用且不影响其他插件。

**阶段 7：Rex 兼容层。** `omg.compat.rex` 与动作映射表；用 Rex 文档中的示例配置作为测试夹具。
退出条件：兼容矩阵中标为“是”的行全部有测试。

> **Swarm 并行执行纪律**：每次只启动单个阶段，禁止跨阶段并行；涉及新增 Swift 文件对 `project.pbxproj` 的修改收口到单一整合任务，避免工程文件冲突；严格遵守 AGENTS.md 的串行构建与单 Tart VM（`omg-vm xctest`）约束，仅纯 Rust `cargo test` 允许并行。

## 16. 对既有文档的修订（随对应阶段同提交落地）

| 文档                                                                     | 修订                                                                                        |
| ------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------- |
| [oh-my-ghostty-architecture.md](oh-my-ghostty-architecture.md) 第 4.2 节 | 4 字节长度前缀改为 NDJSON 控制面 v2；每插件 socket 改为共享控制 socket 加 token 与 PID 校验 |
| 同上 第 4.1 节                                                           | “每插件一个受监管子进程”具体化为每插件一个 `omg-lua` 实例；第三方可执行文件仍不开放         |
| 同上 第 5.1 节                                                           | 事件清单扩展为第 5.5 节主题目录                                                             |
| 同上 第 6.4 节                                                           | 控制面描述补充 v2 握手与事件                                                                |
| 同上 第 7 节                                                             | 能力清单替换为第 13.2 节                                                                    |
| [PLUGIN_DEVELOPMENT.md](PLUGIN_DEVELOPMENT.md)                           | 版本、wire、能力三节重写；修正 control socket 一节的偏差；新增 Lua API 参考                 |
| [plugin-capability-audit.md](plugin-capability-audit.md)                 | 更新能力矩阵；删除已失效的 GitHub 归档安装描述                                              |
| [TESTING.md](TESTING.md)                                                 | 新增 `lua-runtime` 与 `control-protocol` 测试命令                                           |

## 17. 测试策略

遵循 [TESTING.md](TESTING.md) 与 AGENTS.md：构建与测试严格串行，GUI 交互进 Tart VM。

| 层         | 内容                                                    | 命令或位置                                                          |
| ---------- | ------------------------------------------------------- | ------------------------------------------------------------------- |
| Rust 单元  | 分帧模糊测试、JSON-RPC peer、取消、沙箱、预算、按键记法 | `cargo test`（`lua-runtime`、`control-protocol`）                   |
| 协议契约   | schema 测试向量在 Swift 与 Rust 两侧解码一致            | 共享 fixtures 目录                                                  |
| Swift 单元 | v2 握手、能力、背压、事件合并、租约、按键分发阶段       | 新增 `extensibility` 模块                                           |
| 端到端     | 真实 `omg-lua` 连接测试宿主：重载、崩溃、ui 挂起、取消  | `macos/build.nu --action test --test-modules extensibility,control` |
| GUI        | Layer 焦点与 Esc、IME 与序列、Inspector 槽位、Tab 装饰  | `omg-vm xctest` 与 `omg-vm desktop`                                 |
| 文档       | `check_omg_docs.py`、选择器契约                         | `python3 dist/check_omg_docs.py`                                    |

选择器调整：

- `dist/omg_test_plan.py` 新增 `extensibility` 模块，映射 `macos/Sources/Features/Extensibility/**`、`control-protocol/schema/**`（及共享契约 fixtures）与相关测试，确保修改 schema 时必跑 Swift 契约测试。
- 仅 `lua-runtime/**`、`control-protocol/src/**` 加入 `NO_SWIFT_GLOBS`（并新增对应 Rust 选择），避免纯 Rust 实现改动触发全部 Swift 套件。
- `omg_release.py` 的运行时门禁增加两个 crate 的 `fmt`、`clippy`、`test`；`dist/test_omg_release.py` 同步前缀。

## 18. 已锁定决策记录（预开发 Review 确认）

以下 12 项决策按建议值锁定，作为各阶段实施与 Swarm 开发基线：

| #   | 问题                                            | 锁定结论                                       |
| --- | ----------------------------------------------- | ---------------------------------------------- |
| 1   | Lua 引擎                                        | PUC Lua 5.1.5（加协程安全 `pcall` 与粘性取消） |
| 2   | Lua 绑定是否优先于 Ghostty keybind 与菜单快捷键 | 是，并强制冲突报告                             |
| 3   | `init.lua` 是否自动重载                         | 否，显式重载                                   |
| 4   | 命令面板与 `ui.*` 是否迁入 Layer 栈             | 暂不迁移                                       |
| 5   | 非终端 Block 进入 Base 的方式                   | 覆盖式叶子                                     |
| 6   | 是否在 `init.lua` 中支持 `omg.on`               | 是                                             |
| 7   | 第三方插件能否获得 `process.exec`               | 能，但单独确认                                 |
| 8   | socket 路径是否保持 `control/v1.sock`           | 保持                                           |
| 9   | Layer 默认是否持久化                            | 默认临时                                       |
| 10  | 是否引入共享 Rust crate 与 schema 单一事实源    | 是                                             |
| 11  | Lua 能否写 OMG 设置（`omg.set`）                | 首批只读                                       |
| 12  | Luau 是否作为第三方插件引擎                     | 暂不，阶段 6 前复评                            |

说明：

1. **引擎**：5.1 与 Rex、Neovim、LuaLS 一致，沙箱钩子齐全；代价是上游冻结。若更看重第三方沙箱与类型检查，可选 Luau，但 Rex 兼容层与用户已有 Lua 需要修改。
2. **绑定优先级**：与 Rex“配置文件高于默认”一致；代价是 `init.lua` 可能无意遮蔽 `⌘T` 等菜单项，所以冲突报告必须在 `check --live` 与设置页可见。
3. **自动重载**：显式重载行为确定，与 Rex 一致；编辑器保存半成品时不会反复报错。可在设置中加可选项。
4. **命令面板**：现有面板覆盖整个窗口，而 Layer 只覆盖 center；迁移会改变现有 UX，等 Layer 稳定后再评估“系统 Layer”。
5. **Base 中的非终端 Block**：覆盖式叶子不碰上游 `SplitTree`；真正的非终端叶子需要按 AGENTS.md 另行批准迁移。
6. **`omg.on`**：OMG 运行时常驻，没有 Rex 那种“配置在 server 内一次性求值”的限制；兼容层因此是超集。
7. **`process.exec`**：不提供会让很多实用插件无法实现，提供则等同完全信任，所以必须单独、明确地确认。
8. **socket 路径**：改名会让已运行 shell 中的旧 CLI 与 `$EDITOR` 失效，而版本已在连接内协商。
9. **Layer 持久化**：临时 Layer 简单可预测；需要保留的草稿终端使用 `persist = true` 加 `omgd`。
10. **schema 单一事实源**：防止 Swift、Rust 与文档三方漂移，也是 `omg api describe` 的数据来源。
11. **`omg.set`**：写设置牵涉 `settings.json` 的所有权与 Settings UI 的同步，首批只提供 `omg.settings.get`；之后可增加不落盘的 Lua 覆盖层。
12. **Luau**：可以让第三方实例使用不同引擎，但会形成两套 API 运行时，阶段 6 设计时再决定。

## 19. 对约定前提的更正

1. `rex.on` 在 Rex 配置文件中不可用，只在 `rex do` 脚本中可用（前提中写作 `init.lua` 的能力）；OMG 将其作为超集提供。
2. Rex `new_layer` 的 `bounds` 线上格式为数组 `[x, y, w, h]`。
3. Rex 的 `rex.bind(key, fn)` 依赖 `return true`，OMG 跨进程无法同步得到返回值，改为注册时声明消费。
4. `PluginProtocol.swift` / `PluginHost.swift` 不能直接删除：生产代码依赖其中的数据类型，`check_omg_docs.py` 无条件读取前者。处置为“退役 wire、吸收概念、搬迁类型”。
5. Inspector 的问题不只是缺少通用动作种类：`.fields`/`.list` 内容在渲染时完全不接动作回调，`presentationDidChange` 硬编码了内置 pane id。
6. Editor/Viewer 不是 `SplitTree` 叶子，而是覆盖在终端叶子上的内容；“分屏打开”会先创建一个 shell 分屏。
7. 按键路由存在两个 local monitor（AppDelegate 与每个 TerminalController），顺序不受保证；单一分发器需要吸收后者。`AppDelegate.localEventKeyDown` 中的上游 Ghostty 回退只在没有 main window 时运行。
8. 命令面板覆盖整个窗口而不是 center；条目无注册表。
9. 控制面没有背压，慢消费者在 `EAGAIN` 时直接断开；PLUGIN_DEVELOPMENT.md 中列出的 `title_changed`、`cwd_changed`、`focused` 从未发出，`-32004` 从未返回，socket 解析顺序与代码相反。
10. Ghostty 配置不按通道隔离；`init.lua` 应放在已按通道隔离的 OMG 设置目录中。
11. Rust 工具链未固定；`session-runtime/**` 在测试选择器中未映射，会触发全部 Swift 套件。新 crate 需要显式映射。
12. Tab 图标与元数据 provider 接口已存在但从未注册任何 provider，可直接作为 Vertical Tabs 扩展槽的接入点。
