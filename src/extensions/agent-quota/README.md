# Agent Quota

在 Inspector 中切换到 **Agent Quota** 查看当前窗格所在主机的额度。左上角可选择 Codex、Claude 或 Antigravity，右上角手动刷新当前服务。百分比和进度条均表示剩余额度。切换到其他窗格时跟随其前台程序，无法识别时默认选择 Codex。程序名和终端标题只用于建议服务，不能指定主机、账号或可执行命令。

## 宿主接入

[主应用入口](integration.tsx) 提供 `AgentQuotaInspector`、`canRefreshAgentQuota()` 和 `refreshAgentQuota()`。宿主仅在扩展已启用且此页可见时挂载组件，并传入 `antigravityManualQuota` 布尔偏好，默认值为 `true`。切换 Inspector、关闭或停用扩展都会释放计时器、取消订阅并使旧请求失效。已交给服务端的命令仍可能运行到结束或超时，旧结果不会进入 UI 或缓存。

- 通过 [focusedPaneTarget](../../nex/client.ts) 取得一次性目标。仅由 [runPaneCommand](../../nex/actions.ts) 执行额度查询，通过现有 SSH relay 访问远端。检查目标对象、Pane、SSH 会话、目录和服务代次。无法确认目标时立即清空当前报告，等待重连。没有独立 SSH 连接或额外终端。
- 面板只查询当前选中的服务。每个服务和主机分别使用独立的 [controller](store.ts) 与 NSH Storage 键。即使不同主机登录了同一邮箱，主应用也不会在主机间共享报告。旧的跨主机共享能力仅存在于可独立注入的 store，主应用不会导入其混合缓存。
- 报告标明来源、更新时间与新鲜度。Codex 和 Antigravity 报告默认有效 15 分钟，远端 Claude 缓存为 60 秒。窗口处于前台时每分钟检查到期时间。自动失败时指数退避，手动刷新可立即重试。失败只保留同主机该服务上次成功的报告并显示提示。窗口重新获得焦点、打开面板和前台定时检查时，会核对 Codex 登录账号或重读 Claude 状态行报告。同一 Codex 账号命中缓存时只查询身份。确认换号或登出后清除该主机的旧报告，重新查询失败也不会显示前一个账号的额度。无法判断身份的临时错误不当作登出。
- 主机身份来自受管 Pane，账号来自该主机非交互环境中的 CLI 或状态行报告。当前交互 Shell 临时设置的 alias、环境变量及目录内的工具均不会生效。手工输入 `ssh` 不能提供受管身份，请使用 **Connect via OMG SSH...**。

## 数据读取与隐私

目标主机要有 POSIX Shell 和 Python 3。[探针](providers/probe.ts) 在目标机切到 HOME，以 Python 隔离模式运行。仅在指定的系统和用户工具目录查找 CLI，不加载登录 Shell。额度、时间窗口、套餐、必要的账号标识通过字段白名单返回。不会传回完整会话记录、终端正文、配置文件、状态行命令、原始账号响应或 CLI 错误流。主应用不读取密钥链、OAuth 令牌文件或终端滚屏。缓存按[白名单结构](persistence.ts)写入，包含主机标识以及已知的账号邮箱。

| 服务 | 行为 |
| --- | --- |
| [Codex](providers/codex.ts) | 使用 `codex app-server` 调用 `account/rateLimits/read`、`account/read`。账号核对使用只读的 `account/read`，明确关闭令牌刷新。核对阶段不读取会话日志、额度或重置点数。未安装 CLI 或自动查询失败时，可在目标机检查 `$CODEX_HOME/sessions` 中最新 20 份 JSONL 的最后 256 KiB，返回筛选后的额度字段。会话推断显示为缓存，不绑定账号。 |
| [Claude](providers/claude.ts) | 只读 OMG 或 Rex 已生成的 `claude-usage.json`，取最近的有效报告。优先采用报告自带邮箱。若与当前 CLI 资料的邮箱不一致，隐藏旧报告并等待新状态行。报告缺失邮箱时仅显示推断的资料身份。无报告时仅判断已有 `statusLine` 配置状态，不回传命令、不修改设置、不安装脚本。 |
| [Antigravity](providers/antigravity.ts) | 默认只在手动检查时运行 `agy usage --json`，可通过 Settings 开启自动检查。仅使用 CLI 返回的账号，主应用不扫描登录日志或桌面存储。手动模式下只有显式刷新才会发现账号变化。 |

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
