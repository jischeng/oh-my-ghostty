# OMG 1.x AI Rename

AI Rename 是编译进应用的内置扩展。在 Settings → Plugins → Built-in 中启用并进入设置。外部请求默认关闭。无需配置模型即可使用 Agent 报告的标题。扩展停用后，窗口、侧栏、标签、窗格、会话切换器和命令面板恢复 Nex 原有的命名方式。

## 标题归属

- **手动名称始终优先。** Session 使用服务端记录的名称来源。只有协议 10 明确标记 `auto_name` 的会话才允许显示自动标题，旧协议和用户自定义名称保持原样。即使手动名称与默认名称相同，也会保留。
- **自动会话名** 取会话内按标签及布局顺序出现的第一个可用自动标题。切换焦点不会单独改变会话名。Tab 和 Pane 显示当前上下文的名称，受管 SSH 保留主机及连接状态提示。
- **手动恢复** 每次只清一个名称。有手动 Tab 名时先清 Tab，否则清当前 Pane。可以使用普通的 Rename Tab / Rename Pane → Restore Default Title，或 AI Rename 中的 Restore Auto-Naming。重新生成、超时、重连、禁用和迟到的请求都不能清除手动名称。
- **来源** 为 [协议 10](../../../docs/remote-runtime.md) 顶层 OSC 7501 中已知 Agent 提供的 `app` 和显式 `title`，不采用子任务或 `msg`。本机识别到 Codex、Claude Code、Pi 或 OMP 前台程序时，还可在本地显示清洗后的装饰性 OSC 0/2 标题。普通 Shell、无可用元数据、密码输入、未知状态和断线均沿用 Nex 的显示逻辑。
- **生命周期** 由 [integration.tsx](integration.tsx) 提供启停、释放、设置子页和命令动作。[live.ts](live.ts) 用现有 `resolveTarget` 绑定主机、服务连接代次、窗格、PTY、目录、前台进程组和报告标题。上下文变化时废弃旧请求。展示标题通过 [titleProvider](../../workspace/titles.ts) 提供，自动命名不会给服务端的手动名称字段写值。

## 设置与外部请求

| 功能 | 行为 |
| --- | --- |
| Off | 暂停自动命名。仍可手动请求生成标题 |
| Agent Only | 使用 Agent 原生标题 |
| Generate | 优先使用原生标题。打开 Always prefer AI 后可自动精简已报告的标题 |
| Regenerate Title | 只作用于当前未手动命名、具备可用 Agent 元数据的窗格。需要已配置并授权的服务 |
| Test Connection | 以固定示例请求测试已保存的模型服务。会产生真实请求，可能计费 |

可选服务为 OpenAI 兼容接口或 Anthropic Messages。使用服务时先保存 Base URL、模型和可选 API key，再明确开启 Allow external AI requests。更换协议、主机或代理路径会重置授权。密钥按服务和实际请求地址隔离。macOS 使用开发应用专属的 Keychain 命名空间，Linux 和 Windows 只在内存中保留至本次启用结束，使用临时密钥的外发授权也同时失效。通用插件接口无法读取这些密钥。

请求上下文限于过滤后的 Agent 显式标题、项目目录末级名称、语言和自定义样式指令。终端回滚、命令、Quick Input、活动消息、个人配置文件、其他插件密钥以及装饰性 OSC 0/2 标题不会被采集到模型请求里。敏感路径、凭据和不可见控制字符会被拒绝或清洗。当前没有跨进程可信的 Agent 对话 ID，应用只在内存缓存最近 128 条临时标题，不写入持久会话历史。

自动生成等待状态稳定，默认工作中 3 秒、完成后 1.5 秒。每个 Pane 每分钟最多自动请求一次，全应用每分钟最多自动请求 6 次。手动生成和连接测试共享每秒一次的限制。并发默认 2，队列默认 64，连续失败 3 次暂停 5 分钟，认证错误等待端点或密钥变化。默认超时 15 秒，拒绝 HTTP 重定向，响应上限 256 KiB。若 OpenAI 兼容接口明确要求 `max_completion_tokens`，一次生成可带一次参数兼容重试。

## 验证

在独立 Cloud worktree 中运行。自动测试只使用临时 PTY、模拟 HTTP 和测试密钥。

```sh
omg-dev check
omg-dev test-headless tests/ai-rename-*.test.ts tests/ai-rename-*.test.tsx
omg-dev test-rust nex-native
omg-dev test-gui tests/fixtures/ai-rename/SettingsVisual.test.tsx
```

[真实 PTY 测试](../../../tests/ai-rename-live.test.tsx) 覆盖自动会话名、手动覆盖、启停、模拟提供方、迟到响应及本地和 SSH 上下文隔离。macOS 需进一步验证开发应用的 Keychain 存取及删除、系统权限交互、原生窗口和快捷键。真实服务商计费请求与外部主机不在 Cloud 自动验证范围内。基于历史 JSONL、SQLite 或 Hook 的持久对话身份和原生 `/rename` 来源识别仍待 Agent History 提供。
