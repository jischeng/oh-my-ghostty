# Git Inspector

点击右上角的侧栏按钮或按 **⌘⇧B** 打开或收起上次使用的面板。Windows 和 Linux 使用 **Ctrl+Shift+B**。用 **Settings → Plugins → Built-in** 启停面板。

- 顶部胶囊默认按 **Git、Files、Quota** 排列。拖动调整顺序，按 Esc 或拖出标签区取消。右键可以左右移动或恢复默认顺序。键盘焦点在标签上时，按 Ctrl+Shift+← 或 Ctrl+Shift+→ 调整位置。
- 在 **Settings → Shortcuts → Right Sidebar** 选择一次修饰键。默认用 ⌥ 或 Alt 加数字，按启用面板的可见顺序切换，再按一次收起。选择 Off 可关闭数字切换。已有命令占用的组合会在这里提示，避免抢占终端标签页的快捷键。
- 从 View 菜单或命令面板选择 **Toggle Git Inspector** 也可打开 Git。macOS 用 ⌘⌥G，其他平台用 Ctrl+Alt+G。面板只在有可信执行目标时查询仓库。

- **Changes** 将改动按暂存、未暂存、未跟踪和冲突分组。同一文件有两组变更时，分别打开查看。行号对应删除前或添加后的文件。
- **History** 从本次刷新时的 HEAD 取最近 40 条记录。相邻同日的提交共用日期，保留 Git 返回顺序。细线连接当前日期下的提交，不表示分支拓扑。点一条提交查看 Diff，合并提交与第一父提交比较。未创建首个提交时历史为空。
- 用左上角返回按钮回到列表。变更与历史分别保留滚动位置，更换目标时重置。分支行右侧可以刷新当前列表或当前 Diff。按展开按钮可在主区域查看[只读 Diff](../src/extensions/code-viewer/README.md)。Auto 在编辑区小于 840 pt 时使用单栏，也可以手动选 Split 或 Unified。Escape 先关闭查找，再关闭预览。回到窗口或收到当前终端的命令完成或活动事件后，列表会重新查询。正在阅读的 Diff 只手动刷新。
- 在同一面板中选择 **Files** 可以浏览当前窗格的目录并打开[文件预览](../src/extensions/files/README.md)。macOS 用 ⌘⌥F，其他平台用 Ctrl+Alt+F。
- 从左边缘拖动调宽，双击恢复默认的 348 点。窗口较窄时面板覆盖在终端上。终端查找会临时露出下方内容，退出查找后回到原面板。关闭面板恢复键盘焦点。**Settings → Plugins → Built-in → Git Inspector** 可停用整个功能。
- 在文件 Diff 下方用 **Stage file** 暂存单个文件，或在 Staged 组用 **Unstage file** 取消暂存。支持文本改动时可按 @@ 行号范围选择 **Stage hunk**。二进制、删除、权限变化等不支持按块暂存。目录、冲突、重命名等复杂改动请用终端。
- 在 Changes 列表底部用 **Commit** 查看暂存数量和目标，输入消息后再点 **Commit**。只提交索引里的内容。**Amend** 会读取上一次提交的信息并显示将被替换的提交 ID，确认后改写该提交。**Cancel** 不操作仓库。请仅在信任的仓库操作，Git 原有的过滤器、钩子与签名配置仍然生效。
- 写入依赖目标主机的 Python 3.9+ 和 Git 2.31+，通过现有 Pane 执行通道运行内置脚本，不部署文件。缺少依赖时保留只读查看。单次输出超过宿主限制会显示错误。普通手打 SSH 无法提供受管远端身份，请使用 **Connect via OMG SSH...**。

## 模块边界

[面板宿主](../src/inspector/Inspector.tsx) 管理宽度、遮盖布局和挂载。导航、主机、刷新、分组和拖动手柄来自[共享 NSH 组件](../src/ui/inspector.tsx)。[Git 入口](../src/inspector/git.tsx) 绑定 [协议 9 及以上](remote-runtime.md) 的当前目标。每个查询链共用一次捕获的目标。失去目标后清空面板，关闭或切换时废弃迟到的结果。无应用级轮询、额外终端或 SSH 连接。

[Git 界面](../src/extensions/git/GitInspector.tsx) 是编译进应用的可信扩展。它接收按 Pane 绑定的执行接口和打开只读编辑区的回调。这里的模块隔离不提供安全沙箱，也没有验证外部动态扩展包。[内置扩展表](../src/extensions/builtins.tsx) 登记面板选择和启用条件。

[数据读取](../src/extensions/git/repository.ts) 使用参数数组、NUL 分隔的文件名和字面路径匹配。工作树根目录由目标主机上的 Git 返回。历史和 Diff 固定到提交哈希，文件变更按索引或工作树分别查询。[状态控制](../src/extensions/git/model.ts) 区分目录变化和面板内选择变化。

## 写入边界

[写入模型](../src/extensions/git/actions.ts) 只接受当前列表或预览对应的操作。切换 Pane、SSH 会话、目录、服务端连接后废弃旧操作。原生宿主在发送前复核当前模型，服务端用既有 ExecPane 复核执行代次及实际连接，不新增协议变体。目标端 [Git helper](../ext/nex-native/src/git_action.py) 核对工作树与 Git 目录的设备号和 inode、HEAD 分支及对象、索引内容和状态记录。单文件操作还校验预览过的差异与当前文件。索引改动先写临时副本，在真实 index.lock 保护下再次复核和替换，保留工作区原文。提交使用 git commit 和私有索引。

已发送的写入无法靠切换窗格撤销。若断线、超时或进程异常导致结果不明，不会自动重试。先刷新状态、查看历史并检查原仓库。若强制中止打断 Git 或钩子，可能留下锁文件或临时索引，需核对现场后再处理。显示的保护无法约束绕过 Git 锁直接修改文件的程序。

## 验证

在仓库根目录按顺序运行，使用 NSH 0.11.1、Bun 和 Git。常规测试使用独立目录。真实 Git 测试新建一次性仓库，覆盖子目录、中文和特殊路径、重命名、二进制文件、暂存及未暂存的 Diff、首次提交和分离 HEAD。

```sh
nsh check
for suite in tests/git-repository.test.ts tests/git-inspector.test.tsx tests/pane-context.test.ts
do
  root="$(mktemp -d /tmp/omg-git.XXXXXX)"
  NEX_HOME="$root/nex" XDG_CONFIG_HOME="$root/config" NEX_NO_DAEMON=1 NEX_SHELL=/bin/sh nsh test "$suite"
done
bun scripts/test-git-inspector.ts --ui
```

真实 OpenSSH 回环测试使用 [运行时构建说明](remote-runtime.md) 生成的 macOS 运行时、独立的 nexd 和临时密钥。测试在一次性远端目录初始化仓库，读取分支和未跟踪文件的 Diff，然后显式新建本地分屏，核对远端内容已清空。该测试不连接个人开发机。

```sh
cargo build --locked --manifest-path crates/nexd/Cargo.toml
python3 scripts/test-omg-ssh.py target/omgd/session-runtime \
  --ui-server crates/nexd/target/debug/nexd --git-inspector
```

Cloud 专项验收只使用两端的一次性仓库和私有代理。在工作树执行以下命令。

```sh
omg-dev exec python3 tests/git/actions.py
omg-dev exec python3 tests/git/actions.py --ssh
omg-dev test-headless tests/git-actions.test.ts tests/git-repository.test.ts tests/git-inspector.test.tsx tests/pane-context.test.ts
omg-dev exec bash scripts/cloud/test-git-actions.sh
```

## AI 提交草稿

在 **Settings → Plugins → Built-in** 启用 AI Rename，配置模型与服务地址，并按需允许外部请求。Git 使用该服务的受限请求接口，不能读取密钥。可以关闭自动生成标题，同时保留手动生成提交草稿的能力。

1. 暂存要提交的改动，在 Git 中点 **Commit**。只有新提交的输入框为空时，才显示 **Preview AI draft…**。Amend 和手写草稿不会被替换。
2. 预览页显示目的地址、模型和将发送的暂存区摘录。最多选取 8 个文件、每个最多 24 行、合计 6000 UTF-8 字节。跳过未暂存、未跟踪、重命名、二进制和常见敏感文件，过滤疑似凭据和个人路径。过滤不能识别所有秘密，发送前请检查摘录。
3. **Dismiss** 撤销预览。只有点 **Send excerpt** 后才会把摘录和固定生成指令发给选定服务，可能计费。使用 SSH 时，摘录来自当前受管远端的索引，模型请求从应用所在电脑发出。不会发送终端内容、Quick Input 或提交框里的手写内容。
4. 应用只把返回的单行主题填入提交框。检查、编辑后再点 **Commit** 完成提交。切换窗格、索引变化、修改模型或键入内容都会阻止旧结果覆盖当前输入。

验收使用一次性仓库与模拟服务，不需要厂商密钥。

```sh
omg-dev test-headless tests/git-commit-draft.test.ts tests/git-commit-draft-app.test.tsx tests/git-actions.test.ts
omg-dev test-gui scripts/cloud/git-commit-draft.test.tsx
```
