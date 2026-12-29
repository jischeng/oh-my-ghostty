# OMG 1.x 开发路线

2026 年 12 月 29 日建立 `nex/main`，首个稳定版目标为 **OMG 1.0.0**。
源码标识为 `1.0.0-alpha.1`。沿用 OMG 的 1024 像素应用图标。开发 Bundle ID 为 `com.jischeng.omg.nex.dev`，避免和 0.x、OMG Dev、原版 Nex 冲突。默认数据目录和插件目录名为 `omg-nex-dev`。显式的 `NEX_HOME` 和 `NEX_SERVER_BIN` 会覆盖默认路径，请给测试使用单独的目录和二进制。上游更新与统计已停用。仓库内的上游安装脚本仍指向 Nex。

## 分支与来源

| 引用 | 用途 |
| --- | --- |
| `main` | OMG 0.x。迁移参考点为 `e74d541d4800d96e361f69d3b6178b7daba0296d`，保留原有发布历史 |
| `nex/main` | OMG 1.x 集成分支，直接从 [huacnlee/nex](https://github.com/huacnlee/nex/commit/a25a96fc0ac45b112dfb47d28723cacdcb1fc1c0) 的 `a25a96fc0ac45b112dfb47d28723cacdcb1fc1c0` 起步 |
| `nex/<topic>` | 从 `nex/main` 切出，完成后以 `nex/main` 为评审目标。首批建议用 `nex/git-inspector` 和 `nex/remote-runtime` |

两条产品线没有共同祖先。保留 Nex 历史便于比较上游变化。按需提取旧版实现和测试，记录来源并保留适用的许可声明。将来切换默认分支时保留 0.x 历史，避免强推或合并两套无关的目录树。

本地用 `nex-upstream` 只读跟踪 `huacnlee/nex` 的 `main`。在已配置该远端的工作树中检查上游变化：

```sh
git fetch --no-tags nex-upstream
git log --left-right --oneline nex/main...nex-upstream/main
```

## 远程终端原型

macOS 开发时使用 NSH 0.11.1，先构建本分支的 `nexd`，再从可信的 0.x 安装包提取本地运行时。默认来源是已安装的 OMG，也可以向脚本传入完整的 `session-runtime` 目录。脚本只写入被 Git 忽略的构建目录，保留已有的不同版本。

```sh
cargo build --locked --manifest-path crates/nexd/Cargo.toml
bash scripts/stage-omgd.sh
OMG_TEST_OMGD="$PWD/crates/nexd/target/Resources/session-runtime/omgd" \
  cargo test --locked --manifest-path crates/nexd/Cargo.toml --test omg_ssh -- --ignored
```

在隔离的 macOS 测试环境中启动应用，使用命令面板的 **Connect via OMG SSH...**，输入一个 SSH 配置别名或 `user@host`。端口、密钥和跳板机沿用 OpenSSH 配置。开发时可以通过绝对路径 `OMG_RUNTIME_DIR` 指定受信任的本地运行时。切换路径应重新启动独立测试服务，以免复用已有进程的环境。

- 使用现有 Session 的 `NewTab` 命令，启动 `nexd omg-ssh` 及 `omgd handoff`。Session、Tab、分屏和本地 PTY 归 Nex 管理。远端 PTY 与连接恢复由 OMG 运行时负责。
- 远端必须已有与本地 `revision` 匹配的运行时。首次接入禁用自动部署。每个远程标签有自己的连接进程。
- 集成测试走私有本地通道，包含中断和重新连接、第二个客户端接回画面以及远端进程退出。实际 SSH 登录、远端分屏继承、远程 Git 上下文、跨服务重启恢复和打包分发仍待验证或实现。

## 最先验证的两件事

1. **Git 操作像内置功能一样自然。** 在工作区右侧提供独立 Inspector，复用 Nex 的控件、主题和快捷键。用真实仓库验证状态、历史和 Diff。切换目录和分屏后显示正确的仓库，丢弃过期请求。开关面板保持分屏比例和输入焦点，禁用插件后恢复普通终端布局。
2. **本地和远程能在一个标签页共存。** 保留 Nex 的标签、分屏、本地 PTY 和终端视图，验证远程 Pane 接入 OMG 的 `omgd` 和 SSH relay。核对断线重连后的进程、目录、快照、尺寸和输入归属，避免重放断线输入或重复输出。两个主机存在同名路径时，Git 读写必须绑定目标主机与仓库，断线时禁止回落到本地执行。

宿主管理面板位置、生命周期、键盘焦点和连接身份。可信插件负责界面与命令，通过宿主提供的接口访问 Rust 服务。先用 Git 验证 NSH 扩展的可行性，再确定哪些接口值得复用。

| 阶段 | 计划范围 |
| --- | --- |
| P0 | 最小插件宿主、本地与远程 Git Inspector、Diff、SSH 会话恢复、Quick Input 草稿、队列与历史 |
| P1 | 文件浏览、Agent 状态与历史、额度、AI 命名和提交信息 |
| P2 | Workspace 分组与切换、Markdown、轻量编辑、端口转发、移动端兼容性评估 |

Workspace 组织 Nex Session。左右栏宽度随窗口保存，面板显示偏好随 Workspace 保存，草稿与队列随 Pane 保存。

## 开发与发布

- 上游构建命令见 [CONTRIBUTING.md](../CONTRIBUTING.md#commands)。按顺序运行检查和测试。无界面测试分别隔离 `NEX_HOME` 与 `XDG_CONFIG_HOME`，使用 `NEX_NO_DAEMON=1`。真实断线测试需要另起隔离服务。
- 安装开发版本前，先隔离应用标识、数据目录、插件配置、套接字、更新和统计服务。仅替换 OMG Dev，保护现有 OMG、Nex 及运行中的会话。
- 1.0 发布前验证正常启动、签名连续性、安装包、更新签名、0.x 升级与回退，以及真实 SSH 开发。保留 Nex 的 [LICENSE](../LICENSE) 和 [第三方声明](../THIRD_PARTY_NOTICES.md)，复核拟分发资源。
- 版本按 `1.0.0-alpha.N`、`1.0.0-beta.N`、`1.0.0-rc.N`、`1.0.0` 推进。Git 标签使用 `omg-v` 前缀，例如 `omg-v1.0.0`，避开历史 Ghostty 标签。现有 Nex 发布和网站部署作业仅供上游仓库使用。
