# OMG 1.0 Remote Runtime 可靠性实测审计报告

> **后续修复**　下文保留审计基线的复现结果和当时的候选补丁。主动关闭现在通过原 relay 按 UUID 释放远端会话，原 `BUG-RR-01` 已转成默认回归测试。关闭确认会校验连接和窗格代次，取消后恢复键盘焦点。服务断开时隐藏过期目录，首次连接失败时保留窗格，重连期间有右键重试入口。复测方法和长时间离线的限制见[当前运行时说明](remote-runtime.md#主动关闭断线和退出)。不要在新版上重复应用原候选补丁。

> 审计对象：OMG 1.0 (`nex/main` Protocol 10 + `omgd` inline viewer/relay 远程运行时)
> 工作树与分支：`/home/chengjisheng/omg-dev/worktrees/remote-reliability`（分支 `nex/remote-reliability`，基线 `origin/nex/main` @ `315455b`）
> 演进说明：初始审计于 Protocol 9 基线 `95d60f3` 完成，随后变基至合入 `nex/alpha2`（Protocol 10 @ `f161352`）及 `files-inspector`/`code-viewer` 的最新 `origin/nex/main` (`315455b`)，将 4 项已修复 P1 转为严格回归测试并完成全量门禁复验
> 实测日期：2026-12-29
>
> 本文记录审计当时的结果。后续 [SSH 重启恢复](ssh-recovery.md)已将 RR-P1-03 的两条复现用例转为默认回归，新的验收命令见恢复说明。

---

## 1. 执行摘要与环境说明

### 1.1 核心结论

本次在 Cloud Ubuntu 24.04 隔离容器环境（`omg-dev-ubuntu24` + `omg-ssh-target`）中，围绕**远程会话生命周期、网络故障与恢复、输入与执行安全（含 Protocol 9/10 兼容）、长稳压测与资源释放、真实 Linux GTK4 + Xvfb GUI/UX** 五大维度完成了全链路实测审计与独立复验。

- **核心不变量总体稳固**：本地 `nexd` 零 FD/线程/子进程/临时目录真实泄漏；4 分钟混合 soak 内存稳定在 10k 行 VT scrollback 上限（后 62 秒增长 `0 KB`）；离线/静默黑洞输入**零离线回放**；本地与远端同名目录严格隔离；远端失败**零本地回退**；自动重连与手动 `RetrySsh` 后原远端 Shell PID/cwd/环境变量保持且裸键盘输入可立即恢复；Protocol 10 `nex/main` 与 Protocol 9/4–8 遗留协议双向兼容通过，且服务端原子 `Request::SubmitPaneInput` 在断连/过期代次/跨客户端/远端自动出队场景严格 fail-closed。
- **实测复现问题总计 18 项（严格去重合并；截至 `origin/nex/main` @ `f161352` 已修复 4 项、仍未修复 14 项）**：
  - **已于 `nex/main` (`f161352`, Protocol 10) 修复（4 项 P1，均已转为严格通过回归测试）**：`RR-P1-01`（Quick Input 缺 `context`/`password_input` fail-open）、`RR-P1-02`（Quick Input paste 先于 settle 写入，现由原子 `SubmitPaneInput` 保护）、`RR-P1-11`（Linux 命令面板隐藏 `Connect via OMG SSH...`）、`RR-P1-12`（`resolveTarget` 接受空 SSH 字段及缺 `context` 抛异常）。
  - **仍未修复 — P0（1 项）**：`RR-P0-01` 显式 `ClosePane`/`CloseTab`/`CloseSession` 不通知远端关闭，导致远端 `omgd` 孤儿会话驻留 72h，累计达到 64 个活跃会话后触发 `"ssh: active session quota exceeded"` **彻底锁死该宿主新 SSH 标签创建**（且与 `RR-P1-05` 叠加使标签瞬间销毁、用户不可见报错）。
  - **仍未修复 — P1（8 项）**：`nexd` 重启丢失远端窗格（`RR-P1-03`）、断线重连主机公钥失败未进 `Attention`（`RR-P1-04`）、首次建连失败秒关标签（`RR-P1-05`）、重连指数退避不重置锁定 ~29s（`RR-P1-06`）、取消 `ConfirmClose` 永久丢失键盘焦点（`RR-P1-07`）、`nexd` 断连假已连接标题（`RR-P1-08`）、`ConfirmClose` 缺少 generation 保护（`RR-P1-09`）、不可解析主机名无限 `Reconnecting`（`RR-P1-10`）。
  - **仍未修复 — P2（5 项）**：静默黑洞 45s 假 `Ready` 与硬编码保活覆盖用户 `ssh_config`（`RR-P2-01`）、`ConfirmClose` 显示 `omgd`/非可信 OSC 标题（`RR-P2-02`）、断连/重连恢复入口与视觉提示薄弱（`RR-P2-03`）、空闲轮询 CPU 基线与单客户端无界帧队列（`RR-P2-04`）、向旧版服务端发送未知高版本请求判别符触发 TCP 断连（`RR-P2-05`）。
- **所有新增代码严格隔离**：主干受跟踪文件 **0 处修改**（`git diff origin/nex/main...HEAD --name-status` 仅含 27 个新增 `A` 文件）；高影响开放缺陷均已产出独立候选补丁（`scripts/remote-reliability/patches/*.patch`），全部针对 `f161352` 通过单体与联合 `git apply --check -v` 零偏移校验，供主干评审合入。

### 1.2 测试环境与严格隔离边界

| 维度 | 实测配置与隔离保障 |
| --- | --- |
| 容器与目标 | 运行于 `omg-dev-ubuntu24`；所有 SSH 仅连接隔离容器 `omg-ssh-target`（别名 `omg-ssh-test`），严禁连接宿主机或外部主机 |
| 故障注入隔离 | 每用例内置独立回环 TCP 代理（`127.0.0.1:<ephemeral> -> omg-ssh-target:22`，支持 `pass`/`drop`/FIN、`rst`/`SO_LINGER`、`blackhole`、`delay`），**全程 0 次调用 `omg-dev ssh-cut`**，不影响同机并发工作树 |
| 状态与配置隔离 | 每用例使用独立临时 `NEX_HOME`、`XDG_CONFIG_HOME`、`OMG_SSH_CONFIG` 与独立 `known_hosts`、`NEX_REX_LISTEN=none`、`NEX_NO_DAEMON=1`，零写入宿主机 `~/.ssh`、`~/.omg` 或共享 `known_hosts` |
| 运行时版本观测 | Cloud 预装 Linux `omgd` revision 为 **`f5befa0053a96cb10078`**；仓库 `scripts/build-omgd.py:22` 锁定 revision 为 **`22abe423807aa35a05a7`**（存在版本漂移，直接关联 `RR-P1-04`） |
| 清理与零残留 | 所有测试结束后远端仅清理本用例记录的精确 UUID/PID（`+0` 泄露活跃会话），本地 `/tmp/omg-*` 零残留，无 `__pycache__`/`.pyc`，兄弟工作树（`alpha2`/`alpha2-pty`/`repo`）均 `0 dirty` |

### 1.3 自动化测试资产总览

| 测试层 | 资产文件 | 用例规模 | 默认回归模式 | 严格缺陷断言模式 |
| --- | --- | --- | --- | --- |
| Rust 协议/故障注入 | `crates/nexd/tests/remote_reliability_{support,lifecycle,faults,safety}.rs` | **29**（25 默认 + 4 `#[ignore]`） | `25 passed, 0 failed, 4 ignored` | `-- --ignored`：`0 passed, 4 failed`（稳定复现 `BUG-RR-01..04`） |
| Headless NSH/TSX | `tests/remote-reliability-{helpers.ts,lifecycle.test.tsx,safety.test.tsx}` | **19**（`8 + 11`） | `19 passed, 0 failed`（含 4 项已修复 P1 严格回归） | `OMG_ASSERT_FIXED=1`：`lifecycle` `4 passed, 4 failed`（复现 `TS-BUG-2,3,4,9`）；`safety` `11 passed, 0 failed`（`TS-BUG-6,7,8` 已修复） |
| Python 压测与长稳 | `scripts/remote-reliability/{tcp_fault_proxy,nex_client,metrics,bench_churn,bench_reconnect,bench_concurrency,bench_soak,run_all}.py` | **4 套件**（全量 ~10m / `--quick` ~2m；原生支持 Protocol 10 + P9 降级） | `4/4 passed`（exit 0） | 实测输出量化复现 `SOAK-1..4` |
| 真实 Linux GTK4 GUI | `tests/remote-reliability-gui.test.tsx` + `scripts/remote-reliability/screenshots/01..04.png` | **1 综合 E2E**（6 阶段 + 4 张 1280×760 截图） | GTK4 / Headless / 代理模式均 `1/1 passed`（含 `BUG-UX-1` 严格回归） | `OMG_ASSERT_FIXED=1`：裸测失败 `BUG-UX-2`，代理全量失败 `BUG-UX-2,4,5,6` |

---

## 2. 可重复执行自动化测试入口

以下命令均在工作树 `/home/chengjisheng/omg-dev/worktrees/remote-reliability` 内执行：

### 2.1 Rust 协议、生命周期、故障注入与安全测试

```sh
cd /home/chengjisheng/omg-dev/worktrees/remote-reliability

# 默认回归套件（25 passed, 0 failed, 4 ignored；含 45s 静默黑洞实测）
omg-dev test-rust nexd \
  --test remote_reliability_lifecycle \
  --test remote_reliability_faults \
  --test remote_reliability_safety \
  -- --nocapture

# 仅复现 4 项已确认 Rust 缺陷（预期 exit 101，稳定失败）
omg-dev test-rust nexd --test remote_reliability_lifecycle -- --ignored --nocapture
omg-dev test-rust nexd --test remote_reliability_faults -- --ignored --nocapture
```

### 2.2 Headless NSH/TSX 生命周期、安全与协议兼容测试

```sh
cd /home/chengjisheng/omg-dev/worktrees/remote-reliability

# 默认回归模式（19/19 passed）
omg-dev test-headless \
  tests/remote-reliability-lifecycle.test.tsx \
  tests/remote-reliability-safety.test.tsx

# 严格缺陷断言模式（OMG_ASSERT_FIXED=1；lifecycle 4 failed 对应 TS-BUG-2,3,4,9；safety 0 failed，TS-BUG-6,7,8 已修复）
omg-dev exec bash -lc 'c=$(mktemp -d); h=$(mktemp -d); OMG_ASSERT_FIXED=1 XDG_CONFIG_HOME="$c" NEX_HOME="$h" NEX_NO_DAEMON=1 nsh test tests/remote-reliability-lifecycle.test.tsx; s=$?; rm -rf "$c" "$h"; exit $s'
omg-dev exec bash -lc 'c=$(mktemp -d); h=$(mktemp -d); OMG_ASSERT_FIXED=1 XDG_CONFIG_HOME="$c" NEX_HOME="$h" NEX_NO_DAEMON=1 nsh test tests/remote-reliability-safety.test.tsx; s=$?; rm -rf "$c" "$h"; exit $s'
```

### 2.3 Python 压测、重连增长、并发洪泛与 240s Soak

```sh
cd /home/chengjisheng/omg-dev/worktrees/remote-reliability

# 前置构建 nexd（单次）
omg-dev exec cargo build --manifest-path crates/nexd/Cargo.toml

# 快速复验（--quick，约 2 分钟）
omg-dev exec env -u LD_LIBRARY_PATH python3 scripts/remote-reliability/run_all.py --quick

# 全量 4 套件（约 10 分钟，含 36 轮 churn / 10 轮重连 / 5 窗格洪泛 / 240s soak）
omg-dev exec env -u LD_LIBRARY_PATH python3 scripts/remote-reliability/run_all.py

# 单项独立入口
omg-dev exec env -u LD_LIBRARY_PATH python3 scripts/remote-reliability/bench_churn.py
omg-dev exec env -u LD_LIBRARY_PATH python3 scripts/remote-reliability/bench_reconnect.py
omg-dev exec env -u LD_LIBRARY_PATH python3 scripts/remote-reliability/bench_concurrency.py
omg-dev exec env -u LD_LIBRARY_PATH python3 scripts/remote-reliability/bench_soak.py --duration 240 --sample-interval 5
```

### 2.4 Linux GTK4 + Xvfb 真实 GUI/UX 测试

```sh
cd /home/chengjisheng/omg-dev/worktrees/remote-reliability

# 1. 默认真实 GTK4 窗口回归（1 passed, 0 failed，约 1m 08s）
omg-dev test-gui tests/remote-reliability-gui.test.tsx

# 2. Headless CI 兼容验证（1 passed, 0 failed，约 25s）
omg-dev test-headless tests/remote-reliability-gui.test.tsx

# 3. 裸 GTK4 缺陷断言模式（预期 exit 1，失败 BUG-UX-2；BUG-UX-1 已在 nex/main 修复并转为严格回归）
omg-dev exec env OMG_ASSERT_FIXED=1 ./scripts/cloud/omg-dev test-gui tests/remote-reliability-gui.test.tsx

# 4. 完整独立 TCP 故障代理模式（断网/重连/错误态/可选重拍 4 张截图）
#    先启动本地代理 scripts/remote-reliability/tcp_fault_proxy.py 指向 omg-ssh-target:22，
#    生成临时 OMG_SSH_CONFIG（定义 omg-proxy / omg-badkey / omg-badhost）与 OMG_GUI_PROXY_DIR
#    （含 proxy_mode、known_hosts.good/bad/dyn），再导出环境变量运行：
#    OMG_SSH_CONFIG=<tmp_cfg> OMG_GUI_PROXY_DIR=<tmp_dir> [OMG_GUI_SHOT_DIR=<out>] [OMG_ASSERT_FIXED=1] \
#      ./scripts/cloud/omg-dev test-gui tests/remote-reliability-gui.test.tsx
```

### 2.5 全量交付前门禁

基于 `origin/nex/main` @ `315455b`（Protocol 10）最新全量门禁实测通过：`omg-dev verify`（`226 Rust passed, 0 failed, 10 ignored` + `76/76 headless test files passed, 0 failed`）、`omg-dev ssh-omgd-e2e`（`ok=True, exit=0`）、`omg-dev test-gui tests/remote-reliability-gui.test.tsx`（`1 passed, 0 failed`）与 `run_all.py --quick`（`4/4 passed, exit=0`）。

```sh
cd /home/chengjisheng/omg-dev/worktrees/remote-reliability
omg-dev verify
omg-dev ssh-omgd-e2e
```

---

## 3. 五大测试场景实测矩阵与结果

### 3.1 场景一：远程会话生命周期

| 子场景 | 测试覆盖 | 实测结果 | 关联发现 |
| --- | --- | --- | --- |
| 多远端 Tab 独立会话 | Rust `lifecycle_multi_remote_tabs_independent_sessions` / TS / GTK4 | **PASS**：3 个远端 Tab 拥有独立 UUID、独立远端 Shell PID 与互不干扰的 cwd | — |
| 远端继承分屏（含空格/单引号） | Rust `lifecycle_remote_split_inherits_host_cwd_and_mixed_local_panes` / TS / GTK4 | **PASS**：`Split` 继承同一 host 与已确认远端目录（含空格和单引号），分配新 UUID/PID；`SplitLocal` 与普通 `NewTab` 绝不继承远端目录 | — |
| 前端断连重连 / 窗口重开 | Rust `lifecycle_client_disconnect_and_reconnect_to_running_nexd` / TS | **PASS**：客户端断开（`app.dispose()`）或主窗口关闭重开后，存活 `nexd` 完整保留远端窗格 ID、UUID、cwd、scrollback、PID 与环境变量；重连后 `serverGeneration` 递增且旧 `PaneTarget` 失效 | `RR-P1-08`（断连期间假已连接标题） |
| 显式关闭窗格/Tab/会话 | Rust `repro_bug_close_pane_orphans_unreachable_remote_pty` / Soak `bench_churn` | **FAIL（P0）**：本地 `omgd` 进程退出且临时目录清理干净，但远端 `omgd` PTY 保留 72h 且 UUID 丢弃不可重连；累计 64 个后锁死宿主 | **`RR-P0-01`** |
| `nexd` 进程重启恢复 | Rust `repro_bug_nexd_restart_loses_remote_panes` / TS | **FAIL（P1）**：`StopServer` 后远端 `omgd` 会话（PID/cwd）仍完整存活，但新启动的 `nexd` 在同 `NEX_HOME` 下以 `sessions=0, panes=0` 启动，无法自动重连既有 UUID | `RR-P1-03` |

### 3.2 场景二：网络故障与恢复

| 子场景 | 测试覆盖 | 实测结果 | 关联发现 |
| --- | --- | --- | --- |
| 短断 (~1.5s) / 长断 (~10s) | Rust `fault_brief_disconnect_*`、`fault_longer_disconnect_10s_*` | **PASS**：均完整保留原远端 Shell PID、Shell 变量、cwd、scrollback 与 UUID，每次状态切换严格轮转 `generation`（长断恢复 ~6.3s） | — |
| 连续 4–10 轮断连重连 | Rust `fault_multi_round_*` / Soak `bench_reconnect` | **部分退化（P1）**：10/10 轮 PID 与 `ExecPane` 均完好，本地资源 `+0 KB`；但恢复耗时从 `0.8–1.8s` 指数爬升并永久锁定在 **`27.5–29.8s`** | `RR-P1-06` |
| 静默 TCP 黑洞（无 FIN/RST） | Rust `fault_silent_blackhole_*` + `repro_bug_silent_partition_*` / Soak Round 5 | **部分退化（P2）**：`44.3–45.1s` 后检测断连并自动恢复原 PID；但黑洞期假 `Ready` 长达 45s，且用户 `ServerAliveInterval 2` 被硬编码参数覆盖 | `RR-P2-01` |
| 显式 `RetrySsh` 与防错重放 | Rust `fault_host_key_*` / GTK4 | **PASS**：`Reconnecting` 态 `RetrySsh` 校验当前 generation 后返回 `Ok` 并拒绝旧 generation | — |
| 重连期 UI/切 Tab/关窗格 | Rust `fault_pane_switch_and_close_during_reconnect` / TS / GTK4 | **PASS**：切换 Tab、操作本地窗格、关闭重连中窗格及关闭窗口均 `< 2s` 完成，无阻塞或连带破坏 | `RR-P2-03` |
| 远端 Shell 外部 `SIGKILL` | Rust `fault_remote_pty_killed_externally_closes_cleanly` | **PASS**：及时传播 `Exited(137)` 并关闭窗格 | — |
| 建连前黑洞（`ConnectTimeout`） | Rust `fault_connection_timeout_tcp_blackhole_before_banner` | **PASS**：遵循 `ConnectTimeout 2`（8.09s 内 3 次尝试），从不误报 `Ready`，`ClosePane` `< 2s` | — |
| 不可解析主机名（DNS 失败） | TS `[TS-BUG-4]` | **FAIL（P1）**：持续卡在 `Reconnecting` 重试循环（观测 >20s），不进入 `Attention` 或明确失败态 | `RR-P1-10` |
| 首次鉴权/主机公钥失败 | Rust `fault_ssh_auth_failure_fails_closed` / GTK4 `omg-badkey`, `omg-badhost` | **FAIL（P1）**：fail-closed 不回退本地，但 `omgd` 退出 `255` 导致 `nexd` 秒删窗格，OpenSSH 错误不可读，两类错误折叠为同一泛化 toast | `RR-P1-05` |
| 断线重连期主机公钥变更/缺失 | Rust `repro_bug_host_key_failure_on_reconnect_destroys_pane` / GTK4 | **FAIL（P1）**：未按设计进入 `Attention`；删除 `known_hosts` 致 `Exited(255)` 销毁窗格并孤儿化远端会话，篡改密钥重连卡死在 `Reconnecting` | `RR-P1-04` |
| `ExecPane` 超时与配额限制 | Rust `fault_remote_command_timeout_limits_and_recovery` | **PASS**：超时立即终止远端 `sleep 25` 子进程（600ms 后存活=`false`），严格执行 1 MiB 输出上限与 16 并发上限并正常恢复 | — |

### 3.3 场景三：输入和执行安全 + Protocol 9/10 兼容性

| 子场景 | 测试覆盖 | 实测结果 | 关联发现 |
| --- | --- | --- | --- |
| 非 `Ready` 态与黑洞期输入隔离 | Rust `safety_input_during_disconnect_*`、`safety_input_during_silent_blackhole_*` / TS / GTK4 | **PASS**：`Connecting`/`Reconnecting`/`Attention`/`SessionGone`/`Disconnected`/`Unknown` 及**静默黑洞假 `Ready` 期**键入的内容，重连后均**零送达、零回放** | — |
| 关窗格与在途 `ExecPane` 防错投 | Rust `safety_closed_pane_input_and_exec_*` / TS | **PASS**：关闭目标窗格后，在途输入与 `ExecPane` 全部 fail-closed，零泄漏至兄弟远端或本地窗格 | — |
| 本地/远端同名目录防混淆 | Rust `safety_identical_local_and_remote_paths_*` / TS | **PASS**：`/tmp/omg-rel-same-*` 两侧独立 Git 仓库下，`ExecPane`、Git 分支/diff、`Split`/`SplitLocal`、`ListDir`、伪造 OSC 7/3008 及 Quick Input 目录历史均无混淆 | — |
| 远端失败禁止回退本地 | Rust `safety_remote_failure_never_falls_back_to_local` / TS / GTK4 | **PASS**：离线、损坏 bundle、非法 host 注入、非受管本地 `ssh`、`Respawn`、`AgentQuota` 与离线 Split 均拒绝执行，零本地回退 | — |
| `A -> B -> A` 切换与迟到响应 | Rust `safety_generation_transitions_*` / TS | **PASS**：每次 cwd/焦点切换均生成新 `generation` / 新 `PaneTarget`，迟到或乱序的 Git/目录补全/`ExecPane` 响应全部丢弃 | — |
| `nexd` 重启同号 `PaneId` 保护 | Rust `safety_stale_target_after_nexd_restart_*` / TS | **部分缺陷（P1）**：服务端 `ExecPane` 与前端 `resolveTarget` 凭 `generation`/`serverGeneration` 严格拒绝复用 ID（`5 -> 5`）；但 **`ConfirmClose` 未绑定代次** | `RR-P1-09` |
| Quick Input Protocol 10 安全性 | TS `remote-reliability-safety.test.tsx`（回归 `RR-P1-01/02/12`） | **PASS（已在 `nex/main` `f161352` 修复）**：缺失 `context` 降级 `Unknown`/`privateInput`、未知 `password_input` 强制 `readonly`、移除客户端分步 paste 改用服务端原子 `Request::SubmitPaneInput`、`resolveTarget` 拒绝空 SSH 字段且无异常 | `RR-P1-01`, `RR-P1-02`, `RR-P1-12`（已修复） |
| Protocol 10 ↔ Protocol 9/4–8 兼容性 | Rust `safety_protocol_9_vs_protocol_10_*`、`safety_protocol_9_client_against_real_protocol_10_nexd` / TS | **PASS（附 1 项协议提示）**：Protocol 10 `nex/main` 同时服务 P10 与 P9 实时连接并通过 `SubmitPaneInput` 门禁；P10 客户端连模拟 P9 服务端正确降级至 9 且不伪造 `password_input`/`auto_name`；P4–P8 剥离远端 cwd 降级 `Unknown`；发送未知高版本判别符（如 P9 遇 tag 39 或 P10 遇 tag 40）仍会触发 postcard 断连 | `RR-P2-05` |

### 3.4 场景四：稳定性、并发性能与资源释放

全量 4 项压测耗时 `600.28s`（exit 0），独立 `--quick` 复验耗时 `112.32s`（exit 0）。

#### (1) 36 轮反复创建/关闭 Churn（`bench_churn.py`：20 轮 `ClosePane` + 12 轮干净 `exit 0` + 4 轮飞行中关闭）

| 检查点 | 本地 `nexd` (RSS / Thr / FD / `omgd` / `ssh` / `/tmp` / 孤儿 / Z) | 远端 `omgd` (RSS / Thr / FD / 我方活跃 / 我方已结束) |
| --- | --- | --- |
| `00_baseline` | 5.77 MB / 9T / 9FD / 0 / 0 / 0 / 0 / 0 | 22.11 MB / 15T / 49FD / 0 / 0 |
| `01_phaseA_cyc1_open` | 5.81 MB / 14T / 12FD / 2 / 1 / 1 / 0 / 0 | 22.23 MB / 17T / 55FD / 1 / 0 |
| `02_phaseA_after_cyc10` | 6.81 MB / 9T / 9FD / 0 / 0 / 0 / 0 / 0 | 23.18 MB / 22T / 70FD / 10 / 0 |
| `03_phaseA_settled` (20 次 `ClosePane`) | 7.52 MB / 9T / 9FD / 0 / 0 / 0 / 0 / 0 | 26.96 MB / 34T / 106FD / **20** / 0 |
| `04_phaseA_post_cleanup` | 7.52 MB / 9T / 9FD / 0 / 0 / 0 / 0 / 0 | 24.17 MB / 16T / 52FD / **0** / 20 |
| `06_phaseB_settled` (12 次 `exit 0`) | 7.52 MB / 9T / 9FD / 0 / 0 / 0 / 0 / 0 | 24.52 MB / 18T / 58FD / **0** / 32 |
| `07_final_pre_cleanup` (+4 次飞行中关闭) | 7.53 MB / 9T / 9FD / 0 / 0 / 0 / 0 / 0 | 24.83 MB / 20T / 64FD / **2** / 32 |

#### (2) 10 轮连续断连重连增长趋势（`bench_reconnect.py`：2 窗格 Tab + 继承分屏，PID `4637` & `4651` 全程不变）

| 轮次 | 故障类型 | 检测耗时 (ms) | 恢复耗时 (ms) | 本地 `nexd` (RSS / Thr / FD / `omgd` / `ssh` / `/tmp` / tcp / 孤儿) | PID & `ExecPane` |
| --- | --- | --- | --- | --- | --- |
| 0 | baseline | 0 | 0 | 5.65 MB / 19T / 15FD / 4 / 2 / 2 / 4 / 0 | OK |
| 1 | `rst` | 62 | **1,772** | 5.83 MB / 19T / 15FD / 4 / 2 / 2 / 4 / 0 | OK |
| 2 | `drop` | 62 | **2,253** | 5.83 MB / 19T / 15FD / 4 / 2 / 2 / 4 / 0 | OK |
| 3 | `rst` | 77 | **6,253** | 5.83 MB / 19T / 15FD / 4 / 2 / 2 / 4 / 0 | OK |
| 4 | `drop` | 62 | **14,297** | 5.83 MB / 19T / 15FD / 4 / 2 / 2 / 4 / 0 | OK |
| 5 | `blackhole` | **44,275** | **29,774** | 5.83 MB / 19T / 15FD / 4 / 2 / 2 / 4 / 0 | OK |
| 6–10 | `drop`/`rst` | 59–876 | **27,463–28,963** | 5.83 MB / 19T / 15FD / 4 / 2 / 2 / 4 / 0 | OK (10/10) |

> 注：R1→R10 本地 `nexd` 增长精确为 **`+0 KB` RSS、`+0` FD、`+0` 线程、`0` 孤儿/僵尸**；仅恢复耗时暴露 `RR-P1-06` 退避未清零问题。

#### (3) 5 窗格并发高吞吐洪泛与交互 RTT（`bench_concurrency.py`：5 路远端洪泛 + 1 远端探针 + 1 本地探针，各 20 次采样）

| 压力场景 | 聚合吞吐 | 远端 PTY p50/p95/max (ms) | 本地 PTY p50/p95/max (ms) | `ExecPane` p50/max (ms) | `nexd` / `omgd` CPU% |
| --- | --- | --- | --- | --- | --- |
| `01_idle_baseline` | 空闲 | 2.7 / 14.3 / 30.6 | 0.6 / 5.1 / 24.4 | 9.2 / 17.6 | — |
| `02_heavy_shared_client` (5×512KB/s) | 2.90 MB/s | 2.9 / 11.0 / 20.8 | 0.6 / 7.0 / 13.1 | 9.4 / 27.9 | 19.2% / 25.8% |
| `03_heavy_dedicated_client` (5×512KB/s) | 3.02 MB/s | 2.3 / 8.3 / 11.2 | 0.6 / 2.9 / 3.6 | 10.2 / 26.4 | 15.7% / 24.3% |
| `04_unthrottled_flood_shared` | **57.62 MB/s** | 41.0 / 53.2 / 85.9 | 0.5 / 8.7 / 13.1 | 32.3 / 111.0 | 55.7% / 78.1% |
| `05_unthrottled_flood_ded` | **59.29 MB/s** | 26.3 / 55.9 / 92.2 | 0.6 / 3.4 / 5.6 | 49.7 / 141.3 | 58.3% / 78.7% |

> 重载（~3 MB/s）下交互延迟与空闲几乎一致；极限 ~58 MB/s 洪泛下本地窗格仍保持 `<1ms` p50，远端 PTY 上升至 `26–41ms` p50（主因远端 `omgd` 2-vCPU 达 78% 及约 15ms 单客户端 `Client.tx` 队头排队）。

#### (4) 240 秒持续混合 Soak 时间序列（`bench_soak.py`：242.0s，47 个采样点，6 轮 burst，5 次 churn，4 次重连，35 次 `ExecPane`，2 段空闲窗口）

| 时间点 | 阶段 | `nexd` CPU% | `nexd` RSS | `nexd` FD / 线程 | 远端 / 本地 RTT |
| --- | --- | --- | --- | --- | --- |
| `t=5s` | 初始活跃 | 0.40% | 5.93 MB | 15 FD / 19T | 2.7 ms / 0.6 ms |
| `t=40s` | burst 2 | 0.80% | 10.61 MB | 15 FD / 19T | 1.9 ms / — |
| `t=100s` | burst 4 | 0.80% | 16.02 MB | 15 FD / 19T | 2.0 ms / — |
| `t=115–130s` | 空闲窗口 1 | 0.40–0.60% | 16.02 MB（持平） | 15 FD / 19T | — |
| `t=145–175s` | burst 5–6（10k 行环形缓冲满） | ~0.80% | 16.26 → 16.40 MB | 15 FD / 19T | — |
| `t=180–242s` | 活跃 + 第 4 次重连 + 空闲窗口 2 | 0.40–0.80%（均值 0.72%） | **16.57 MB（后 62s 增长 0 KB）** | 15 FD / 19T | p50 3.0 / p95 10.0 / max 20.0 ms（本地 0.5/3.7 ms） |

- 全程 **0 错误**、`35/35` `ExecPane` 成功、`4/4` 重连保持原 PID、`0` 本地孤儿/僵尸、FD `15/15/15`（起/终/峰）、线程 `19/19`。

#### (5) 「正常保留会话」与「真实资源泄漏」明确区分

| 现象 | 归类 | 实测依据与解释 |
| --- | --- | --- |
| 本地 `nexd` 跨 36 轮 churn / 10 轮重连 / 240s soak 的 FD、线程、子进程、`/tmp/omg-nex-*` | **无真实泄漏** | 全部精确回落基线（`+0` FD、`+0` 线程、`0` 孤儿 `omgd`/`ssh`、`0` 僵尸、`0` `/tmp` 残留） |
| Soak 前 145s `nexd` RSS `5.93 → 16.57 MB` | **正常有界缓存增长** | `libghostty` 10,000 行 scrollback 缓冲（`crates/nex-core/src/server.rs:73`）填满后即平顶，最后 62s 精确 `+0 KB` |
| 前端 `app.dispose()` / 断网期间远端 `omgd` 保留 Shell | **设计内正常保留会话** | 客户端离线或网络抖动时保留原 PID/状态以支持秒级无损恢复，属于 OMG 远端运行时核心目标 |
| 显式 `ClosePane`/`CloseTab`/`CloseSession` 留存的远端 Shell | **真实孤儿泄漏（P0 `RR-P0-01`）** | UUID 已从 `nexd` 彻底丢弃且无任何重连入口，用户已明确关闭却仍占远端 1 个 `/bin/bash`（~4 MB RSS）、+1 `omgd` 线程、+3 FD、~240 KB `omgd` RSS、~0.06% 空闲 CPU 长达 72h，64 次后耗尽配额锁死宿主；定向 `SIGHUP` 释放后即刻回收全部 20 个 Shell、18 线程、54 FD 与 2.79 MB `omgd` RSS |
| 干净 `exit 0` 后远端 `omgd` 少量 RSS（`+0.35 MB` / 12 轮） | **正常分配器/已结束记录留存** | 活跃会话精确为 `0`，无残留 Shell 进程，属于 `omgd` 已结束会话元数据与内存分配器缓存 |

### 3.5 场景五：Linux GTK4 + Xvfb 真实 GUI/UX 实测

在真实 Linux GTK4 + Xvfb（`1280×760`，Merino Dark）下完整验证了多 Tab/分屏、断网重连、错误态、恢复输入与焦点流转。

- **重点排查结论（「界面看似恢复却打不了字」）**：
  - 在**自动 TCP 重连**、**手动 `Retry SSH Connection`** 以及**重连后切 Tab 返回（`tab-1 -> tab-0 -> tab-1`）** 三种场景下，**裸键盘输入（无点击 `rawType`）均 100% 正常生效**，且原远端 PID 保持、离线输入零回放；该症状**未在重连路径复现**。
  - 真实复现“窗口看似激活但键入无响应、必须再次点击终端”的路径为：**打开 `ConfirmClose` 弹窗后点击 Cancel（`id:confirm-keep`）**，触发 `RR-P1-07`（`BUG-UX-2`），因 `panesCovered` 未包含 `dialogsOpen()`/`confirmClose()` 导致焦点永远丢失。
- **4 张实测全窗截图证据**：

1. **已连接状态：多远端 Tab、继承分屏（同 host + `/home/omgtest/repos/demo-repo`）、混合本地 Shell 与远端 Git Inspector 联动**
   ![Connected SSH multi-tab, inherited split, mixed local, remote Git](../scripts/remote-reliability/screenshots/01-remote-connected-split.png)
2. **断连状态：远端窗格进入 `Reconnecting`、本地混合窗格保持可用、离线 Split 拒绝并弹出 fail-closed toast（不回退本地）**
   ![Reconnecting remote panes, live local pane, offline split toast](../scripts/remote-reliability/screenshots/02-remote-disconnected.png)
3. **错误状态：首次鉴权失败秒关标签仅留泛化 toast、重连期公钥不匹配卡死 `Reconnecting`、命令面板可触发 `Retry SSH Connection`**
   ![Auth failure toast, host-key Reconnecting stuck, palette Retry SSH](../scripts/remote-reliability/screenshots/03-remote-auth-error.png)
4. **恢复状态：重连成功后远端窗格标题恢复真实目录，不点击终端直接裸键盘输入立即生效且保留原远端 PID**
   ![Post-reconnect recovered remote pane with live keyboard input](../scripts/remote-reliability/screenshots/04-remote-reconnected-typing.png)

---

## 4. 实测复现问题清单（按 P0 / P1 / P2 分类，严格去重）

> 下表及详情条目已严格合并去重 Rust / TS / Soak / GUI / Verifier 全部**本轮端到端实测复现**问题，并采用校验后的精确 `file:line`。

### 4.1 总览索引

| 统一编号 | 级别 | 原编号合并 | 问题摘要 | `95d60f3` (P9) | `nex/main` `f161352` (P10) | 候选补丁 |
| --- | --- | --- | --- | --- | --- | --- |
| `RR-P0-01` | **P0** | `BUG-RR-01` + `SOAK-2` + 64-quota | 显式关闭 SSH 窗格孤儿化远端 PTY 72h，64 次后锁死宿主新 SSH 连接 | 未修 | **仍未修** | `01-explicit-close-remote-cleanup.patch` |
| `RR-P1-01` | **P1** | `TS-BUG-8` (P0/P1) | Quick Input 缺 `context`/`password_input` 时 fail-open | 未修 | **已修复（严格回归）** | 已合入 P10 `f161352` |
| `RR-P1-02` | **P1** | `TS-BUG-6` | Quick Input `paste` 先于 settle 二次核验写入 PTY | 未修 | **已修复（严格回归）** | 已合入 P10 `SubmitPaneInput` |
| `RR-P1-03` | **P1** | `BUG-RR-02` | `nexd` 重启丢失全部远端 SSH 窗格（远端会话仍存活） | 未修 | **仍未修** | 需架构持久化设计 |
| `RR-P1-04` | **P1** | `BUG-RR-03` + `BUG-UX-6` | 断线重连主机公钥失败未进 `Attention`（退出 255 删窗格或卡死 `Reconnecting`） | 未修 | **仍未修** | 对齐 `omgd` + `05-...patch` |
| `RR-P1-05` | **P1** | `BUG-UX-4` | 首次建连鉴权/公钥失败秒关标签，stderr 不可读且折叠为泛化 toast | 未修 | **仍未修** | `05-keep-failed-ssh-pane-open.patch` |
| `RR-P1-06` | **P1** | `SOAK-1` | `omgd connect` 重连指数退避恢复后不重置，永久锁定 ~29s | 未修 | **仍未修** | 需修复 `omgd` 退避策略 |
| `RR-P1-07` | **P1** | `BUG-UX-2` | 取消 `ConfirmClose` 弹窗永久丢失终端键盘焦点 | 未修 | **仍未修** | `02-confirm-close-focus-and-generation.patch` |
| `RR-P1-08` | **P1** | `TS-BUG-2` | `nexd` 断连后 SSH 窗格仍显示假已连接标题与远端 cwd | 未修 | **仍未修** | `03-server-disconnected-ssh-status.patch` |
| `RR-P1-09` | **P1** | `TS-BUG-3` | `ConfirmClose` 绑定原始数字 ID 无代次校验（daemon 重启误关风险） | 未修 | **仍未修** | `02-confirm-close-focus-and-generation.patch` |
| `RR-P1-10` | **P1** | `TS-BUG-4` | 不可解析 SSH 主机名永久卡死在 `Reconnecting` 不报错 | 未修 | **仍未修** | 需 `omgd`/watcher 失败分类 |
| `RR-P1-11` | **P1** | `TS-BUG-1` + `BUG-UX-1` | Linux 命令面板隐藏 `Connect via OMG SSH...` | 未修 | **已修复（严格回归）** | 已合入 `f161352` |
| `RR-P1-12` | **P1** | `TS-BUG-7` | `resolveTarget` 接受空 SSH 字段且缺 `context` 时抛 `TypeError` | 未修 | **已修复（严格回归）** | 已合入 `f161352` |
| `RR-P2-01` | **P2** | `BUG-RR-04` + `SOAK-3` | 静默黑洞 45s 假 `Ready`，硬编码保活覆盖用户 `ssh_config` | 未修 | **仍未修** | 需调整 `omgd` SSH 参数顺序 |
| `RR-P2-02` | **P2** | `TS-BUG-9` + `BUG-UX-3` | SSH `ConfirmClose` 显示 `omgd`/非可信 OSC 标题且语义失实 | 未修 | **仍未修** | `02-confirm-close-focus-and-generation.patch` |
| `RR-P2-03` | **P2** | `BUG-UX-5` | 断连/重连视觉提示弱、右键菜单与标题栏缺 Retry 入口 | 未修 | **仍未修** | `04-pane-reconnect-ux-retry.patch` |
| `RR-P2-04` | **P2** | `SOAK-4` | 空闲轮询 CPU 基线（0.40–0.72%）与单客户端无界帧队列 | 未修 | **仍未修** | 事件唤醒 + 有界队列优化 |
| `RR-P2-05` | **P2** | P9/P10/P11+ Wire | 向旧版服务端直接发送未知高版本请求判别符触发 TCP 断连 | 固有行为 | 固有行为（客户端已守卫） | 混合/CLI 客户端须先校验 `conn.protocol` |

---

### 4.2 P0 问题详情

#### `[RR-P0-01]` 显式关闭 SSH 窗格/Tab/会话孤儿化远端 PTY 72h，累计 64 次触发配额锁死宿主
- **合并来源**：`BUG-RR-01` + `SOAK-2` + Verifier 独立实测升级（64-session host lockout）
- **现象与影响**：用户显式关闭 SSH 窗格（`ClosePane` / `CloseTab` / `CloseSession`）后，本地 `omgd` 退出并删除临时目录，但远端 `omgd host` 将其视为网络断连，持续保留 `/bin/bash --posix -l`（~4 MB RSS、+1 `omgd` 线程、+3 FD、~240 KB `omgd` RSS）长达 `detached_ttl_seconds=259200`（72 小时），且 UUID 已被 `nexd` 丢弃永远不可重连。**实测当远端累计达 64 个活跃孤儿会话时，第 65 个新 SSH 标签被远端拒绝并输出 `ssh: active session quota exceeded`（`Exited(255)`）**；叠加 `RR-P1-05`（秒关标签），用户 72 小时内关闭 64 个 SSH 窗格即会导致该远端宿主彻底无法再开任何 OMG SSH 标签，且看不到真实错误原因。
- **复现命令与实测证据**：
  - `omg-dev test-rust nexd --test remote_reliability_lifecycle -- --ignored --exact repro_bug_close_pane_orphans_unreachable_remote_pty --nocapture`
    → `BUG-RR-01 reproduced: explicit ClosePane discarded UUID 5b3e7334-78a0-4423-a0dd-55930822f88f without closing remote PTY (remote pid=8571 still alive, ended=null, detached_ttl_seconds=259200)`
  - `omg-dev exec env -u LD_LIBRARY_PATH python3 scripts/remote-reliability/bench_churn.py`
    → Phase A 20 次 `ClosePane` 精确残留 `20/20` 活跃远端会话；Phase B 12 次干净 `exit 0` 残留 `0/12`；Verifier 在 64 活跃会话时实测第 65 个标签返回 `Exited(255)` + `"ssh: active session quota exceeded"`。
- **精确根因**：`crates/nex-core/src/server.rs:259-267`（`Pane::stop` 仅 `killer.kill()` 本地 viewer）、`crates/nex-core/src/server.rs:670-679,720-742,769-791`（`close_pane`/`remove_tab`/`close_tab`/`close_session` 统一调用 `stop()`）以及 `crates/nex-core/src/remote.rs:163-170,260-269`（从未在显式关闭路径调用 `omgd close-local <relay.sock> <uuid>`）。
- **分支现状**：`nex/main` (`f161352`) **仍未修**。
- **最小修复与候选补丁**：在 `Viewer` 新增有界超时的 `close_session()`（调用 `omgd close-local <relay.sock> <uuid>`），区分用户显式关闭（`Pane::close()`，后台线程先执行 `close-local` 再销毁本地 viewer/TempDir，不阻塞 `State` 锁）与 daemon 关闭（`ServerHandle::shutdown` 保留 `Pane::stop()` detach 语义以兼容未来重启恢复）。对应补丁：**[`01-explicit-close-remote-cleanup.patch`](../scripts/remote-reliability/patches/01-explicit-close-remote-cleanup.patch)**。

---

### 4.3 P1 问题详情

#### `[RR-P1-01]` Quick Input `hostAdapter` 在缺失 `context` 或 `password_input` 时 fail-open（`TS-BUG-8` — **已于 `nex/main` `f161352` 修复**）
- **现象与影响**：在 Protocol 9 基线（`95d60f3`）中，当服务端未下发 `pane.context` 时，Quick Input 适配器将其默认回退为 `location: "Local"`、`connectionState: "Ready"`；且未上报 `password_input` 时默认 `isPasswordInput = false`，导致密码提示保护与未知来源隔离均呈 fail-open。
- **回归验证**：`tests/remote-reliability-safety.test.tsx` 已转为严格回归通过测试，持续验证缺失 `context` 降级 `Unknown`/`privateInput=true`、未知 `password_input` 置 `readonly=true`、以及 Protocol 9 服务端置 `readonly=true`。
- **修复位置**：`src/extensions/quick-input/hostAdapter.ts:365-384`。
- **分支现状**：`nex/main` (`f161352`, Protocol 10) **已修复**。

#### `[RR-P1-02]` Quick Input `deliverText` 先于 settle 二次核验写入原始 paste 字节（`TS-BUG-6` — **已于 `nex/main` `f161352` 修复**）
- **现象与影响**：在 Protocol 9 基线（`95d60f3`）中，`deliverText` 在 `await preEnterDelayMs` 与二次核验之前即以 fire-and-forget 方式调用 `ref.paste(payload)`；若 settle 窗口期窗格关闭/断连/切换代次，虽取消了 `\r`，但部分文本已送入 PTY。
- **回归验证**：`tests/remote-reliability-safety.test.tsx` 已转为严格回归通过测试，验证 Protocol 10 `createNexQuickInputHost` 经单一原子 `submit`（`Request::SubmitPaneInput`）提交，且在目标关闭、服务端返回 `target-mismatch` 或 Protocol 9 服务端下严格 fail-closed、零重试且零字节泄漏至其他窗格。
- **修复位置**：`src/extensions/quick-input/hostAdapter.ts:425-451`、`crates/nex-core/src/server/submission.rs`。
- **分支现状**：`nex/main` (`f161352`, Protocol 10) **已修复**。

#### `[RR-P1-03]` `nexd` 重启丢失全部远端 SSH 窗格（`BUG-RR-02`）
- **现象与影响**：`nexd` 停止或崩溃重启后，尽管远端 `omgd` 会话（原 Shell PID、cwd 与状态）仍在远端宿主机完好存活，新 `nexd` 启动为空状态（`sessions=0, panes=0`），用户无法恢复已有远端会话，且旧远端会话成为 72h 孤儿。
- **复现与证据**：`omg-dev test-rust nexd --test remote_reliability_lifecycle -- --ignored --exact repro_bug_nexd_restart_loses_remote_panes --nocapture` → `omgd list-local` 证实远端 UUID 仍 `ended: null`，而 `nexd` #2 同 `NEX_HOME` 启动后 `sessions=0, panes=0`。
- **精确根因**：`crates/nex-core/src/server.rs` 未持久化任何会话/窗格/SSH-UUID 清单；`crates/nex-core/src/remote.rs:163-170,260-269` 始终分配新 `random_uuid()` 且固定 `"create": true`，无按既有 UUID 重挂接口。
- **分支现状**：`nex/main` (`f161352`) **仍未修**（当前架构尚未实现 `nexd` 重启后的远端会话自动重挂）。
- **最小修复**：在 `NEX_HOME` 持久化最小 `(session, tab, host, omgd_uuid, cwd)` 清单，并新增 `Viewer::attach_existing(host, uuid)`（`"create": false`）在 `nexd` 重启时重新附着远端会话。

#### `[RR-P1-04]` 断线重连期主机公钥校验失败未进入 `Attention`（`BUG-RR-03` + `BUG-UX-6`）
- **现象与影响**：在已建立的远端会话断线后，若 `known_hosts` 记录被删除或远端主机密钥变更，Cloud 预装 `omgd`（rev `f5befa0053a96cb10078`）不会按预期切入 `phase: "attention"`：删除 `known_hosts` 致 `omgd` 打印 `Host key verification failed` 并退出 `255`，`nexd` 立即销毁窗格使 `RetrySsh` 不可用且远端会话孤儿化；替换为不匹配公钥时，GUI 窗格持续停留在 `omg-proxy Reconnecting` 永不进入 `Attention`。此外，前端 `titles.ts` 将 `Attention` 一律显示为 `"Authentication required"`，即使根因是主机密钥变更/MITM 告警。
- **复现与证据**：
  - Rust：`omg-dev test-rust nexd --test remote_reliability_faults -- --ignored --exact repro_bug_host_key_failure_on_reconnect_destroys_pane --nocapture` → `left: "Exited(255)", right: "Attention"`，且远端 session `ended=null`。
  - GTK4：代理模式 `OMG_ASSERT_FIXED=1` 运行 `tests/remote-reliability-gui.test.tsx` → `BUG-UX-6/BUG-RR-03` 失败，见截图 `03-remote-auth-error.png`。
- **精确根因**：预装 Linux `omgd`（`f5befa0053a96cb10078`）与 `scripts/build-omgd.py:22` 锁定版本（`22abe423807aa35a05a7`）漂移；`crates/nex-core/src/server.rs:1659-1686` 非零退出即删窗格；`crates/nex-core/src/remote.rs:157-161` 固定 `tty_authentication: true`；`src/workspace/titles.ts:87` 将 `Attention` 硬编码为 `"Authentication required"`。
- **分支现状**：`nex/main` (`f161352`) **仍未修**。
- **最小修复**：对齐并升级 `omgd` revision 使主机公钥/鉴权错误进入带原因字段的 `phase: "attention"`；服务端保留非零建连/重连失败的 SSH 窗格（参见 [`05-keep-failed-ssh-pane-open.patch`](../scripts/remote-reliability/patches/05-keep-failed-ssh-pane-open.patch)）；前端区分 `"Host verification failed"` 与 `"Authentication required"`。

#### `[RR-P1-05]` 首次建连鉴权/公钥失败瞬间销毁标签且折叠为同一泛化 Toast（`BUG-UX-4`）
- **现象与影响**：连接鉴权失败（`omg-badkey` / `baduser@omg-ssh-target`）或首次主机公钥不匹配（`omg-badhost`）时，新开标签立刻关闭（`tabsBefore=3 -> tabsAfter=3`），用户完全来不及看到 OpenSSH 的 `Permission denied (publickey)` 或 `REMOTE HOST IDENTIFICATION HAS CHANGED!`，只看到同一条泛化提示 `"SSH connection ended — Check SSH access and the installed omgd revision on <host>."`。
- **复现与证据**：GTK4 代理模式与裸测 `OMG_ASSERT_FIXED=1` 运行 `tests/remote-reliability-gui.test.tsx` → `BUG-UX-4` 稳定失败，见截图 `03-remote-auth-error.png`。
- **精确根因**：`crates/nex-core/src/server.rs:1670-1685`（`pane_exited` 在 `keep_open == false` 时直接 `st.close_pane(pane)`）+ `src/state/notify.ts:81-88`（无错误分类，写死单一 toast 文案）。
- **分支现状**：`nex/main` (`f161352`) **仍未修**。
- **最小修复与候选补丁**：受管 SSH 窗格在 `!Ready` 且 `code != 0` 退出时自动置 `keep_open = true`，保留终端内 OpenSSH stderr 供用户排查（同时顺带消除 `Event::Exited` + `Model` drain 丢 toast 竞态）。对应补丁：**[`05-keep-failed-ssh-pane-open.patch`](../scripts/remote-reliability/patches/05-keep-failed-ssh-pane-open.patch)**。

#### `[RR-P1-06]` `omgd connect` 自动重连指数退避在恢复 `Ready` 后未重置，永久退化至 ~29s（`SOAK-1`）
- **现象与影响**：连续经历数次瞬时网络抖动（如 Wi-Fi/VPN 闪断）后，即使每次都已成功恢复至 `Ready` 并正常工作，`omgd connect` 的退避计数仍不重置，重连恢复时间从首轮 `~0.8–1.8s` 单调爬升至 `~28–30s` 并永久锁死在上限。
- **复现与证据**：
  - `omg-dev exec env -u LD_LIBRARY_PATH python3 scripts/remote-reliability/bench_reconnect.py --quick` → 4 轮恢复耗时 `761 → 1235 → 3250 → 7359 ms`（Verifier 复验：`1175 → 1287 → 3276 → 7259 ms`）。
  - 全量 10 轮：`1772 → 2253 → 6253 → 14297 → 29774 → 27463..28963 ms`。
- **精确根因**：`omgd connect` 内部退避计数器未在附着进入 `Ready`（或短暂稳定期）后清零；`crates/nex-core/src/server/context.rs:314-400` (`watch_viewer`) 仅被动轮询 `active.json` 无退避复位机制。
- **分支现状**：`nex/main` (`f161352`) **仍未修**。
- **最小修复**：在 `omgd connect` 成功进入 `Ready` 并稳定 3–5 秒后清零指数退避计数器，并在网络接口恢复事件或用户点重试时允许立即重连。

#### `[RR-P1-07]` 取消 `ConfirmClose` 弹窗永久丢失终端键盘焦点（`BUG-UX-2`）
- **现象与影响**：聚焦存活窗格后触发关闭确认弹窗（`ConfirmClose`），再点击 Cancel（`id:confirm-keep`）关闭弹窗，界面视觉上仍显示当前终端激活，但裸键盘输入完全无响应，用户必须再次用鼠标点击终端才能恢复打字。
- **复现与证据**：GTK4 裸测与代理模式 `OMG_ASSERT_FIXED=1` 运行 `tests/remote-reliability-gui.test.tsx` → `lostFocusAfterConfirmCloseCancel: true`，稳定失败。
- **精确根因**：`src/state/ui.ts:60` 定义 `panesCovered` 时仅检查 `bottomPanelFocused()`、`editorOpen()`、`overlay()`、`find()` 与 onboarding，遗漏了 `dialogsOpen() > 0` / `confirmClose() != null`。点击 Cancel 将焦点移至模态按钮后卸载弹窗，`panesCovered()` 与 `focusedPaneId()` 均未变化，导致 `src/workspace/Panes.tsx:626-637` 的焦点恢复 `effect` 从未重跑。
- **分支现状**：`nex/main` (`f161352`) **仍未修**。
- **最小修复与候选补丁**：将 `dialogsOpen() > 0 || confirmClose() != null` 纳入 `panesCovered`（先于 `panesCovered` 声明信号避免 TDZ）。对应补丁：**[`02-confirm-close-focus-and-generation.patch`](../scripts/remote-reliability/patches/02-confirm-close-focus-and-generation.patch)**。

#### `[RR-P1-08]` `nexd` 断连后前端持续展示假已连接 SSH 标题与远端目录（`TS-BUG-2`）
- **现象与影响**：当 `nexd` 连接断开（`ClientEvent::Closed`，`status().state === "disconnected"`）时，尽管 `resolveTarget` 与 `GitInspector` 正确 fail-closed，但主工作区窗格与 Tab 标题栏仍持续显示断开前的 `omg-ssh-test · /home/omgtest/repos/demo-repo`，误导用户以为仍处于已连接状态。
- **复现与证据**：`OMG_ASSERT_FIXED=1` 运行 `tests/remote-reliability-lifecycle.test.tsx` (`[TS-BUG-2]`) → `expected "/home/omgtest/repos/demo-repo" not to be "/home/omgtest/repos/demo-repo"`。
- **精确根因**：`ext/nex-native/src/store.rs:424-437` 在 `ClientEvent::Closed` 中只更新 `status.state = "disconnected"`，未标记 `self.raw` 中远端窗格为 `Disconnected` 或清空旧 `cwd`；且 `src/workspace/titles.ts:79-122` (`sshTitle`/`paneTitleParts`) 未检查 `status().state`。
- **分支现状**：`nex/main` (`f161352`) **仍未修**。
- **最小修复与候选补丁**：在 `store.rs` 断连时将缓存的非本地窗格标为 `ConnectionState::Disconnected` 并清空 `cwd` 重新发布 `model`，同时在 `titles.ts` 的 `sshTitle()` 联动 `status().state`（断连时展示 `"Server disconnected"`）。对应补丁：**[`03-server-disconnected-ssh-status.patch`](../scripts/remote-reliability/patches/03-server-disconnected-ssh-status.patch)**。

#### `[RR-P1-09]` `ConfirmClose` 仅绑定原始数字 ID 无代次校验，跨 daemon 重启存在误关风险（`TS-BUG-3`）
- **现象与影响**：关闭确认弹窗打开时仅闭包捕获原始数字 `pane`/`tab`/`session` ID，未绑定 `status().generation` 或 `paneInfo(id)?.context.generation`，且在 `nexd` 断连或重启时不会自动关闭。若 Daemon #1 重启为 Daemon #2 并复用数字 ID `1`，用户点击旧弹窗的“关闭”会直接误关新 daemon 刚创建的窗格 `1`。
- **复现与证据**：`OMG_ASSERT_FIXED=1` 运行 `tests/remote-reliability-lifecycle.test.tsx` (`[TS-BUG-3]`) → `expected false to be true`（`confirmClose()` 不含任何 generation 字段）。
- **精确根因**：`src/state/closing.ts:25-68`、`src/state/ui.ts:86`、`src/overlays/Notices.tsx:90-116`。
- **分支现状**：`nex/main` (`f161352`) **仍未修**。
- **最小修复与候选补丁**：在 `confirmClose` 状态中记录 `serverGeneration` 与各目标窗格 `paneGenerations`，确认执行前二次校验代次一致且 `status().state === "connected"`，并在 `ConfirmClose` 组件 `effect` 中监听断连/代次变化自动关闭弹窗。对应补丁：**[`02-confirm-close-focus-and-generation.patch`](../scripts/remote-reliability/patches/02-confirm-close-focus-and-generation.patch)**。

#### `[RR-P1-10]` 不可解析 SSH 主机名永久循环在 `Reconnecting` 不报错（`TS-BUG-4`）
- **现象与影响**：用户输入不存在或拼写错误的 SSH 主机名（如 `nonexistent-omg-host-audit.invalid`）时，窗格持续停留在 `Reconnecting` 无限重试，不升级为 `Attention` 或明确 DNS 解析失败错误。
- **复现与证据**：`OMG_ASSERT_FIXED=1` 运行 `tests/remote-reliability-lifecycle.test.tsx` (`[TS-BUG-4]`) → 真实 `App.tsx` + `omgd` 持续停留在 `Reconnecting`（观测超过 20s）。
- **精确根因**：`crates/nex-core/src/remote.rs:146-161` 与 `omgd` 重试策略未区分永久性名称解析错误与瞬时网络断开。
- **分支现状**：`nex/main` (`f161352`) **仍未修**。
- **最小修复**：在 `omgd` 中识别永久性 DNS/配置错误并升级至 `Attention`（附原因），或在 `watch_viewer` 针对首次建连连续失败次数设上限并展示明确错误态。

#### `[RR-P1-11]` Linux 平台命令面板隐藏 `Connect via OMG SSH...`（`TS-BUG-1` + `BUG-UX-1` — **已于 `nex/main` `f161352` 修复**）
- **现象与影响**：在 `95d60f3` 基线中，Linux 上无法通过命令面板发起受管 SSH 连接（输入 `omg ssh` 返回 `No matches`），尽管底层 Unix `nex-core` 与 Linux `omgd` 完全支持，且 `src/inspector/git.tsx:26` 在 Linux 上同样提示用户“Use Connect via OMG SSH”。
- **回归验证**：`tests/remote-reliability-lifecycle.test.tsx` 与 `tests/remote-reliability-gui.test.tsx` 均已转为严格回归通过测试，持续断言 Linux 命令面板显示 `palette-row-tab.omgSSH`。
- **修复位置**：`src/state/commands.ts:140-142`（已改为 `(platform.os === "macos" || platform.os === "linux") && !!currentSession()`）。
- **分支现状**：`nex/main` (`f161352`) **已修复**。

#### `[RR-P1-12]` `resolveTarget` 接受空 SSH 目标并在缺失 `context` 时抛异常（`TS-BUG-7` — **已于 `nex/main` `f161352` 修复**）
- **现象与影响**：在 `95d60f3` 基线中，面对畸形数据 `{ Ssh: { host: "", session: "" } }` 时 `resolveTarget` 错误返回非空 `PaneTarget`；当 `p.context` 缺失时直接抛出 `TypeError`。
- **回归验证**：`tests/remote-reliability-safety.test.tsx` 已转为严格回归通过测试，持续断言空 SSH 字段返回 `null` 且缺失 `context` 不抛异常并返回 `null`。
- **修复位置**：`src/nex/target.ts:29-32`。
- **分支现状**：`nex/main` (`f161352`) **已修复**。

---

### 4.4 P2 问题详情

#### `[RR-P2-01]` 静默 TCP 黑洞导致 ~45s 假 `Ready` 窗口，且硬编码保活覆盖用户 `ssh_config`（`BUG-RR-04` + `SOAK-3`）
- **现象与影响**：链路发生无 FIN/RST 静默分区时，窗格维持假 `Ready` 状态长达 **`44.28–45.09s`**，期间 `ExecPane` 持续挂起直至超时；即便用户在 `OMG_SSH_CONFIG` 中显式配置了 `ServerAliveInterval 2` / `ServerAliveCountMax 2`，也被完全忽略。
- **复现与证据**：
  - Rust：`omg-dev test-rust nexd --test remote_reliability_faults -- --ignored --exact repro_bug_silent_partition_falsely_ready_window --nocapture` → +8s 仍为 `Ready`，`ExecPane` 3.02s 超时，首次切至 `Reconnecting` 耗时 `44.92–45.09s`。
  - Soak：实测 `/proc/<pid>/cmdline` 为 `/usr/bin/ssh -o Compression=yes -o ServerAliveInterval=15 -o ServerAliveCountMax=3 -T -o BatchMode=no -F <cfg> ...`；OpenSSH 首选项优先规则导致 `-F` 内保活配置失效。
- **精确根因**：`omgd` 拼接 `/usr/bin/ssh` 参数顺序将内置保活置于 `-F` 之前 + `crates/nex-core/src/remote.rs:133-147`。
- **分支现状**：`nex/main` (`f161352`) **仍未修**。
- **最小修复**：在 `omgd` 中让用户 `-F`/配置优先于默认保活参数（或增加轻量级 relay 心跳，将静默分区检测缩至 5–10s）。

#### `[RR-P2-02]` SSH `ConfirmClose` 显示本地 `omgd`/非可信 OSC 标题且文案与现实行为失实（`TS-BUG-9` + `BUG-UX-3`）
- **现象与影响**：关闭受管 SSH 窗格（包括处于 `Reconnecting` 态）时，弹窗提示 `"Close this pane? omgtest@omg-ssh-target: ~/repos/demo-repo will end..."` 或在 OSC 标题未到达前暴露原始本地进程名 `"omgd"`，既未展示可信 SSH 主机身份，且在 `RR-P0-01` 修复前宣称 `"will end"` 与远端留存 72h 矛盾。
- **复现与证据**：`OMG_ASSERT_FIXED=1` 运行 `tests/remote-reliability-lifecycle.test.tsx` (`[TS-BUG-9]`) → 对话框文本不含可信主机名 `omg-ssh-test`；GTK4 `remote-reliability-gui.test.tsx` 同步记录 `bugUx3_confirmCloseWhileReconnectingText`。
- **精确根因**：`src/state/closing.ts:17-37`（`programName` 取 `p?.name || p?.title || p?.program` 而非 `paneTitle(p)`）。
- **分支现状**：`nex/main` (`f161352`) **仍未修**。
- **最小修复与候选补丁**：对受管 SSH 窗格在 `programName()` 中使用可信 `paneTitle(p)`（搭配 `01` 补丁后 `"will end"` 语义亦恢复一致）。对应补丁：**[`02-confirm-close-focus-and-generation.patch`](../scripts/remote-reliability/patches/02-confirm-close-focus-and-generation.patch)**。

#### `[RR-P2-03]` 断连/重连态视觉反馈与恢复入口不足（`BUG-UX-5`）
- **现象与影响**：`Reconnecting` 期间仅在标题栏显示灰色小字 `"Reconnecting"`，终端区域无变暗或输入已暂停提示，标题栏无内联重试按钮；右键菜单 `terminalMenu` 缺失 `"Retry SSH Connection"` 却保留了必然失败的 Split / Go to Directory / Insert Path；应用菜单栏 `src/state/appMenu.ts` 也未收录 `tab.omgSSH` / `pane.retrySSH`。
- **复现与证据**：GTK4 代理模式 `OMG_ASSERT_FIXED=1` 运行 `tests/remote-reliability-gui.test.tsx` → `BUG-UX-5` 失败（右键菜单无 Retry SSH），见截图 `02-remote-disconnected.png`。
- **精确根因**：`src/workspace/Panes.tsx:52-85,153-161,268-290`、`src/workspace/titles.ts:79-89`、`src/state/appMenu.ts:75-115`。
- **分支现状**：`nex/main` (`f161352`) **仍未修**。
- **最小修复与候选补丁**：在右键菜单与窗格标题栏补充 `"Retry SSH Connection"`，对 `!Ready` SSH 窗格禁用远程专属动作并轻度调暗终端提示输入暂停。对应补丁：**[`04-pane-reconnect-ux-retry.patch`](../scripts/remote-reliability/patches/04-pane-reconnect-ux-retry.patch)**。

#### `[RR-P2-04]` 空闲轮询 CPU 基线与单客户端无界帧队列（`SOAK-4`）
- **现象与影响**：2 个空闲 SSH 窗格下 `nexd` 持续占用 `0.40–0.72%` CPU（即使无任何输出/交互）；在 `58 MB/s` 极端洪泛时，共享客户端远端 PTY p50 (`41.0ms`) 比独立客户端 (`26.3ms`) 高约 15ms，且若 GUI 客户端短暂卡顿，`FrameTx::Unbounded` 存在内存无界积压风险。
- **复现与证据**：`bench_soak.py` 空闲窗口 CPU `0.40–0.80%`（均值 `0.72%`）；`bench_concurrency.py` `04_unthrottled_flood_shared` vs `05_unthrottled_flood_ded`。
- **精确根因**：`crates/nex-core/src/server.rs:2064-2082`（`nex-model` 固定 16ms 轮询）、`crates/nex-core/src/server/context.rs:397`（每 SSH 窗格固定 80ms `symlink_metadata` 轮询）、`crates/nex-core/src/server.rs:177,2158`（普通客户端使用 `FrameTx::Unbounded`）。
- **分支现状**：`nex/main` (`f161352`) **仍未修**。
- **最小修复**：`nex-model` 改由 condvar/notify 按需唤醒；`active.json` 监听引入 `inotify`/kqueue 或自适应退避；对 `Client.tx` 考虑有界队列或按窗格输出合并与慢客户端断链保护。

#### `[RR-P2-05]` 向旧版服务端直接发送未知高版本请求判别符触发 TCP 断连
- **现象与影响**：若混合版本客户端未先协商检查 `conn.protocol` 就直接发送高于服务端协议版本的请求判别符（如向 Protocol 9 服务端发 `SubmitPaneInput` tag `39`，或向 Protocol 10 服务端发未来 tag `40`），服务端 postcard 解码报 `InvalidData` 并**直接关闭该客户端 TCP 连接**，而非返回 `Reply::Error`。
- **复现与证据**：Rust `safety_protocol_9_vs_protocol_10_wire_compatibility` 实测确认（Protocol 10 `SubmitPaneInput` 现已在 `nex/main` 返回结构化 `Reply::PaneInput(InputResult::TargetMismatch)`，而未知未来判别符 `40` 仍直接断连）。
- **精确根因**：`crates/nex-core/src/server.rs:2195-2198`（`read_frame` 解码失败即 `break` 退出客户端循环）。
- **分支现状**：协议固有行为；`nex/main` (`f161352`) 在 `ext/nex-native/src/store.rs:197` 已有 `c.protocol < 10` 守卫避免 App 触发，但任何外部/CLI Rust 客户端必须显式检查 `conn.protocol`。

---

## 5. 独立修复补丁清单（供主 Agent 评估）

所有候选补丁位于 `scripts/remote-reliability/patches/`，已同步刷新至基线 `origin/nex/main` @ `315455b`（Protocol 10），**未应用到任何受跟踪文件**，且全部通过单体与 5 补丁联合 `git apply --check -v` 零偏移校验：

| 补丁文件 | 对应问题 | 涉及文件 | 适用范围与评审注意事项 |
| --- | --- | --- | --- |
| [`01-explicit-close-remote-cleanup.patch`](../scripts/remote-reliability/patches/01-explicit-close-remote-cleanup.patch) | **P0** `RR-P0-01`（`BUG-RR-01`/`SOAK-2`/64-quota 锁死） | `crates/nex-core/src/remote.rs`, `crates/nex-core/src/server.rs` | 适用于 `nex/main` (`f161352`)。显式关闭时在独立线程内执行 2s 有界 `omgd close-local` 后再杀本地 viewer 并释放 `TempDir`（不阻塞 `State` 锁）；`ServerHandle::shutdown` 保留 `Pane::stop()` detach 语义。评审重点：离线关闭场景 2s 后台清理线程并发上限 |
| [`02-confirm-close-focus-and-generation.patch`](../scripts/remote-reliability/patches/02-confirm-close-focus-and-generation.patch) | **P1** `RR-P1-07` (`BUG-UX-2`) + **P1** `RR-P1-09` (`TS-BUG-3`) + **P2** `RR-P2-02` (`TS-BUG-9`/`BUG-UX-3`) | `src/state/ui.ts`, `src/state/closing.ts`, `src/overlays/Notices.tsx` | 适用于 `nex/main` (`f161352`)。将 `dialogsOpen()/confirmClose()` 纳入 `panesCovered`（保留 `bottomPanelFocused()`/`editorOpen()`）恢复焦点；为 `confirmClose` 绑定 `serverGeneration` 与 `paneGenerations` 并在断连/重启时自动关闭弹窗；SSH 窗格标题改用可信 `paneTitle(p)`。合入后需更新相关单测期望 |
| [`03-server-disconnected-ssh-status.patch`](../scripts/remote-reliability/patches/03-server-disconnected-ssh-status.patch) | **P1** `RR-P1-08` (`TS-BUG-2`) | `ext/nex-native/src/store.rs`, `src/workspace/titles.ts` | 适用于 `nex/main` (`f161352`)。`ClientEvent::Closed` 时立即将缓存非本地窗格标为 `Disconnected` 并清 `cwd`，同时 `sshTitle()` 响应 `status().state` 显示 `"Server disconnected"`（保留 `displayName(p)` 与 `"idle"` 不影响纯单测） |
| [`04-pane-reconnect-ux-retry.patch`](../scripts/remote-reliability/patches/04-pane-reconnect-ux-retry.patch) | **P2** `RR-P2-03` (`BUG-UX-5`) | `src/workspace/Panes.tsx` | 适用于 `nex/main` (`f161352`)。在右键菜单与标题栏增加 `"Retry SSH Connection"` 按钮（遵循 `src/ui` `IconButton` + `refresh` 图标），对 `!Ready` SSH 窗格禁用远程动作并叠加 `0.25` 终端变暗提示。合入前可由产品复核 Rex 视觉一致性 |
| [`05-keep-failed-ssh-pane-open.patch`](../scripts/remote-reliability/patches/05-keep-failed-ssh-pane-open.patch) | **P1** `RR-P1-05` (`BUG-UX-4`)，兼缓解 `RR-P1-04` 与 `Event::Exited` 丢 toast 竞态 | `crates/nex-core/src/server.rs` | 适用于 `nex/main` (`f161352`)。受管 SSH 窗格在 `!Ready` 且非零退出时设 `keep_open = true`，保留 OpenSSH stderr 便于排错；不影响干净 `exit 0` 或 `Ready` 态外部 `SIGKILL` 自动关窗格。评审重点：需确认用户关闭已退出窗格时的二次确认交互 |

校验命令（只读预检，不改动工作树）：

```sh
cd /home/chengjisheng/omg-dev/worktrees/remote-reliability
for p in scripts/remote-reliability/patches/*.patch; do git apply --check -v "$p"; done
git apply --check -v scripts/remote-reliability/patches/*.patch
```

---

## 6. 已验证通过的核心不变量汇总

以下核心安全与可靠性不变量已通过 Rust、Headless TS、Python Soak 与真实 GTK4 四层实测通过：

1. **多会话与混合分屏严格隔离**：多个远端 Tab 具有独立 UUID/PID/cwd；继承分屏完整保留 host 与含空格/单引号的远端目录；`SplitLocal` 与 `NewTab` 绝不将远端路径带入本地启动目录。
2. **远端失败零本地回退**：离线、`Unknown` 非受管 `ssh`、损坏 bundle、非法 host 参数注入、`Respawn`、`ExecPane`、`AgentQuota` 与离线 Split 均严格 fail-closed，从未回退本地执行。
3. **本地/远端同名目录零混淆**：同路径独立 Git 仓库下，`ExecPane`、Git Inspector、分屏、`ListDir`、伪造 OSC 7/3008 与 Quick Input 目录历史完全隔离。
4. **断线与静默黑洞输入零回放**：所有非 `Ready` 状态及静默黑洞假 `Ready` 窗口内键入的内容均不会在重连后延迟送达或回放。
5. **代次校验与迟到响应丢弃**：`context.generation`、`serverGeneration`、UUID、`cwd` 与 `A->B->A` 焦点切换严格使旧 `PaneTarget` 失效，迟到/乱序异步结果绝不污染当前窗格或 UI。
6. **重连后会话连续性与即时可打字**：短断、长断、10 轮连续断连、45s 黑洞恢复与手动 `RetrySsh` 后，原远端 Shell PID/环境变量/cwd/scrollback 保持不变，且真实 GTK4 窗口不点击终端即可直接恢复裸键盘输入。
7. **`ExecPane` 资源与超时封顶**：超时即强杀远端进程组（验证无残留 `sleep 25`），严格执行 1 MiB 输出上限与 16 并发上限。
8. **本地 `nexd` 零真实资源泄漏**：36 轮 churn、10 轮重连与 240s 混合 soak 下，本地 `nexd` FD/线程/孤儿进程/僵尸进程/`/tmp` 目录零泄漏，内存平顶稳定。
9. **Protocol 10 ↔ Protocol 9/4–8 线级双向兼容与原子 `SubmitPaneInput` 门禁**：Protocol 10 `nex/main` 同时服务 P10 与 P9 实时连接且不伪造 `password_input`/`auto_name`；P10 客户端连模拟 P9 服务端正确降级至 P9；P4–P8 旧服务端安全降级为 `Unknown`；`Request::SubmitPaneInput` 在断连/过期代次/跨客户端/远端自动出队场景严格 fail-closed。

---

## 7. 待验证 / 代码审计风险清单（非本轮端到端实测复现）

> **重要界定**：以下条目为静态代码审计发现，或受限于当前隔离环境/前置缺陷未在本轮端到端实测中稳定触发，与第 4 节实测复现问题严格隔离。

1. **`Event::Exited` + `Model` 同批 drain 竞态可能偶发丢弃 `"SSH connection ended"` toast（代码审计，潜在 P1）**：`crates/nex-core/src/server.rs:1659-1686` 在同一锁周期连续发出 `PaneEvent::Exited` 与 `close_pane` + `flush_model`；`ext/nex-native/src/store.rs:400-406` 在 yield 前排空队列，JS 执行 `src/state/notify.ts:81-87` 时 `paneInfo(e.pane)` 可能已被移除（`sshTarget(undefined) === null`）。交叉复验显示在 `gui-ux` 真实 GTK4 运行中 toast 实际成功弹出（见截图 `03-remote-auth-error.png`），故最多属偶发竞态；合入 `05-keep-failed-ssh-pane-open.patch` 后因失败窗格保持在 `model` 中将彻底根除该竞态。
2. **`PaneCard` 卸载未反注册 `NexTerminalRef`（代码审计，P2）**：`src/workspace/Panes.tsx:297` 注册了 `registerTerminal(props.id, r)`，但组件 `cleanup` 从未调用已导入的 `unregisterTerminal`，导致 `src/state/ui.ts:89` 的 `terminals` Map 残留已卸载窗格引用。
3. **异步 `pasteClipboard()` 提前捕获 `terminalRef` 竞态（代码审计，P2）**：`src/state/commands.ts:100-108` 在 `await Clipboard.readFiles()/readText()` 之前捕获 `t = terminalRef(pointedPane())`；若等待剪贴板期间窗格关闭/切换/重启，`t.paste()` 仍指向旧数字窗格引用。
4. **`CommandPalette.tsx:344` 延迟聚焦未二次核验焦点（代码审计，P2）**：`setTimeout(() => terminalRef(pane)?.focus(), 0)` 未二次检查 `focusedPaneId() === pane`。
5. **`Attention -> RetrySsh -> Connecting` 交互式 TTY 鉴权窗口输入回放风险（前置阻塞）**：因 `RR-P1-04` 导致 Cloud 预装 `omgd` 无法进入 `Attention`，未能实测 `crates/nex-core/src/server/context.rs:374-382` 在 `Connecting` 期重新放开 `PaneInput` 后，若 OpenSSH 未实际弹出密码提示是否可能向远端 Shell 意外透传按键；需在 `omgd` revision 对齐后专项复测。
6. **80ms 轮询粒度内的极速 `cd A -> cd B -> cd A`（已知采样粒度）**：`crates/nex-core/src/server/context.rs:397` 的 `watch_viewer` 轮询周期为 80ms，快于该间隔的往返目录切换不会触发 `generation` 轮转。
7. **真实广域网复杂拓扑与 `omgd host` 故障（环境边界）**：高丢包/高抖动 WAN 链路、OpenSSH `ProxyJump` 跳板机、`ControlMaster` 复用，以及 `omgd host` 自身崩溃/OOM 后的恢复行为（隔离约束禁止终止 `omg-ssh-target` 共享 `omgd host`）。

---

## 8. 仅能在 macOS 验证的事项清单

以下能力因依赖 macOS 内核、AppKit 或签名分发机制，无法在 Cloud Linux（GTK4 + Xvfb）环境中验证，需在本地 Mac 验收阶段补齐：

1. **macOS `omgd` 打包产物与锁定版本行为**：`scripts/build-omgd.py` 构建的 macOS universal/arm64 bundle 及锁定 revision `22abe423807aa35a05a7`（重点复测 `RR-P1-04` 主机公钥失败进入 `Attention`、交互式 `RetrySsh` 与 `scripts/package-omg-macos.sh` 产物一致性）。
2. **macOS 本地进程/目录内核探测**：`crates/nex-core/src/server/context.rs:105-108`（`proc_pidinfo` `PROC_PIDVNODEPATHINFO`）与 `crates/nex-core/src/server.rs:1745`（`proc_pidpath` / `KERN_PROCARGS2`）在本地与非受管 `ssh` 切换时的准确性。
3. **macOS Unix Socket 路径上限**：`sockaddr_un` 104 字节路径限制下 `/tmp/omg-nex-*` 中继 socket 兼容性。
4. **macOS 休眠/唤醒网络恢复**：合盖休眠再唤醒（`sleep/wake`）后的 TCP 断链检测速度、自动重连退避（`RR-P1-06`）与界面状态同步。
5. **macOS Keychain / SSH Agent 与交互式认证**：`tty_authentication` 路径下 Keychain 解锁、SSH Agent 签名与交互式 passphrase 输入体验。
6. **macOS Full Disk Access 权限流**：`ListDir { pane: 0 }` 探测与 `src/overlays/Notices.tsx:120-161` 授权/重启服务端引导流程。
7. **AppKit 原生 UI/UX 与图形管线**：原生菜单栏（`src/state/appMenu.ts`、`Menu.setApplicationMenu`）、原生 `Menu.popup` 右键菜单、NSWindow 焦点/关闭重开/Dock 恢复、`trafficLightsInset`（`App.tsx:66`）、macOS IME 组合输入（`NSTextInputClient`）、Metal/CoreText 渲染、Liquid Glass 毛玻璃效果（`src/ui/dialog.tsx:41`、`Panes.tsx:206`）及 HiDPI 缩放。
