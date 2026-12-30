# Agent Quota

在 Inspector 中切换到 **Agent Quota** 查看当前窗格所在主机的所有已激活订阅额度。顶部固定显示 `Quota` 标题与右侧刷新全部按钮，下方以单一垂直滚动列表展示当前主机所有可用服务（Codex、Claude、Antigravity 及外部插件注册的额度源），未配置或不可用的服务会自动隐藏。百分比和进度条均表示剩余额度。

## 宿主接入与插件扩展

[主应用入口](integration.tsx) 提供 `AgentQuotaInspector`、`canRefreshAgentQuota()` 和 `refreshAgentQuota()`。[插件注册表](registry.ts)（并从 `src/extensions/registry.ts` 重新导出）提供 `registerQuotaProvider()`、`registeredQuotaProviders()` 以及 `ExtensionDescriptor.quotaProviders`，允许外部插件贡献自定义额度提供方并在卸载或返回 `null` / `"unavailable"` 时自动隐藏和清理。

- 通过 [focusedPaneTarget](../../nex/client.ts) 取得一次性目标。仅由 [runPaneCommand](../../nex/actions.ts) 执行额度查询，通过现有 SSH relay 访问远端。检查目标对象、Pane、SSH 会话、目录和服务代次。无法确认目标时立即清空当前报告，等待重连。没有独立 SSH 连接或额外终端。
- 每个已注册服务与主机分别使用独立的 [controller](store.ts) 与 NSH Storage 键，确保本地与不同远端主机彻底隔离。
- 报告标明来源、更新时间与新鲜度。Codex 和 Antigravity 报告默认有效 15 分钟，远端 Claude 缓存为 60 秒。窗口处于前台时每分钟检查到期时间。自动失败时指数退避，手动刷新可立即重试。失败只保留同主机该服务上次成功的报告并显示提示。
- 主机身份来自受管 Pane，账号来自该主机非交互环境中的 CLI 或状态行报告。

## 数据读取与隐私

目标主机要有 POSIX Shell 和 Python 3。[探针](providers/probe.ts) 在目标机切到 HOME，以 Python 隔离模式运行。仅在指定的系统和用户工具目录查找 CLI，不加载登录 Shell。额度、时间窗口、套餐、必要的账号标识通过字段白名单返回。不会传回完整会话记录、终端正文、配置文件、状态行命令、原始账号响应或 CLI 错误流。主应用不读取密钥链、OAuth 令牌文件或终端滚屏。缓存按[白名单结构](persistence.ts)写入，包含主机标识以及已知的账号邮箱。

| 服务 | 行为 |
| --- | --- |
| [Codex](providers/codex.ts) | 使用 `codex app-server` 调用 `account/rateLimits/read`、`account/read`。账号核对使用只读的 `account/read`，明确关闭令牌刷新。未安装 CLI 或自动查询失败时，可在目标机检查 `$CODEX_HOME/sessions` 中最新 20 份 JSONL 的最后 256 KiB，返回筛选后的额度字段。 |
| [Claude](providers/claude.ts) | 只读 OMG 或 Rex 已生成的 `claude-usage.json`，取最近的有效报告。未配置 `statusLine` 或无有效报告时自动从列表中隐藏，不修改设置、不安装脚本。 |
| [Antigravity](providers/antigravity.ts) | 通过只读子命令 `agy usage --json` 自动查询额度（面板打开、窗口激活与 15 分钟 TTL 自动刷新，与 Codex 一致；永不调用 `agy -p` 推理命令）。未安装或未登录时自动隐藏。 |

## Cloud 验证

在独立 Git worktree 中执行。真实命令探针测试会在一次性 HOME 下构造 CLI 和账号数据，SSH 仅使用隔离容器 `omg-ssh-test`，不会请求付费模型。

```sh
omg-dev check
omg-dev test-headless tests/agent-quota-{identity,format,providers,store,security}.test.ts tests/agent-quota-{ui,integration}.test.tsx
omg-dev exec bun tests/agent-quota-probes.mjs --ssh
mkdir -p .nsh/agent-quota
omg-dev test-gui tests/agent-quota/gtk.test.tsx
omg-dev exec bash tests/agent-quota/live.sh
```

最后一项测试启动单独的 nexd，通过真实 omgd 依次验证本地额度、SSH 主机无 CLI、显式本地分屏还原。GTK4 测试在 `.nsh/agent-quota/` 生成实际界面截图。仍需在 macOS 验收原生选择菜单、字体、Liquid Glass、实际安装路径与已登录厂商 CLI。测试夹具不能证明用户真实订阅的服务状态。
