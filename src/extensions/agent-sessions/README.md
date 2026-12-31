# 智能体 · Agents

在本地窗格或新标签页里打开原生 ACP 智能体对话。Shell 和滚动记录留在原来的 PTY，可以随时切回；也可以直接从侧栏或工具栏的 **+** 菜单新建智能体标签页。想一边查看终端一边对话，可以先分屏，再在其中一侧打开智能体。

## 第一次使用

1. 在本地终端里进入项目目录，确认你信任这个项目和要使用的智能体。
2. 在 **Settings → Extensions → Agents**（或 **Settings → Plugins → Built-in → Agents**）配置默认智能体、对话样式、自定义智能体和 MCP 服务器。内置扩展默认开启，并自动检测本机 PATH 中已安装的适配器。**Copy install** 只复制安装命令。
3. 通过以下任一入口启动：
   - 点侧栏顶部的 **+**（或工具栏 **+** 旁的 **⌄**）菜单，选择 **New Agent (<默认智能体>)** 或 **New Agent with…**，在新标签页直接打开对应智能体。
   - 点工具栏或侧栏下方的星光按钮，或从命令面板选择 **Toggle Agent**（`⌘⇧A` / `Ctrl+Alt+A`），在当前本地窗格内切换。
4. 新建后适配器会自动连接，草稿始终留在输入框，连接完成后再发送。模型、思考强度和工作模式集中在输入框下方，输入 / 可查看带说明的命令。
5. 用历史按钮或命令 **Agent History** 列出此目录下的会话。支持 `session/list` 与 `session/load` 的适配器可以回放和续聊。可以用标题、会话 ID 或日期搜索已加载的记录，多个词用空格隔开。历史、授权和持久化由适配器管理。

## 内置 ACP 智能体

| 智能体 | OMG 启动命令 | 安装命令 |
| --- | --- | --- |
| Claude Code | `claude-agent-acp` | `npm install -g @agentclientprotocol/claude-agent-acp` |
| Codex | `codex-acp` | `npm install -g @agentclientprotocol/codex-acp` |
| Antigravity | `agy acp` | 安装 Antigravity CLI（`agy`） |
| OpenCode | `opencode acp` | `npm install -g opencode-ai` |
| GitHub Copilot | `copilot --acp` | `npm install -g @github/copilot` |
| Mistral Vibe | `vibe-acp` | `uv tool install mistral-vibe` |

除内置智能体外，可在 **Settings → Agents → Custom Agents** 添加多个自定义 ACP stdio 智能体（分别配置名称、ID、命令和参数），旧版单项 `agentCustomCommand` 会自动迁移保留。命令按参数启动，不展开 `~`、环境变量、管道和 Shell 别名；配置以明文保存，请勿写入令牌或密钥。

在 **Settings → Agents → MCP Servers** 中可添加多个 Stdio / HTTP / SSE MCP 服务器，并按开关和目标智能体筛选，启用项会在 `session/new` 与 `session/load` 时传给对应智能体。

## 对话样式与设置

- **Chat style**：支持 **Reader**、**Spine**、**Console** 三种 Tern 风格视图。
- **Fold work / Fold finished work**：将工具调用与思考过程收纳到 `Worked` 分组，或自动折叠已完成的步骤。
- **Fold thinking / Thought lines**：以紧凑可展开行显示思考内容，可设置 1–5 行预览。
- **上下文用量** 在权限按钮旁显示用量环和已用百分比，窄窗只保留用量环。悬停可查看已用和总 token 数。适配器未提供用量时不显示。
- **Diff layout**：支持 **Inline** 与 **Split** 文件差异视图。

## 操作

| 操作 | macOS | Linux |
| --- | --- | --- |
| 切换终端和智能体，保留正在运行的对话 | ⌘⇧A | Ctrl+Alt+A |
| 将选中的终端文本引用到草稿 | ⌘⌥L | Ctrl+Alt+Shift+L |
| 发送 | Enter 或 ⌘Enter | Enter 或 Ctrl+Enter |
| 换行 | Shift+Enter | Shift+Enter |
| 收起菜单、历史或临时浮层，生成中停止本轮，保留智能体和草稿 | Esc | Esc |
| 关闭最上层内容，独立智能体标签按普通窗格关闭 | ⌘W | Ctrl+Shift+W |

空闲时点击发送按钮旁的权限，可以直接切换当前会话的 **Sandbox**、**Ask**、**Auto** 或 **YOLO**。用 ↑ 和 ↓ 移动，Enter 确认，Esc 或点击菜单外取消。生成中和等待审批时不能切换。切换保留草稿，也不会修改其他窗格或设置里的默认权限。切回同一窗格会保留选择。载入历史时使用创建此智能体时的默认权限，不会带入临时的 YOLO 授权。回到先前设为 Sandbox 的历史对话时保留只读限制，直到你主动切换。

左侧模型旁的工作模式由适配器提供，可以和右侧的权限不同。要切回终端请点击终端图标或使用切换快捷键。

模型菜单在输入框上方打开，保留当前阅读位置。用 ↑ 和 ↓ 移动选项，回车选择，Esc 关闭。思考强度按适配器的档位排列，点按或拖动滑条预览，松手后提交。搜索框为空时也可用 ← 和 → 调档。档位过多、名称过长或空间不足时改用下拉菜单。折叠的工具组显示增删行数，超出内联预览限制时省略统计。

右键选中的本地终端文本可选择 **Add Selection to Agent Draft**。输入 `/` 可查看适配器公布的斜杠命令。

终端图标只隐藏前台聊天视图，后台会话继续运行。状态（Working / Blocked / Error / Done / Idle）由宿主统一同步到左侧栏、Inbox、Agent Status 面板、通知/提示音及 Dock 图标。在当前窗格中，**+** 结束当前对话并新建，**×** 结束智能体并回到终端。独立新建的智能体标签页沿用终端的分屏、缩放和关闭确认。隐藏会话不会改写终端的标题或图标。

从 Inbox、活动列表或右侧 Agents 点击智能体状态，可直接回到需要操作的对话。同一窗格中，终端 CLI 和 ACP 的活动分别列出，收件箱按标签汇总。切回底层终端会保留隐藏会话的未读状态。正常结束显示 Done，主动停止回到 Idle，拒绝请求或达到令牌、请求次数限制会提示本轮中断。智能体的 Inbox 活动记录只保存在当前进程，避免将用作标题的首条提示写入活动快照。历史仍由适配器管理。

## 权限和边界

- 只支持经会话服务器确认、状态为 Ready、有绝对工作目录的本地窗格。受管 SSH、未识别的主机和断线状态都不会启动本地进程。
- 适配器以用户权限在项目目录运行，继承本机环境。OMG 的权限策略仅适用于适配器通过 ACP 发来的请求，不提供系统级进程隔离。
- 默认使用 **Sandbox**。仅在读取和搜索提供单次允许选项时向你询问，其他请求直接拒绝。适配器提供明确只读模式时，OMG 会启用并核对该模式。退出 Sandbox 只恢复 OMG 调整过的选项，保留原本就启用的只读模式。如果切换失败，OMG 会恢复上一次确认的配置。恢复也无法确认时，OMG 会断开连接，你仍可复制未发送的草稿。
- **Ask** 逐项确认。**Auto** 仅自动允许无编辑内容的读取和搜索。**YOLO** 也会自动允许写文件和执行命令。只有请求恰好提供一个单次允许选项时才会自动放行。持续授权需要二次确认，停止本轮会取消待处理的审批。
- ACP 客户端不声明文件读写或终端托管能力。Diff 只使用协议提供的前后文本。Markdown 禁止 HTML、外部图片和自动打开链接。
- 单次提示上限为 128,000 个 UTF-16 代码单元。每条 stdio 帧至多 2 MiB，同时最多 8 个适配器进程。

## 实现与验证

[内置扩展表](../builtins.tsx) 注册快捷键、设置和生命周期。[窗格宿主](../paneHost.ts) 绑定实际创建的窗格和目录，管理视图的挂载与释放。[窗格状态](../../nex/paneState.ts) 统一处理前台来源和两条活动流。[设置页](Preferences.tsx) 管理默认智能体、对话样式、自定义智能体和 MCP 服务器。[Rust 传输层](../../../ext/nex-native/src/acp.rs) 核对窗格和目录、探测 PATH、管理子进程及有界双向管道。[协议客户端](protocol.ts) 处理 [ACP v1](https://agentclientprotocol.com/protocol/overview) 和权限请求。[会话控制器](session.ts) 管理多轮状态、计时与历史。

```sh
omg-dev test-rust nex-native acp::tests
omg-dev test-headless tests/pane-state.test.ts tests/agent-controls.test.tsx tests/agent-sessions-model.test.ts tests/agent-sessions.test.tsx
omg-dev test-gui scripts/cloud/agent-workspace.test.tsx scripts/cloud/agent-sessions.test.tsx
omg-dev isolated-ssh test-gui scripts/cloud/agent-sessions-ssh.test.tsx
omg-dev isolated-ssh verify
omg-dev gui-smoke
```
