# OMG 的终端 Agent 集成

在 OMG 本地窗格启动的 Agent 可以查会话、开本地任务、读取终端输出，也可以通过已有的受管 SSH 窗格在远端执行命令。桌面应用和本地 `nexd` 管理标签页与分屏，远端 PTY 由 `omgd` 管理。

## 启用与检查

在 **Settings → Plugins → Coding Agents** 打开 **OMG agent integration**，或在 OMG 的本地终端运行以下命令。默认关闭。只选一种安装方式即可。

```sh
"$OMG_CLI" skill setup --dry-run
"$OMG_CLI" skill setup
"$OMG_CLI" skill status --json
"$OMG_CLI" skill show
```

- 重开 Agent 会话再使用。Codex 如果提示审批，在 `/hooks` 中检查新增的 OMG 命令。安装状态反映磁盘文件，无法确认 Agent 是否已信任钩子。Claude Code 需要信任当前项目。
- Claude Code 使用 `~/.claude/skills/omg/SKILL.md` 和 `~/.claude/settings.json`。设置了 `CLAUDE_CONFIG_DIR` 时，两者都在指定目录下。
- Codex、OpenCode 和 Pi 使用 `~/.agents/skills/omg/SKILL.md`。Codex 另用 `$CODEX_HOME/hooks.json`，默认是 `~/.codex/hooks.json`。只给已经存在的 Claude Code 和 Codex 配置目录添加 `SessionStart`。使用不同配置时从对应环境运行安装和卸载命令。
- 关闭开关或运行 `"$OMG_CLI" skill remove`，可先加 `--dry-run`。保留同名自定义技能、修改过的技能文件、其他钩子及 Rex/Nex 的安装。提示 JSON 解析错误时，先修复对应文件再重试。
- 本地命令由 `nexd omg` 提供。应用包中 `nexd` 与主程序同目录。源码调试时先构建 `nexd`，再从独立的 `NEX_HOME` 以 `NEX_SERVER_BIN` 指向它启动应用。没有可用的 `nexd` 时，嵌入式开发环境可能没有 `OMG_CLI`。升级后从新服务创建的新窗格验证，勿为此终止已有会话。

## 查找目标

```sh
"$OMG_CLI" ls --json
"$OMG_CLI" block ls -A --json
```

列表中每行都有会话 ID、标签页 ID、窗格 ID、目录与 `context`。按用户指定的目标选择，保留同一行的 `session_id`、`block_id`、`context.generation`。后台 Agent 可能在多个窗格间共用进程，`whoami` 和 `me` 仅表示继承的环境。不要用第一个会话、活动标签或标题替代用户选择。

| 操作 | 目标与行为 |
| --- | --- |
| `new --local`、`run --local` | 新建本地会话或在指定会话打开本地任务。带命令的本地分屏还需指定 `--split` 与 `-b`，拒绝受管 SSH 锚点 |
| `ssh -s SESSION HOST` | 新建受管 SSH 标签。返回 ID 后还需等待该窗格 `Ready`，认证由用户完成 |
| `split` | 在选定窗格旁打开新 Shell，继承已确认的主机与目录，获得独立的 PTY 并取得焦点。按返回的 `.block_ids[0]` 核对新窗格 |
| `exec` | 使用 `ExecPane` 在目标目录执行独立的参数列表。远端走 omgd relay。命令的 stdout、stderr、退出码单独返回 |
| `send --submit` | 在当前聚焦的目标窗格执行一次带回车的交互输入，沿用 Quick Input 的焦点、代次、前台与密码态校验。拒绝后不得改用原始按键 |
| `capture`、`wait` | 分别读取终端输出、等待本地任务退出。对 SSH 窗格，等待查看器退出无法判断远端命令的结果 |

下例使用已核对的 `sid`、`bid` 和用户指定的 SSH 别名 `host`。执行前检查同一行的主机与当前目录。需要 `jq`。

```sh
row=$("$OMG_CLI" block ls -s "$sid" --json |
  jq -er --arg b "$bid" --arg h "$host" '
    .blocks[] | select(.block_id == $b and .context.location.Ssh.host == $h
      and .context.state == "Ready" and .cwd != "" and .exited == null)') || exit
printf '%s\n' "$row"
gen=$(printf '%s\n' "$row" | jq -er .context.generation) || exit
"$OMG_CLI" exec -s "$sid" -b "$bid" --host "$host" --generation "$gen" -- git status --short
```

本地目标要明确传 `--local`。远端 PTY 的 UUID 位于 `context.location.Ssh.session`，与 OMG 会话 ID 不同。目录变化或断线重连会使旧代次失效。目标未知、断线、结果不确定时停止操作。仅对原 ID 做只读核查，不能根据重连成功推断先前命令的结果。禁止自动重放和本地回退。受管 SSH 的运行时版本、命令限制与校验细节见[远程运行时](remote-runtime.md)。

## 与 Rex、Nex 共存

[Rex](https://www.superlogical.com/rex/docs/automate/agent-skill) 安装精简的技能文件，由当前 CLI 提供版本对应的指南。[上游 Nex](https://github.com/huacnlee/nex/pull/129) 在窗格中提供自己的 `rex` 命令并复用 Rex 的技能与钩子。OMG 单独提供 `omg` 技能和带绝对路径的 `OMG_CLI`，保留原有 `rex` 插件兼容命令。OMG 的 `rex` 兼容入口可以显示 OMG 指南，旧启动钩子不再重复注入上下文。既有 Rex 的技能、配置和系统 PATH 由原安装管理。

使用 OMG 本机的 Agent 控制受管 SSH 窗格。此功能不会把本地控制地址、密钥或 Agent 钩子安装到远端。直接在远端登录的 Agent 不会因此获得控制本机其他窗格的能力。手动运行的 `ssh` 没有受管身份。OMG 不支持通过 Rex 主机参数 `-S` 转发任务。

## Cloud 验证

```sh
omg-dev test-rust nex-core -- agents:: paths::
omg-dev test-rust nexd --test omg_agent
omg-dev test-rust nexd --test omg_agent -- --ignored
omg-dev test-headless tests/agent-integration.test.tsx
```

[CLI 集成测试](../crates/nexd/tests/omg_agent.rs) 使用临时用户目录和独立服务。显式启用的 SSH 用例只连接 `omg-ssh-test`，用私有代理断开自己的连接，核对远端身份、分屏、过期代次和恢复结果。
