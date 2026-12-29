# OMG 远程开发运行时

`nex/remote-runtime` 的宿主协议为 **9**。Nex 管理本地 PTY、会话、标签和分屏。每个受管 SSH 窗格有独立的 omgd 查看器、relay 和远端 PTY UUID。用户切换标签或退出前端时，独立运行的 `nexd` 仍然保有这些窗格。

## 连接与分屏

1. 在命令面板选择 **Connect via OMG SSH...**，输入 OpenSSH 别名或 `user@host`。端口、证书、密钥和跳板配置由 OpenSSH 读取。只有单个目标名可以通过输入框，不能填额外选项或命令。
2. 等窗格标题显示主机和目录。按 ⌘D 或 ⇧⌘D 分屏会在同一个主机、当前已确认的目录下新建一个独立的远端 Shell。路径里的空格和单引号会保留。
3. 在远端窗格的右键菜单或命令面板选择 **Split with Local Shell**，可以在同一标签中另开本地 Shell。普通新标签也保持本地。远端路径不会传入本机的进程启动目录。
4. **Go to Directory...** 和 **Insert Path...** 在已连接的 SSH 窗格中通过 omgd 查询远端。目录补全只依赖远端的 POSIX Shell，选择后写入引用过的路径，不自动按回车。
5. 断线后等自动重连。重连期间不接收普通终端输入，也不执行命令或继承分屏。出现 `Attention` 时先核对主机公钥和登录配置，再选择 **Retry SSH Connection**。命令只重试当前 relay 的连接，不会重试先前提交的操作。

**远端前提**　目标账户需要已安装同一 `revision` 的 omgd。连接不会自动部署或升级远端，也不会改 SSH 配置。默认使用系统 `/usr/bin/ssh`。在普通 Shell 里手动运行的 `ssh` 等进程没有受管 relay，识别到后其上下文会变成 `Unknown`。需要远程工具联动时请通过命令面板建立受管连接。

## 开发和打包

在 macOS 上使用 NSH 0.11.1、Python 3.12、Xcode 工具链、Rustup 和 mise 管理的 Zig 0.17.1。完整构建包含本机 macOS、Linux x86_64 和 Linux aarch64。构建脚本会用 Rustup 准备 Linux target。只做本机实验可加 `--native-only`。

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

开发时可以直接指定运行时。每次测试使用独立的数据目录，避免连入已运行的服务。

```sh
test_root="$(mktemp -d /tmp/omg-nex.XXXXXX)"
export NEX_HOME="$test_root/nex" XDG_CONFIG_HOME="$test_root/config"
export NEX_SERVER_BIN="$PWD/crates/nexd/target/debug/nexd"
export OMG_RUNTIME_DIR="$PWD/target/omgd/session-runtime"
nsh run
```

需要固定 OpenSSH 配置时可给启动服务的环境设置绝对路径 `OMG_SSH_CONFIG`。这两个 OMG 环境变量由服务端读取。已经运行的服务不会接收后来设置的变量。也可用 `bash scripts/stage-omgd.sh` 将本机资源复制到 Cargo 输出旁，遇到不同版本时保留原目录。

```sh
scripts/package-omg-macos.sh
```

开发包默认输出到 `target/omg-macos/`。应用内的 `Contents/MacOS/nexd` 会找到 `Contents/Resources/session-runtime/`。脚本检查签名和清单后生成压缩包，不安装、不替换已有应用、不发布。重复构建传入新的输出目录。开发包使用 ad hoc 签名，正式发行签名和公证另行处理。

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
- 切换焦点只能丢弃迟到的结果，不能撤销已经在执行的写操作。未来 Git 写操作仍要确认工作树和索引状态。Quick Input 的待发送内容需要单独绑定 Pane 和连接代次，不应作为后台命令执行。
- 老版本协议 4 至 8 沿用原始帧布局，新客户端对旧服务的 Pane 标为未知。升级时先保存工作再切换服务，不要为启用新特性强制结束已有会话。

## 可重复验证

```sh
bundle="$PWD/target/omgd/session-runtime"
OMG_TEST_OMGD="$bundle/omgd" cargo test --locked --manifest-path crates/nexd/Cargo.toml --test omg_ssh -- --ignored
python3 scripts/test-omg-ssh.py "$bundle"
app="$PWD/target/omg-macos/OMG.app/Contents"
python3 scripts/test-omg-ssh.py "$app/Resources/session-runtime" --ui-server "$app/MacOS/nexd" --appkit
```

第一条测试用本地 bridge 代替 SSH，覆盖第二客户端接入。macOS 的真实 SSH 测试还会创建临时 Git 仓库，核对两个窗格重连后 `git status --porcelain=v1 -z` 输出的中文文件名和 NUL 分隔符。后两条使用真实 OpenSSH。测试程序以普通用户运行，只绑定回环端口，新建临时密钥、固定主机公钥、隔离 HOME、SSH 配置和服务。断开 TCP 代理后验证两个远端 PID、离线输入、过期命令、同名目录和本地分屏。第二轮暂时移走测试用的公钥记录，确认 SSH 拒绝连接，恢复后手动重试。UI 选项使用包内服务和 NSH 开发窗口，省略 `--appkit` 可跑无界面 UI。

在装有 Apple container 的 Mac 上，另可指定已备好的 Debian ARM64 测试镜像，需包含 OpenSSH Server、`useradd` 和 `runuser`。该模式仅把运行时与测试用的服务端密钥、公钥挂载给容器。客户端和服务端目录同名，文件系统互相独立。

```sh
python3 scripts/test-omg-ssh.py "$bundle" --linux-image omg-ssh-repro:v1
```

可选的 `--x86-sysroot DIR` 配合 `--linux-image` 在 Rosetta 下运行 x86_64 omgd，DIR 需要包含从 Debian amd64 的 libc6、libgcc-s1 解出的 `lib/x86_64-linux-gnu`。这项测试不能代替原生 x86_64 硬件验证。

验证范围截至 2026 年 12 月 29 日为独立服务存活期间的网络恢复。尚未实现跨 `nexd` 重启恢复窗格、自动安装远端运行时、将嵌套 SSH 会话转换为独立受管目标。未对个人云主机、密码登录、跳板机、生产签名和升级回退做验收。
