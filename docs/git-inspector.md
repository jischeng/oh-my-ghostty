# Git Inspector

通过侧栏底部或标签栏的分支图标、View 菜单或命令面板中的 **Toggle Git Inspector** 打开。快捷键为 macOS 的 ⌘⌥G 和其他平台的 Ctrl+Alt+G。面板只在有可信执行目标时查询仓库。

- **Changes** 将改动按暂存、未暂存、未跟踪和冲突分组。同一文件有两组变更时，分别打开查看。行号对应删除前或添加后的文件。
- **History** 从本次刷新时的 HEAD 取最近 40 条记录。点一条提交查看 Diff，合并提交与第一父提交比较。未创建首个提交时历史为空。
- 用左上角返回按钮回到列表。右上角刷新当前列表或当前 Diff。回到窗口或收到当前终端的命令完成或活动事件后，列表会重新查询。正在阅读的 Diff 只手动刷新。
- 从左边缘拖动调宽，双击恢复默认。窗口较窄时面板覆盖在终端上。关闭面板恢复键盘焦点。**Settings → Plugins → Built-in → Git Inspector** 可停用整个功能。
- 目前只读。没有暂存、提交、分支切换或历史分页。依赖目标机上的 Git。单次输出超过宿主限制会显示错误。普通手打 SSH 无法提供受管远端身份，请使用 **Connect via OMG SSH...**。

## 模块边界

[面板宿主](../src/inspector/Inspector.tsx) 管理宽度、遮盖布局和挂载，[Git 入口](../src/inspector/git.tsx) 绑定 [协议 9](remote-runtime.md) 的当前目标。每个查询链共用一次捕获的目标。失去目标后清空面板，关闭或切换时废弃迟到的结果。无应用级轮询、额外终端或 SSH 连接。

[Git 界面](../src/extensions/git/GitInspector.tsx) 是编译进应用的可信扩展。它接收执行接口和关闭回调。这里的模块隔离不提供安全沙箱，也没有验证外部动态扩展包。宿主允许其他模块提供面板内容，后续接入时要明确面板选择、停用和焦点的归属。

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
