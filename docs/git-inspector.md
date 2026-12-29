# Git Inspector

点击右上角的侧栏按钮或按 **⌘⇧B** 打开或收起上次使用的面板。Windows 和 Linux 使用 **Ctrl+Shift+B**。用 **Settings → Plugins → Built-in** 启停面板。

- 顶部胶囊默认按 **Git、Files、Quota** 排列。拖动调整顺序，按 Esc 或拖出标签区取消。右键可以左右移动或恢复默认顺序。键盘焦点在标签上时，按 Ctrl+Shift+← 或 Ctrl+Shift+→ 调整位置。
- 在 **Settings → Shortcuts → Right Sidebar** 选择一次修饰键。默认用 ⌥ 或 Alt 加数字，按启用面板的可见顺序切换，再按一次收起。选择 Off 可关闭数字切换。已有命令占用的组合会在这里提示，避免抢占终端标签页的快捷键。
- 从 View 菜单或命令面板选择 **Toggle Git Inspector** 也可打开 Git。macOS 用 ⌘⌥G，其他平台用 Ctrl+Alt+G。面板只在有可信执行目标时查询仓库。

- **Changes** 将改动按暂存、未暂存、未跟踪和冲突分组。同一文件有两组变更时，分别打开查看。行号对应删除前或添加后的文件。
- **History** 从本次刷新时的 HEAD 取最近 40 条记录。点一条提交查看 Diff，合并提交与第一父提交比较。未创建首个提交时历史为空。
- 用左上角返回按钮回到列表。分支行右侧可以刷新当前列表或当前 Diff。按展开按钮可在主区域查看[只读 Diff](../src/extensions/code-viewer/README.md)。Auto 在编辑区小于 840 pt 时使用单栏，也可以手动选 Split 或 Unified。Escape 先关闭查找，再关闭预览。回到窗口或收到当前终端的命令完成或活动事件后，列表会重新查询。正在阅读的 Diff 只手动刷新。
- 在同一面板中选择 **Files** 可以浏览当前窗格的目录并打开[文件预览](../src/extensions/files/README.md)。macOS 用 ⌘⌥F，其他平台用 Ctrl+Alt+F。
- 从左边缘拖动调宽，双击恢复默认。窗口较窄时面板覆盖在终端上。关闭面板恢复键盘焦点。**Settings → Plugins → Built-in → Git Inspector** 可停用整个功能。
- 目前只读。没有暂存、提交、分支切换或历史分页。依赖目标机上的 Git。单次输出超过宿主限制会显示错误。普通手打 SSH 无法提供受管远端身份，请使用 **Connect via OMG SSH...**。

## 模块边界

[面板宿主](../src/inspector/Inspector.tsx) 管理宽度、遮盖布局和挂载，[Git 入口](../src/inspector/git.tsx) 绑定 [协议 9 及以上](remote-runtime.md) 的当前目标。每个查询链共用一次捕获的目标。失去目标后清空面板，关闭或切换时废弃迟到的结果。无应用级轮询、额外终端或 SSH 连接。

[Git 界面](../src/extensions/git/GitInspector.tsx) 是编译进应用的可信扩展。它接收按 Pane 绑定的执行接口和打开只读编辑区的回调。这里的模块隔离不提供安全沙箱，也没有验证外部动态扩展包。[内置扩展表](../src/extensions/builtins.tsx) 登记面板选择和启用条件。

[数据读取](../src/extensions/git/repository.ts) 使用参数数组、NUL 分隔的文件名和字面路径匹配。工作树根目录由目标主机上的 Git 返回。历史和 Diff 固定到提交哈希，文件变更按索引或工作树分别查询。[状态控制](../src/extensions/git/model.ts) 区分目录变化和面板内选择变化。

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
