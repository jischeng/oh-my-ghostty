# OMG 远程开发运行时

OMG 1.0.0-alpha.2 使用宿主协议 **11**，新增[受管 SSH 端口转发](port-forwarding.md)，保留协议 10 的窗格模型和协议 9 的远程运行时。Nex 管理本地 PTY、会话、标签和分屏。每个受管 SSH 窗格有独立的 omgd 查看器、relay 和远端 PTY UUID。用户切换标签或退出前端时，独立运行的 `nexd` 仍然保有这些窗格。

## 连接与分屏

1. 在命令面板选择 **Connect via OMG SSH...**，输入 OpenSSH 别名或 `user@host`。端口、证书、密钥和跳板配置由 OpenSSH 读取。只有单个目标名可以通过输入框，不能填额外选项或命令。
2. 等窗格标题显示主机和目录。按 ⌘D 或 ⇧⌘D 分屏会在同一个主机、当前已确认的目录下新建一个独立的远端 Shell。路径里的空格和单引号会保留。
3. 在远端窗格的右键菜单或命令面板选择 **Split with Local Shell**，可以在同一标签中另开本地 Shell。普通新标签也保持本地。远端路径不会传入本机的进程启动目录。
4. **Go to Directory...** 和 **Insert Path...** 在已连接的 SSH 窗格中通过 omgd 查询远端。目录补全只依赖远端的 POSIX Shell，选择后写入引用过的路径，不自动按回车。
5. 断线后等自动重连。重连期间不接收普通终端输入，也不执行命令或继承分屏。出现 `Attention` 时先核对主机公钥和登录配置，再选择 **Retry SSH Connection**。命令只重试当前 relay 的连接，不会重试先前提交的操作。

### 主动关闭、断线和退出

- 主动关闭受管窗格、标签或会话时，服务端立即停止接收对应窗格的输入并更新布局。负责每个查看器的线程用其私有 relay 发送一次指定远端 PTY UUID 的关闭请求。其他窗格可以继续工作。命令行手动运行的普通 SSH 不受此机制管理。
- 远端返回 `pending` 说明已记录关闭意图，进程仍可在宽限期内退出。默认宽限期为 5 秒。`closed` 表示已结束。曾经连通的查看器最多等待 45 秒让原 relay 收到回执，首次连接和服务停止时等待时间缩短。长时间离线或 relay 不可用时，远端进程仍可能保留至其过期时间。不要根据本地标签消失判断远端进程已结束。
- 网络断开、退出前端和停止 `nexd` 都不会单独触发远端关闭。重连期间可以在窗格右键菜单选择 **Retry SSH Connection**。如果首次连接失败并退出，保留原窗格和错误输出，便于核对登录配置和主机密钥。
- 关闭确认显示受管主机。确认期间若服务器连接、窗格代次或即将关闭的窗格集合发生变化，旧确认失效。取消后回到原来的输入区域。

**远端前提**　目标账户需要已安装同一 `revision` 的 omgd。连接不会自动部署或升级远端，也不会改 SSH 配置。默认使用系统 `/usr/bin/ssh`。在普通 Shell 里手动运行的 `ssh` 等进程没有受管 relay，识别到后其上下文会变成 `Unknown`。需要远程工具联动时请通过命令面板建立受管连接。

## 开发和打包

在 macOS 上使用 NSH 0.12.0、Python 3.12、Xcode 工具链、Rustup 和 mise 管理的 Zig 0.17.1。完整构建包含本机 macOS、Linux x86_64 和 Linux aarch64。构建脚本会用 Rustup 准备 Linux target。只做本机实验可加 `--native-only`。

```sh
python3 scripts/build-omgd.py
python3 scripts/build-omgd.py --verify target/omgd/session-runtime
cargo build --locked --manifest-path crates/nexd/Cargo.toml
```

脚本从锁定的 Git 对象 `e74d541d4800d96e361f69d3b6178b7daba0296d` 导出构建所需的源码，核验归档摘要，在临时目录编译 omgd 和匹配的 libghostty-vt。无需安装 OMG 0.x，也无需切换、修改或保留它的工作树。浅克隆缺对象时可以从自己的 OMG 仓库取回这一提交，或从有该对象的机器导出源码后再构建。

```sh
python3 scripts/build-omgd.py --export-source /tmp/omgd-source.tar
python3 scripts/build-omgd.py --source-tar /tmp/omgd-source.tar --output target/omgd-rebuild
```

构建目录内有独立的 `session-runtime/`、压缩包和 SHA-256 校验文件。版本号 `22abe423807aa35a05a7` 与快照版本 `7abe5365444c63ee8df6` 分别由原始构建脚本计算，并与固定值比对。更换来源时必须核对 ABI 和快照兼容性。Nex 渲染器使用的 VT 库与 omgd 的库分进程加载。

交互试用时只隔离 OMG 服务和插件目录，保留用户的 Shell 配置。Fish 通过 `$XDG_CONFIG_HOME/fish/config.fish` 加载 Starship 等初始化命令。把 `XDG_CONFIG_HOME` 指到空目录会让所有新窗格跳过日常配置。自动化测试仍按 [Cloud 指南](CLOUD_DEVELOPMENT.md) 隔离整个配置目录。

```sh
test_root="$(mktemp -d /tmp/omg-nex.XXXXXX)"
NEX_HOME="$test_root/nex" OMG_CONFIG_DIR="$test_root/config" \
  NEX_SERVER_BIN="$PWD/crates/nexd/target/debug/nexd" \
  OMG_RUNTIME_DIR="$PWD/target/omgd/session-runtime" nsh run
```

需要固定 OpenSSH 配置时可给启动服务的环境设置绝对路径 `OMG_SSH_CONFIG`。这两个 OMG 环境变量由服务端读取。已经运行的服务不会接收后来设置的变量。也可用 `bash scripts/stage-omgd.sh` 将本机资源复制到 Cargo 输出旁，遇到不同版本时保留原目录。

```sh
scripts/package-omg-macos.sh
scripts/run-omg-macos.sh target/omg-macos/OMG.app
```

试用脚本默认复用 `~/Library/Application Support/omg-nex-dev/preview` 的服务和插件，界面偏好仍按开发版 Bundle ID 共享。可用 `OMG_PREVIEW_HOME="$(mktemp -d /tmp/omg-preview.XXXXXX)" scripts/run-omg-macos.sh` 启动全新的服务，保留已有会话。普通打开应用沿用开发版默认目录。

开发包默认输出到 `target/omg-macos/`。应用内的 `Contents/MacOS/nexd` 会找到 `Contents/Resources/session-runtime/`。脚本检查签名和清单后生成压缩包，不安装、不替换已有应用、不发布。重复构建传入新的输出目录。开发包使用 ad hoc 签名，正式发行签名和公证另行处理。

## 管理 SSH 主机

在 **Settings → Remote Hosts → OMG SSH** 中搜索明确的 OpenSSH 别名，或输入单个别名、主机名、`user@host`。用图钉收藏，点 **Connect** 在当前 Session 新建受管标签。已有 HTTP(S) 地址单独管理。命令面板 **Connect via OMG SSH...** 也可以选收藏、最近使用和配置文件里的别名。输入完整目标后第一行按原样连接，Escape 取消。只有受管窗格就绪并获得焦点后才记录最近使用，最多十个，可用 **Clear recent** 清空。

发现过程只读取应用启动环境中 `OMG_SSH_CONFIG` 指定的绝对路径或默认的 `~/.ssh/config`。读取上限为 1 MiB 和 1,024 个别名。只列主文件里符合连接入口规则的明确 Host 项，忽略通配符、否定项、Include 与 Match 条件，不调用 `ssh -G`。应用只在自己的设置里记录收藏和最近使用。点击连接后由原有 OpenSSH 路径处理用户信任的配置和跳板。外部服务和应用的启动环境可能不同。

**App omgd** 显示应用包内的 revision。受管 SSH 窗格就绪时，**Check version** 通过该窗格已有的 relay 检查远端默认版本目录中是否存在对应 revision 的可执行文件。该检查不能证明正在运行的二进制内容相同。断线或切换目标会隐藏旧结果。未连接时不探测远端，应用不安装或更新 omgd。

Cloud 验收用 `omg-dev exec bash scripts/cloud/test-ssh-hosts.sh`。它使用临时配置和隔离 SSH 目标，覆盖正确连接、版本诊断、缺少配置和运行时拒绝。

## 接入 Git、Files 和 Quick Input

[协议定义](../crates/nex-core/src/proto.rs) 和 [前端类型](../src/nex/types.ts) 对应。身份由服务端建立，终端标题、OSC 7、OSC 3008 或路径是否也在本机存在都不能指定 SSH 目标。

| 字段 | 使用约定 |
| --- | --- |
| `PaneInfo.id` | 当前 Nex 服务内的窗格 ID。跨服务连接还要区分 `status().generation` |
| `context.location` | `"Local"`、`{ Ssh: { host, session } }` 或 `"Unknown"`。host 是用户选择的 SSH 目标，session 为远端 PTY UUID。不同别名不主动合并 |
| `cwd` | 本地优先读取 PTY 程序的系统目录。远端只用私有记录里 omgd 报告的绝对路径。该路径是最近一次确认的值，目录变化到界面刷新之间有采样延迟。未知时不能执行 |
| `context.state` | `Connecting`、`Ready`、`Reconnecting`、`Attention`、`SessionGone`、`Disconnected`、`Unknown`。只有 `Ready` 且目录有效时才产生目标 |
| `context.generation` | 目录、状态、实际连接代次改变时更新的不透明字符串。旧值失效，不能转成 JS 数字或持久化当主机 ID |
| `pid`、`program` | 本机 PTY 对应的进程信息。SSH 窗格里显示的 PID 属于本地查看器，不能用它操作远端进程 |
| `password_input` | 本地从 PTY 的 termios 识别规范模式无回显，受管 SSH 读取 omgd 私有连接记录的 `passwordInput`。OSC 7501 的 `kind=auth` 可以额外锁定输入。缺失或未知时禁止 Quick Input 投递 |
| `foreground_pid` | 本地前台进程组组长。受管 SSH 目前不提供远端进程组，返回空值 |
| `program_status` | 仅包含顶层 OSC 7501 明确给出的 `app` 和 `title`，不以活动消息补全。仅供展示，不能证明进程身份 |
| `SessionInfo.auto_name` | 仅服务端生成的默认名为真。用户创建时指定名称或手动重命名后为假，即便名称恰好与默认名相同 |

随焦点变化的只读请求用 [focusedPaneTarget](../src/nex/client.ts) 取一次目标，将同一对象交给 [runPaneCommand](../src/nex/actions.ts)。

```ts
const target = focusedPaneTarget();
if (!target) return;
const result = await runPaneCommand(target, ["git", "status", "--porcelain=v1", "-z"], 10_000);
if (!result) return;
// result.code 是退出码，stdout 和 stderr 是两份独立的字节数组。
```

- 目录、连接、服务或焦点变化后，旧请求返回 `null`。当前目标的传输错误抛出异常。非零程序退出码仍以 `code` 返回。调用方不得把失败转换成本地重试。不要在多个步骤间重取当前焦点来继续上一条请求。
- 任务按服务端的 Pane ID 和代次锁定。服务在执行前、回复前核对目标，在等待期间允许继续操作终端。远端走该窗格的 `omgd exec-local`，独立于交互 PTY。参数逐项传递，远端协议需要的 Shell 引用在服务端完成。
- 每个服务最多同时运行 16 条命令。每次最多 512 项参数、32 KiB 参数文本、合计 1 MiB 输出，超时范围为 1 至 30,000 毫秒。非交互命令的环境来自本地服务或远端 host，不继承用户交互 Shell 里的临时变量、alias 和函数。
- 切换焦点只能丢弃迟到的结果，不能撤销已经在执行的写操作。未来 Git 写操作仍要确认工作树和索引状态。
- 协议 4 至 9 保持原有帧布局。协议 9 有可信目标，可用 Git 查询。协议 4 至 8 的目标一律视为未知。旧服务缺少交互输入保护与名称来源，禁用 Quick Input 投递并尊重现有 Session 名称。升级时先保存工作再切换服务，不要强制结束已有会话。

### Quick Input 的交互式投递

手动发送使用 [submitPaneInput](../src/nex/actions.ts) 并传入同一次捕获的 `PaneTarget`。请求 `SubmitPaneInput` 直接投递到[原窗格的 PTY 写入队列](../crates/nex-core/src/server/submission.rs)，与键盘和终端回复串行。一次提交内发送粘贴内容和一个 Return。不会启动新进程、调用 `ExecPane` 或回退到 `sendText`。诊断网络跟踪保留方法名、窗格、字节数与耗时，忽略输入正文和可能回显正文的错误详情。

- 服务端在接收请求和实际写入时校验客户端、订阅、活动标签、焦点、连接代次、目录和密码标记。远端还核对 omgd 私有记录中的连接与目录。长文本分块写入，每块前再次验证目标并检查 PTY 是否可写。前台程序持续两秒没有释放写入空间时中止剩余内容，已写入的前缀可能仍留在终端。
- 上限为 1 MiB UTF-8。前端统一 CRLF 为 LF。仅在终端开启 bracketed paste 时允许 LF 和 Tab。其余控制字符均拒绝，包括单独的 CR、ESC 和 C1。未开启 bracketed paste 时仅手动发送短单行，Linux 最多 4095 字节，其他受支持平台最多 1023 字节。
- 自动出队还要提供入队时绑定的 Agent 程序名与前台进程组。服务端要求当前为 Done、启用 bracketed paste，且操作系统报告的前台进程组和可执行文件名仍匹配。远端或进程身份无法核验时保留手动出队。Shell 行编辑器也会关闭回显，原始模式下应用自绘的密码框仍需程序主动报告认证状态。
- `sent` 表示本机已写入交互 PTY，远端应用是否处理仍以终端反馈为准。网络中断前已写入的字节无法撤销。遇到失败、断线或回复丢失不要自动重试，也不要补发回车。

## 可重复验证

Cloud 在工作树中运行以下测试。最后一条使用[独立代理](../crates/nexd/tests/ssh_support/proxy.py)只切断本次测试的 SSH 流。它核对远端中文多行与密码锁、离线本地分屏、恢复前后的 Shell PID、过期代次和未重放输入，固定连接隔离环境 `omg-ssh-test`。

```sh
omg-dev test-rust nex-core -- quick_input submission:: protocol_
omg-dev test-rust nex-native stats::tests
omg-dev ssh-omgd-e2e
omg-dev test-rust nexd --test quick_input_ssh -- --ignored
```

以下测试核对关闭范围、断线期间的请求和远端回收。压测在测试清理前按本次 UUID 统计，连续 66 次主动关闭覆盖 64 个活跃会话名额的边界。

```sh
omg-dev test-rust nexd --test remote_reliability_lifecycle -- lifecycle_close_pane lifecycle_tab_and_session
omg-dev test-rust nexd --test remote_reliability_faults -- fault_pane_switch_and_close_during_reconnect
omg-dev test-headless tests/closing.test.tsx tests/remote-reliability-lifecycle.test.tsx
omg-dev exec cargo build --manifest-path crates/nexd/Cargo.toml
omg-dev exec env -u LD_LIBRARY_PATH python3 -B scripts/remote-reliability/bench_churn.py --close-pane-cycles 66 --clean-exit-cycles 4 --midflight-cycles 2
```

Cloud 的测试运行时为 `f5befa0053a96cb10078`。macOS 构建使用另一锁定版本，还需验证其私有密码标记、原生终端的回显探测、前台进程识别、中文输入法选词与实际 SSH 重连。以下为本机独立打包和回环验证命令。

```sh
bundle="$PWD/target/omgd/session-runtime"
OMG_TEST_OMGD="$bundle/omgd" cargo test --locked --manifest-path crates/nexd/Cargo.toml --test omg_ssh -- --ignored
python3 scripts/test-omg-ssh.py "$bundle"
app="$PWD/target/omg-macos/OMG.app/Contents"
python3 scripts/test-omg-ssh.py "$app/Resources/session-runtime" --ui-server "$app/MacOS/nexd" --appkit
```

其中 `omg_ssh` 测试用本地 bridge 代替 SSH，覆盖第二客户端接入。macOS 的真实 SSH 测试还会创建临时 Git 仓库，核对两个窗格重连后 `git status --porcelain=v1 -z` 输出的中文文件名和 NUL 分隔符。后两条使用真实 OpenSSH。测试程序以普通用户运行，只绑定回环端口，新建临时密钥、固定主机公钥、隔离 HOME、SSH 配置和服务。断开 TCP 代理后验证两个远端 PID、离线输入、过期命令、同名目录和本地分屏。第二轮暂时移走测试用的公钥记录，确认 SSH 拒绝连接，恢复后手动重试。UI 选项使用包内服务和 NSH 开发窗口，省略 `--appkit` 可跑无界面 UI。

在装有 Apple container 的 Mac 上，另可指定已备好的 Debian ARM64 测试镜像，需包含 OpenSSH Server、`useradd` 和 `runuser`。该模式仅把运行时与测试用的服务端密钥、公钥挂载给容器。客户端和服务端目录同名，文件系统互相独立。

```sh
python3 scripts/test-omg-ssh.py "$bundle" --linux-image omg-ssh-repro:v1
```

可选的 `--x86-sysroot DIR` 配合 `--linux-image` 在 Rosetta 下运行 x86_64 omgd，DIR 需要包含从 Debian amd64 的 libc6、libgcc-s1 解出的 `lib/x86_64-linux-gnu`。这项测试不能代替原生 x86_64 硬件验证。

[本地服务重启恢复](ssh-recovery.md)会按原主机和远端 PTY UUID 重新挂接已确认的受管 SSH 窗格。尚未实现自动安装远端运行时或将嵌套 SSH 会话转换为独立受管目标。未对个人云主机、密码登录、跳板机、生产签名和升级回退做验收。
