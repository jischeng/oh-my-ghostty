# Git Inspector

点击右上角的侧栏按钮或按 **⌘⇧B**，打开或收起上次使用的面板。Windows 和 Linux 使用 **Ctrl+Shift+B**。在 **Settings → Interface → Right sidebar** 调整面板顺序、启停面板或恢复默认顺序。面板开关与 **Plugins → Built-in** 同步。

默认顺序为 **Git、Files、Quota**。macOS 上 **⌥1、⌥2、⌥3** 对应从左到右启用的面板，再按一次收起当前面板。自定义快捷键优先。Omarchy 把 Option 用作 Super 时，数字键仍然切换标签。原来的 **⌘⌥G** 和 **⌘⌥U** 可直接切换 Git 和 Quota。

也可以从 View 菜单或命令面板选择 **Toggle Git Inspector**。Windows 和 Linux 的快捷键为 **Ctrl+Alt+G**。面板只在有可信执行目标时查询仓库。

- **Changes** 将改动按暂存、未暂存、未跟踪和冲突分组。同一文件有两组变更时，分别打开查看。行号对应删除前或添加后的文件。
- **History** 从本次刷新时的 HEAD 取最近 40 条记录。相邻同日的提交共用日期，保留 Git 返回顺序。细线连接当前日期下的提交，不表示分支拓扑。点一条提交查看 Diff，合并提交与第一父提交比较。未创建首个提交时历史为空。
- 用左上角返回按钮回到列表。变更与历史分别保留滚动位置，更换目标时重置。分支行右侧可以刷新当前列表或当前 Diff。按展开按钮可在主区域查看[只读 Diff](../src/extensions/code-viewer/README.md)。Auto 在编辑区小于 840 pt 时使用单栏，也可以手动选 Split 或 Unified。Escape 先关闭查找，再关闭预览。回到窗口或收到当前终端的命令完成或活动事件后，列表会重新查询。正在阅读的 Diff 只手动刷新。
- 在同一面板中选择 **Files** 可以浏览当前窗格的目录并打开[文件预览](../src/extensions/files/README.md)。macOS 用 ⌘⌥F，其他平台用 Ctrl+Alt+F。
- 从左边缘拖动调宽，双击恢复默认的 348 点。窗口较窄时面板覆盖在终端上。终端查找会临时露出下方内容，退出查找后回到原面板。关闭面板恢复键盘焦点。**Settings → Plugins → Built-in → Git Inspector** 可停用整个功能。
- 目前只读。没有暂存、提交、分支切换或历史分页。依赖目标机上的 Git。单次输出超过宿主限制会显示错误。普通手打 SSH 无法提供受管远端身份，请使用 **Connect via OMG SSH...**。

## 模块边界

[面板宿主](../src/inspector/Inspector.tsx) 管理宽度、遮盖布局和挂载。导航、主机、刷新、分组和拖动手柄来自[共享 NSH 组件](../src/ui/inspector.tsx)。[Git 入口](../src/inspector/git.tsx) 绑定 [协议 9 及以上](remote-runtime.md) 的当前目标。每个查询链共用一次捕获的目标。失去目标后清空面板，关闭或切换时废弃迟到的结果。无应用级轮询、额外终端或 SSH 连接。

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
