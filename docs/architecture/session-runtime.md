# OMG 原生 Session Runtime 设计提案

状态：内部实现与验收契约；`session-runtime/` 已提供多会话 daemon、SSH relay 和原生 snapshot backend。2026-11-01 的重构增加稳定 relay、自动重连、并列本地/SSH tabs，并继续完善默认本地持久会话、独立 holder 与原生会话库。验证记录见 `docs/plans/ssh-session-runtime-2026-11-01.md` 和 `docs/plans/local-session-runtime-completion-2026-11-01.md`。公开发布仍需真实 SSH、Agent 与跨平台验收。目标：保留完整 Ghostty macOS host，本地与远程共享会话模型和协议，不依赖 tmux 或嵌套终端代理 PTY。

## 源码依据

本次核查的 upstream revision：

- Termio：`dba6395a674aa63da1ac25089c2855ed7cbf3b68`
- Kero：`cd340bda44bdca98a4e82195ae7fd392dc543f73`
- Herdr App：`07ba77e87a8d809ef5a486e09e4ac44cade2c39a`
- Herdr Core：`572fdf5c82ef2de5d725b0161f1bdc2ebfe3fee0`

Termio 的 `termiod/src/session.rs` 采用独立 session actor、原始字节分发、SnapshotPending 屏障和有界 VT sidecar；`termiod/vt/src/lib.rs` 包含原生快照和 ANSI 恢复路径。`termiod/ARCHITECTURE.md` 仍有 snapshot 为 later 的旧描述，应以对应源码为准。VT crate 使用其 fork 的 libghostty Rust bindings，固定 Ghostty revision；不能假定可直接连接 OMG 当前 ABI。

Kero 的 `internal/daemon/pty_unix.go` 由 daemon 持有 PTY；`internal/daemon/session.go` 使用服务端 terminal 与每个 attachment 的 `terminal.Mirror`，通过 `Frame()` 同步。慢客户端队列满时结束 attachment，重新 attach 获取首帧。持久化 history 是新 shell 上方的历史恢复，不能等同于 daemon 重启后的原进程存活。其终端查询由服务端回答，客户端只处理特定的剪贴板请求。

Herdr 的本地窗口与远端访问复用 core、稳定 terminal address 和会话 inventory；独立 holder 持有 PTY，core 重启后重新 adopt。关闭窗口/退出 detach，显式关闭 tab/pane 才结束会话。本轮借鉴其所有权划分和原生入口，继续复用 Ghostty 的启动准备、VT 与渲染；没有引入 GPUI 或第二套终端 UI。Herdr 两个仓库使用 Apache-2.0，移植源码必须保留适用的许可证与 notices。

这些项目可以作为生命周期和同步机制的参考，不应将其数据路径混为一谈，也不承诺直接兼容协议。

## 目标结构

```text
Ghostty macOS host
  ├─ OMG SessionCoordinator / HostConnection
  └─ Ghostty Termio: OmgSession backend
       └─ 每 host/account 一条逻辑连接，多 session stream
            ├─ SSH pipes → omgd bridge → Unix socket
            └─ Unix socket（本地后台会话）
                          ↓
                 omgd
                   ├─ Session registry / attach ownership
                   ├─ Session actor → PTY → shell / agent
                   └─ authoritative terminal state / snapshots
```

SSH 子进程使用普通管道与 `ssh -T`，它不持有 Agent PTY。Bridge 仅转发协议，stdout 专供协议、stderr 专供诊断。Daemon 不绑定 SSH 生命周期。Session ID 不依赖 GUI window、pane 或连接。

默认交付远程 Linux；内部从 Unix socket 验证。Rust 是 daemon/bridge 的推荐实现语言，服务端 VT 优先复用与 OMG 同 revision 的 Ghostty 核心，通过受控 FFI 接入；这是服务端解析器复用，不是用 libghostty 重写 macOS App。首个技术验证必须确认 snapshot、跨平台构建和 ABI 成本，再冻结依赖结构。

## OMG 接入

`src/termio/backend.zig` 的 `exec` 和 fork-owned `OmgSession` backend 共用完整 Ghostty host；backend union、surface 初始化、配置/API 边界只做适配。保留原有键盘、IME、鼠标、选区、渲染路径。

`macos/Sources/Features/Terminal/SSHRecovery.swift` 为普通 system SSH 保留新 PTY/重执行命令的恢复路径；不把这条路径当作 durable session attach。既有普通本地 session 继续 Exec；新本地窗口/tab/split 默认使用 runtime，可用 `sessions.localRuntimeEnabled` 为后续新终端关闭。新本地进程由独立 holder 持有，SSH 由远端 host 的 session thread 持有；两者共享协议和 snapshot backend。Ghostty 通过原有 Exec 准备路径解析本地 argv/env/cwd/shell integration，传递首次尺寸与初始输入，但不额外创建 GUI PTY。launch 仅存内存，首次创建后释放，重连不得重放；SSH 拒绝该本地 payload。

重新打开应用时，优先接回存活的本地 holder，不改变 shell、进程或目录。系统重启后，符合恢复条件的本地会话可沿用原 UUID，但进程是新建的。目录按会话记录、该会话的 Agent 恢复目录、窗格保存的启动目录依次尝试，再回退到可用的主目录或 `/`。普通 shell 通过账户登录 shell 的直接参数启动，在准备 shell integration 前清除原配置的命令、启动目录和 SSH 前置命令，不重放初始输入。受验证的 Agent 恢复走独立描述符。

SSH handoff 保留当前 Surface、pane UUID 和本地 PTY。经过 pane capability 验证后，GUI 只返回私有连接配置；前台 helper 在原 PTY 内作为远端会话的字节流 viewer，本地 shell 等待它结束。首次输出接在本地历史之后，正常退出恢复终端模式和退出码并返回同一个本地 shell，不新增 tab。helper 自己持有 relay，GUI 退出不切断这条连接。传输失败按既有策略重连同一远端 UUID；明确的认证/配置错误回到本地 prompt。TTY 认证不强制 Askpass 窗口。设置页显式连接仍可建立独立原生远端 tab。

输入、resize、writer 和 snapshot ACK 继续受 generation 限制；断线输入不重放。重连快照恢复终端模式与程序颜色，已由权威 VT 回答的查询不再交给外层终端重复回答（覆盖 `XTVERSION`、`DA1`/`DA2`、`DECRQM`、`DSR 6n`、配色与窗口/cell 尺寸及精确分类的 OSC 颜色/`7501` 查询），`inline` 也不在 `DEC 2026` 同步输出帧或未闭合控制序列中插入 `OSC 3008` 元数据。远端创建协商 `init-size/1` 与 `remote-env/1`，直接以目标行列/像素尺寸创建 PTY，在远端部署 `xterm-ghostty` terminfo 并透传/设置终端身份与 `AGY_CLI_OSC7501=on`；SSH 传输默认启用压缩与 keepalive，并对慢读取应用 `?2026h..l` 合并窗口与 `POLLIN` 背压。借鉴的 Herdr Core viewer/relay 代码记录在 `session-runtime/THIRD-PARTY-NOTICES`，许可证随 App 打包。

私有 inline owner 记录关联远端 UUID、本地 PTY、helper PID 和 OS boot UUID；恢复 GUI 时恢复远端目录与文件上下文，split 使用远端目录，新 tab 使用原本地目录。会话库优先聚焦 inline pane；窗口已关闭时重新 attach 其本地 PTY，避免争抢远端 writer。显式关闭 pane 同时持久化本地和远端 Close。GUI detach 后，本地 PTY 内的 viewer 仍然运行，远端也仍附着于该 viewer。运行时状态使用延迟显示的紧凑浮层，不再挤压终端或触发 PTY resize；托管 SSH 不在终端内自动弹出 Agent hook 接入面板。

重点审计 surface deinit、关闭 tab、退出 App、进程退出展示和 restorable state。关闭窗口或退出 App 是 Detach；用户显式关闭 tab/pane 则持久化 CloseSession。Window 菜单和设置页均可打开原生 Session Library，按 endpoint 查询、聚焦或 attach 原 UUID，以及确认 End；只读查询不延长脱离视图后的 TTL。元数据记录 host/account 身份、session ID 和 daemon instance epoch。重连找不到远端 session（如主机重启或容器重建导致 `unknown session` / `session ended`）时，自动重连绝不静默设置 `create` 或 `recreate_if_gone`，而是由本地 relay 下发 `session_gone` 状态并在当前窗格停驻保留历史输出；仅当用户显式点击浮层“重建会话 / Recreate Session”（或在 inline `omg +ssh` 停驻提示下按 `Enter` 重建、按 `Ctrl+C` 返回本地 shell）时，才向对应本地 relay socket 发送一次性 `recreate/1`（`b'y'`，60 秒 TTL `RecreateGrant`），携带当前远端目录、终端行列/像素尺寸、主题与可选 Agent resume 描述符在原窗格内原地重建（远端 `store_exists()` 存活时自动恢复 Agent 对话，容器重建无对话存储时回退到目标目录登录 shell；inline `omg +ssh` 仅从 `0600` 私有 `active.json` 读取 `phase == "session_gone"`，OSC 3008 仅按 `connection_id` 唤醒，绝不解析不可信终端负载）。

## 协议与生命周期

- Hello 协商协议、VT snapshot schema、能力和最大帧大小。
- Create 使用 request ID / 幂等键，防止网络重试重复启动 Agent。
- List / Attach / Detach / Input / Resize / CloseSession / ClaimWriter。
- Exit / Output / Snapshot / Gap / WriterChanged / SessionGone 事件。
- 一个连接复用多个 stream；每流有界字节预算、公平发送和控制消息优先级。不可只限制消息个数。
- 会话输出序号、attachment generation、daemon epoch 各自独立；重连拒绝旧 generation 的写入。输入不盲目自动重传，避免重复执行命令。
- 单 writer、多 observer；输入和 resize 都验证 writer generation。无人连接保留最后有效尺寸，不停止读取 PTY。
- CloseSession 先在客户端持久化，再由远端持久化 UUID 关闭标记；后台重试直至远端确认。关闭是整个 pane UUID 的永久撤销，禁止后续自动 resume 或重建，因此不会因 generation 更新漏掉已经关闭的 pane。仍保留原 attached `K` 供旧版本使用，但旧 host 不支持确认时请求保持待确认。
- Linux systemd/cgroup v2 监管模式中，每 Session 一个 cgroup、仍由同一个 omgd 的线程持有 PTY。子进程在 exec 前加入 cgroup，普通 setsid/nohup/double-fork 不改变归属。退出时清理该组并检查 populated=0；daemon SIGKILL 则由 systemd KillMode=control-group 清理整个服务。macOS 或无监管能力的主机仍只有进程组清理保证。
- macOS 本地 host 通过 `gui/<uid>` launchd 任务启动（设置 `AssociatedBundleIdentifiers` 为所属 OMG 应用 Bundle）：应用内运行时由 `<App>.app/Contents/MacOS/omg +internal-runtime-host` 在不初始化 AppKit/GUI coalition 的前提下派生独立会话的 `host-local`、回报 pid 并作为其存活父进程等待退出（未打包测试二进制回退到 `omgd detach`）。因此 macOS TCC 将 `omgd` 与终端子进程统一归属给 OMG 应用本身，无需重复授权；同时 host 不在 GUI 的 coalition 中，Cmd-Q 后 App 完全退出、不再显示“在后台运行”，重新打开时连回同一个 host。`HostIdentity`（`host.meta` 与 `b'V'`）记录本地父包装器模式、PID、可执行路径及磁盘 `(st_dev, st_ino)`；当 Sparkle 或 `install-dev.sh` 原地替换 `.app`（无论 `omgd` `revision` 是否变化）导致原包装器 vnode 失效，或新版本 `omgd` 在兼容 `snapshot-revision` 下接管时，`ensure_host_mode`（及 `host-local` 在 `b'C'` 创建新会话前与轮询周期中的自检）触发本地 `b'T'` broker 退位（对不支持 `b'V'`/`b'T'` 的旧版 `host-local` 校验 `host.lock` 与参数后回退单 PID `SIGTERM`），使旧 `+internal-runtime-host` 完成 `bootout` 并退出，随后由当前磁盘上的新 `.app` 重新引导 `+internal-runtime-host` + `host-local` 并无损收编全部存活 `session-holder`（既有终端依托内核 `responsible_path` 恢复 TCC 访问，新标签页直接继承新 `.app` 完整归属）。GUI launchd 域不可用时回退到直接 `setsid` 启动。
- SSH 配置负责路由；host ID 加远端账号/daemon namespace 负责身份。克隆机器可能复制 host ID，不能替代 SSH 主机认证。

## VT 状态恢复：首要技术验证

快照必须覆盖主屏、备用屏、scrollback、光标/保存光标、属性、终端模式、tab stops、字符集、鼠标和键盘协议，以及 parser continuation。任意输出块结尾可能落在 UTF-8、CSI、OSC 或图像控制序列中间。仅保存可见 cell 不足以继续处理未来字节。

采用严格的 snapshot → live 屏障：

1. 在 session 的有序事件流内确定 N，快照代表已解析至 N 的状态，并同时建立后续订阅。
2. 原子应用 snapshot，避免与 renderer 或旧 attachment 输出竞争。
3. ACK 带 snapshot ID 和 attachment generation；仅随后播放 N 之后的输出。
4. 接收队列溢出发 Gap/中断该 attachment，并重新同步；绝不静默丢字节。
5. Resize 与输出、snapshot 在同一有序域内。连接恢复过程中的 resize 不越过屏障。

N 应定义为输出字节偏移或明确的有序事件位置，不能含糊地只用网络包编号。若 VT 解析异步落后，必须等待解析水位到达 N，不能用 PTY 已读取位置标记旧快照。

原生 snapshot 格式必须版本化、限制大小并验证输入；不直接复制内存结构。当前仓库已有 `src/terminal/snapshot/`，但完整状态覆盖、恢复到现有 surface 的线程边界及跨版本行为仍需实证。ANSI 回放不作为绕过完整状态验证的退路。

## 终端响应归属

推荐由 daemon 的 authoritative VT 回答 DA/DSR、终端能力等协议查询，以便没有 GUI 时 Agent 仍能正常工作。GUI 的同类自动响应必须被抑制，并将真实用户输入与终端自动回复分成不同来源。

剪贴板、通知等本机副作用通过独立、受限的事件处理；snapshot 回放不能重复触发 OSC 52、通知或其他历史副作用。终端对外宣告的能力取决于 daemon 与客户端共同支持的能力，不能因为 GUI 支持就无条件宣告。

Termio 的 VT sidecar 注释说明它不注册 `on_pty_write`，主要由 writer surface 回答，并有 SupportQuery 特殊路径。该策略不能直接证明无人连接时所有查询都能正确完成；本方案对此设独立验收。

## 背压与服务管理

客户端慢不能阻塞 PTY actor；VT 解析器慢则是不同问题。首版优先验证单个有序 authoritative VT 路径，测量持续输出下的吞吐、RSS 和输入延迟。若必须拆 sidecar，需定义解析积压上限及失去同步后的真实恢复办法。不能丢弃解析字节后再从已损坏的状态生成“正确快照”。对于无限输出，不承诺有限内存下永不发生生产者背压。

Unix socket 位于用户私有目录，校验 owner/peer credentials，限制帧、快照和会话配额。远程安装按 OS/arch 检测、原子落盘和版本校验，禁止在 bridge 建连时替换正在持有 PTY 的 daemon。

Linux root 账号使用 systemd 系统级临时服务；普通账号仅在用户管理器可用且已启用 linger 时使用用户临时服务。不会自动开启 linger 或请求提权；不满足条件则明确记录 process-group-only 模式。服务按 runtime directory 隔离，Delegate=yes，KillMode=control-group，Restart=no；下一次连接再启动，避免重复崩溃循环。监管模式启动失败不能偷偷降级绕过监管。未来 macOS launchd 的退出登录语义另行验证。远端 daemon 崩溃和主机重启不保证 PID 不变。本地 broker 重启通过私有控制探针核对 UUID、generation 与 capability 后收编仍存活的 holder，PID/PTY/VT 保持不变；holder 或主机丢失仍必须明确报告 Lost。

远端启动和周期维护把没有 actor 的运行中记录改为 Lost；本地先验证独立 holder，仅在没有可验证 holder 时标记 Lost。失效 socket 按所属 UUID 清理，不按会话记录中的历史 PID 发信号；adoption 探针不 attach，也不刷新 TTL。待关闭请求保存在 App Support 的 session-runtime/pending-closes.json，App 启动及运行中重试；设置页显示未确认数量。空 relay 在 30 秒无客户端后退出，host 仍按存活 actor 和既有空闲策略管理。旧版单进程远端 daemon（`remote`）保持原版本不强制重启；独立 holder 架构的本地（`host-local`）与远端（`remote-holder`）broker 在兼容 `snapshot-revision` 下支持 `b'T'` 原地退位接管并收编存活 `session-holder`（macOS 本地同时校验父级 `+internal-runtime-host` 的磁盘 `(st_dev, st_ino)` 与路径健康度）；不支持新关闭能力的旧版本仍有待确认限制。高权限进程主动迁移 cgroup、通过外部服务创建任务不在自动回收保证内。

## 退出策略

本地 `host-local` 是代理，每个存活的本地持久会话另有一个 `session-holder`。判断是否重复启动要区分进程角色和会话 UUID，不能按 `omgd` 进程总数判断。显式关闭标签或分屏时，支持撤销的会话先暂留 `sessions.closeUndoRetentionMinutes`（默认 3 分钟，设为 0 则立即关闭）；暂留项不计入可接回的后台列表。

暂留期内撤销会接回原会话。过期后再重开，按记录的目录和当前本地会话设置启动新终端，不再接回旧进程。若新标签无法加入原生标签组，保留重开记录供重试，仅关闭这次尝试新建的会话。

`sessions.keepLocalOnQuit` 与 `sessions.keepSSHOnQuit` 分别控制退出后是否保留
本应用打开的本地、SSH runtime 会话，默认均为开启，沿用既有行为。普通 PTY
无法脱离应用继续运行。关闭任一开关后，仅在用户确认退出后，按当前窗格和
checkpoint 中的 UUID 持久化关闭请求；包括停放工作区，不对共享 host 做整体终止。
远端不可达或旧 host 无法确认的请求保留到后续连接重试。单独关闭窗格/窗口的语义不变。

关闭先处理 SSH，再处理承载它的本地 shell；可复用 inline viewer 已认证的
socket，避免密码认证会话在退出时再次要求密码。每类清理最多等待两秒，
每次最多并发 16 个控制 helper，随后停止临时 helper 并执行既有 relay 清理。
未确认的请求仍然持久化。取消退出不会发送这些新请求。

对退出时已结束的 runtime，最终 checkpoint 使用新窗格 UUID 和一次性的
`runtimeCreateOnRestore` 标记，使下次“恢复会话”创建新 shell，避免附加已永久关闭
的 UUID。本地载体结束但 SSH 保留时，保存原远端 UUID，下一次直接附加原远端会话。
窗口、标签和分屏布局保留；“只恢复标签页”仍使用原来的新 shell 规则。

托管的内嵌 SSH 窗格还会独立保存远端 UUID、连接描述、最近已知的远端目录和
本机启动标识，不保存查看器的 PID 或临时 socket。本机重启后只尝试附加原远端
会话，不自动创建替代 shell；同次开机内重开应用仍校验存活的查看器。主动退出
SSH 后不再保存该目标。旧存档没有远端标识时，不根据本机目录推断目标。

本机运行数不包含上次开机的记录、已打开的窗格或待关闭项。会话总览分别标明
撤销暂留和待结束状态；退出确认按本机、SSH 和撤销暂留分别计数。单项结束
需要确认，未收到确认的请求仍通过持久队列重试。不会根据进程名或键盘空闲时间
自动结束任务。

## 实施顺序与验收

1. 原生 vertical slice：一个 session，通过 Unix socket 驱动现有 Ghostty surface；detach 后持续读取，attach 恢复完整状态；验证查询归属和 parser continuation。通过后冻结 VT 方案。
2. Runtime 协议：多 session、writer、幂等 Create、退出回收、流控、重同步、断线状态机。
3. SSH 产品交付：部署/bridge、主机身份、连接复用、持久化 session reference 和 GUI 重连。
4. 本地产品接入：复用同协议/runtime，增加本地服务管理和迁移入口。

验收矩阵：Codex/Pi/Claude 与普通 shell；GUI 退出、Mac sleep、SSH kill/反复断连后 PID 与 session ID 不变；当前 TUI 和交互正确。覆盖 alternate screen、宽字符/emoji、括号粘贴、鼠标、键盘模式、跨块 escape sequence、频繁 resize、慢 observer、大量输出、输出与 attach 竞态、无人连接时的查询响应，以及 daemon kill 后明确报告会话丢失。

原型已执行真实 PTY 断连重连、PID 保持、原生快照 continuation、无人连接查询响应和 resize 测试；GhosttyKit 与 Debug App 已编译通过。GUI backend 仅通过逐 pane 的连接描述启用，全局实验 socket 与固定主机入口已经删除。桌面视觉验收、真实 Agent 与 Linux/SSH 验收尚未完成。验证细节见 `session-runtime/README.md`。正式实现需要依据 `docs/TESTING.md` 选择相关 Zig/Swift 测试并串行执行；若改动插件 API、生命周期或 Inspector 契约，同时更新插件文档与测试。
