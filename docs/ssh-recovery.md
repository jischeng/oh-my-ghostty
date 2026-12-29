# 受管 SSH 窗格的重启恢复

OMG 在 Unix 上重新启动本地会话服务 `nexd` 时，会尝试接回同一数据目录中已确认的受管 SSH 窗格。远端 `omgd` 仍需保有原来的 PTY。重开图形窗口、SSH 网络重连和重启本地服务是三种不同的情况。

| 操作 | 预期结果 |
| --- | --- |
| 退出窗口，独立服务继续运行 | 窗口重新连接同一服务，沿用现有窗格 |
| 断网后恢复 | 原查看器自动重连。旧的命令和输入不重放 |
| 服务退出后重开，或意外终止后重开 | 按最近一次已落盘的布局，用原主机别名和 PTY UUID 重新挂接。远端返回当前屏幕和工作目录 |
| 主动关闭窗格、标签或 Session | 从恢复清单中移除相应窗格。再次启动不能把它们找回来 |
| 远端会话已过期或已结束 | 报告会话结束，拒绝旧输入和自动重建。关闭该窗格后可显式新建连接 |
| 启动时缺少本地运行时 | 保存未能打开的记录，下次服务启动时重试。不会从远端路径启动本地进程 |

## 保存范围

只有发布本地连接端点的服务使用 `NEX_HOME/recovery/ssh-workspace.json`。未设置 `NEX_HOME` 时使用应用数据目录。清单由单个服务写入，目录权限为 0700，文件权限为 0600。写入先在同一目录生成临时文件，再同步并原子替换。连续布局变化可合并，突然断电可能丢失最后一次尚未保存的调整。

清单保存 Session 和 Tab 的顺序、名称、选中项、分屏比例、焦点、缩放、静音、浮动与隐藏窗格，以及各受管 SSH 窗格的显示名、主机和 UUID。混合分屏只保留受管 SSH 部分。不会重放本地程序、普通终端手输的 SSH 或嵌套 SSH。不会保存屏幕文本、命令、环境变量、当前目录、SSH 凭据、连接令牌或套接字。用户设置的显示名与主机名会以明文保存在本地。

恢复仍使用当前服务的 OpenSSH 配置、主机校验和匹配版本的运行时。不会自动安装远端程序，也不会自动启动原 PTY 的替代进程。每次重新挂接都会重新分配控制通道与连接代次。收到可信的就绪状态前，恢复窗格的输入保持关闭。损坏、权限不符或版本未知的文件不会被加载或覆盖。清单限制为 1 MiB、128 个远端窗格和 24 层分屏。无法提交新清单时，写入器会尝试把旧记录移到 `ssh-workspace.previous`，避免误恢复已关闭的窗格。

## Quick Input

草稿、历史和队列由 Quick Input 原有的本地 Storage 单独保管，沿用敏感内容过滤、容量和历史保留设置。仅相同主机与远端 UUID 能找回对应内容。先检查目标，再点 **Confirm Queue**，然后逐条手动发送。确认本身不会发送任何输入。已中断的提交可能已经到达终端，应先检查远端效果。

## Cloud 验收

在独立工作树、预置测试容器中执行以下命令。多主机用例以两条私有代理连接同一隔离目标，验证别名隔离和单条链路不可达时的恢复。不会切断共享网络。

```sh
omg-dev test-rust nex-core --lib server::recovery::tests
omg-dev test-rust nexd --test remote_reliability_lifecycle restart -- --test-threads=1
omg-dev test-rust nexd --test ssh_recovery -- --test-threads=1
omg-dev test-headless tests/ssh-recovery-input.test.ts
omg-dev exec cargo build --manifest-path crates/nexd/Cargo.toml
omg-dev exec python3 -B scripts/cloud/test-recovery.py
```

GTK4 用例从真实窗口写入草稿与队列，重启专用服务，核对原 Shell、确认前零投递和确认后的发送。截图在 `.nsh/recovery/`。该测试不涵盖 Mac 休眠、交互式密钥解锁、真实广域网或远端主机重启。
