# 智能体会话 · Agent Sessions

在当前窗格里打开一个原生 ACP 对话。Shell 和滚动记录留在原来的 PTY，可以随时切回。想一边查看终端一边对话，可以先分屏，再在其中一侧打开智能体。

## 第一次使用

1. 在本地终端里进入项目目录，确认你信任这个项目和要使用的智能体。
2. 在 **Settings → Plugins → Built-in → Agent Sessions** 查看默认智能体。内置扩展默认开启，默认适配器为 Codex。选择所需的适配器，在终端里安装并完成该智能体要求的登录。**Copy install command** 只复制命令。
3. 点工具栏或侧栏下方的星光按钮，或从命令面板选择 **Toggle Agent Sessions**。左上角可以更换智能体。首次点 **Connect** 只连接适配器，草稿留在输入框。查看输入框下方的模式，按需在菜单中切换模型、权限模式等，再点 **Send**。想直接按默认模式发送，可关闭 **Connect before the first message**。
4. 工具调用可单独展开。连续三次及以上成功的读取、搜索和抓取默认合并为一行。展开含 Diff 的操作可以查看智能体报告的文件快照。设置中的 **Expand tool details by default** 会默认展开工具详情并关闭分组。
5. 用历史按钮或命令 **Show Agent Session History** 列出此目录下的会话。支持 `session/list` 与 `session/load` 的适配器可以回放和续聊。可以用标题、会话 ID 或日期搜索已加载的记录，多个词用空格隔开。只有一个匹配项时按 Enter 可以打开它，按 Esc 先清空搜索，再返回对话。**Load more** 加载下一页并保留过滤条件。搜索词仅在当前面板中使用，不会传给适配器。历史、授权和持久化由适配器管理。换到另一个目录或适配器时，不会展示原目录的会话列表。

| 智能体 | OMG 直接启动的命令 | 安装与登录 |
| --- | --- | --- |
| Codex | `codex-acp` | [Codex ACP](https://github.com/agentclientprotocol/codex-acp) · `npm install -g @agentclientprotocol/codex-acp` |
| Claude Code | `claude-agent-acp` | [Claude Agent ACP](https://github.com/agentclientprotocol/claude-agent-acp) · `npm install -g @agentclientprotocol/claude-agent-acp` |
| OpenCode | `opencode acp` | [OpenCode](https://opencode.ai/docs/acp/) · `npm install -g @opencode/cli` |
| Custom | 用户设置的 ACP stdio 命令 | 例如 `"/Applications/My Agent/bin/agent" --acp`。用双引号标记含空格的参数。支持绝对路径或 PATH 中的命令名。 |

安装一个要用的适配器即可。独立启动的 macOS 应用可能看不到交互式 Shell 配置的 PATH。此时可在 **Custom ACP command** 指定绝对路径，并将智能体切换为 **Custom**。该字段按明文保存在应用设置里，请把令牌和密钥留在适配器自己的登录配置中。命令按参数启动，不展开 `~`、环境变量、管道和 Shell 别名。

## 操作

| 操作 | macOS | Linux |
| --- | --- | --- |
| 切换终端和智能体，保留正在运行的对话 | ⌘⇧A | Ctrl+Alt+A |
| 将选中的终端文本引用到草稿 | ⌘⌥L | Ctrl+Alt+Shift+L |
| 发送 | Enter 或 ⌘Enter | Enter 或 Ctrl+Enter |
| 换行 | Shift+Enter | Shift+Enter |
| 停止本轮，空闲时回终端，查看历史时返回 | Esc | Esc |

右键选中的本地终端文本也可选择 **Add Selection to Agent Draft**。只有明确选中的内容被引用，仍需手动发送。输入 `/` 可查看适配器公布的斜杠命令。模式和模型从当前会话的配置菜单选择。智能体未提供的选项不会出现在菜单里。

终端图标隐藏聊天界面，进程继续运行。**+** 或 **New Agent Session** 结束当前对话并新建，**×** 结束智能体并回到终端。已有对话或草稿时会先询问。切换分屏和标签页保留各自的会话。结束所属窗格、工作目录或连接代次改变、停用扩展、退出应用都会释放对应适配器。本地没有额外的聊天记录库。未发送的草稿只在内存里，结束会话前请保留需要的内容。

## 权限和边界

- 只支持经会话服务器确认、状态为 Ready、有绝对工作目录的本地窗格。受管 SSH、未识别的主机和断线状态都不会启动本地进程。远端接口当前只支持有超时的单次命令。
- 即使没有出现确认框，智能体也可能已经执行工具。需要逐次确认时，先查看适配器的模式和权限规则，例如在 Claude Code 中选择 **Mode → Manual**。适配器以用户权限在项目目录运行，继承本机环境，可以按自己的配置访问文件、执行工具和请求模型。OMG 只处理适配器发来的审批，不能约束适配器自行执行的操作。不会自动批准请求。窄窗中，更多授权选项收在省略号菜单里。适配器请求的持续授权需要二次确认，作用范围和时长由适配器决定。停止一轮会取消所有悬而未决的授权。
- ACP 客户端不声明文件读写或终端托管能力。Diff 只使用协议提供的前后文本。Markdown 禁止 HTML、外部图片和自动打开链接。工具信息不会写回交互 PTY。
- 单次提示上限为 128,000 个 UTF-16 代码单元。每条 stdio 帧至多 2 MiB，同时最多 8 个适配器进程。连接或配置请求 30 秒超时，提示生成没有固定超时。发出取消后 5 秒仍无响应会关闭连接。错误不会自动重发提示。

## 实现与验证

[内置扩展表](../builtins.tsx) 注册快捷键、设置和生命周期。[窗格视图](../pane.ts) 控制内容、焦点、标题和关闭提示。[Rust 传输层](../../../ext/nex-native/src/acp.rs) 核对窗格和目录、管理子进程及有界的双向管道。[协议客户端](protocol.ts) 处理 [ACP v1](https://agentclientprotocol.com/protocol/overview) 和权限请求。[会话控制器](session.ts) 管理多轮状态和历史。[时间线](Transcript.tsx) 使用 NSH 的 List、TextView 和 DiffView。布局参考 [NSH Gallery 的 Chat 示例](https://github.com/longbridge/nsh/blob/v0.11.1/examples/gallery/demos/Chat.tsx) 与 [Tern 的会话交互](https://www.superlogical.com/tern/docs/guide/agents)。

Cloud 的独立工作树中可运行以下命令。

```sh
omg-dev test-rust nex-native acp::tests
omg-dev test-headless tests/agent-sessions-model.test.ts tests/agent-sessions.test.tsx
omg-dev exec mkdir -p .nsh/agent-sessions
omg-dev test-gui scripts/cloud/agent-sessions.test.tsx
omg-dev isolated-ssh test-gui scripts/cloud/agent-sessions-ssh.test.tsx
omg-dev isolated-ssh verify
omg-dev gui-smoke
```

测试使用独立 Python stdio 进程和真实应用，不需要登录。GTK4 截图写入 `.nsh/agent-sessions/`。SSH 用例仅在 Cloud 环境连接隔离别名 `omg-ssh-test`，验证拦截后主动退出该测试 Shell。普通 GUI 用例也能在独立的 macOS 验收工作树中用 `nsh test scripts/cloud/agent-sessions.test.tsx --target macos --headless` 运行，需隔离 `NEX_HOME` 和 `XDG_CONFIG_HOME`，并设置 `NEX_NO_DAEMON=1`。
