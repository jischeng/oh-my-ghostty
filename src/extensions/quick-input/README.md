# Quick Input

用主窗口的键盘图标打开底部原生多行输入框。发送前看左下角的程序名或 SSH 主机以及 Pane 编号。点图钉可在发送、入队和切换标签时保持输入框打开。未固定时，跨标签会收起输入框，同一标签内切换分屏会换成对应草稿。

| 操作 | macOS | Linux |
| --- | --- | --- |
| 显示或隐藏 | ⇧⌘E | Ctrl+Alt+E |
| 搜索历史 | ⇧⌘H | Ctrl+Shift+H |
| 在输入框中发送 | ⌘Enter | Ctrl+Enter |
| 在输入框中入队 | ⌥⌘Enter | Ctrl+Alt+Enter |
| 换行 | Enter | Enter |
| 回到终端，保留草稿 | Escape | Escape |

在 Settings → Plugins → Built-in 的 Quick Input 齿轮里可改用 Enter 发送，Shift+Enter 换行。Settings → Shortcuts 可以改打开输入框和历史的快捷键。复制、粘贴、全选交给当前有焦点的控件。输入法有候选文字时不触发发送、入队或历史方向键操作。拖动输入区上边缘调整高度，双击恢复自动高度。

输入框有焦点时，点图钉、切换队列或刷新右栏后可以接着写。用 Escape 取消会话切换、活动筛选、命令面板和终端查找，会回到同一窗格的草稿。执行命令、选择其他窗格或关闭输入区后不自动回到旧草稿。

## 草稿、历史与队列

- 草稿和 FIFO 队列跟随 Pane。本地以服务进程、启动时刻和窗格 ID 区分，SSH 使用主机和远端 PTY UUID。断网期间可保留草稿，不能提交。连接、服务或目录代次变化会暂停已有队列，核对目标后才能确认。重新打开应用恢复的队列同样默认暂停。切换回原窗格不会触发发送。
- [服务重启并恢复 SSH 窗格](../../../docs/ssh-recovery.md)后，原主机与 PTY UUID 对应的草稿、历史和待发项沿用原存储。待发项保持暂停。核对目标并点击 **Confirm Queue** 后才能逐条发送，确认操作本身不发送内容。
- 展开 Queue 后可排序、编辑、移除或逐条发送。默认手动发送。开启 **Send the next queued message** 后，只有已绑定且能通过系统校验的本地前台 Agent 报告完成，才会在当前窗格发送队首一条消息。每个完成事件最多消费一条。普通 Shell、无法验证前台进程的解释器和 SSH 窗格使用手动队列。
- 历史列表跟随方向键选中的条目滚动。**Clear All…** 会先确认，清除范围包括其他窗格和被筛选隐藏的历史，保留草稿与排队消息。
- 历史默认只查当前 Pane。可以显式切换到 Tab、全局或同主机同目录共享。搜索后选择 Append / Replace，只写回草稿。上、下方向键在多行文本边界连续按两次进入历史浏览。默认保留 7 天，每个 Pane 最多 50 条，共 1000 条。历史、队列和草稿使用本应用本地 Storage。检测到的密钥、认证输入和未验证的文本不写入历史或持久化。过滤只能识别已知模式，请使用终端本身输入密码。
- 旧服务可继续运行已有会话。只有协议 10 且目标可核验时允许 Quick Input 投递。无回显密码提示、程序报告的认证提示、已退出进程和未受管 SSH 都会阻止发送。若目标程序未启用 bracketed paste，限短单行，避免把多行拆成多次执行。

## 实现与验证

[宿主入口](integration.tsx) 连接 Nex 的 `model`、`status`、`focusedPaneTarget` 和 `onPaneEvent`。[适配器](hostAdapter.ts) 仅调用 [submitPaneInput](../../nex/actions.ts)。服务端对写入前后的边界和限制见[交互投递协议](../../../docs/remote-runtime.md#quick-input-的交互式投递)。输入不会经由 `ExecPane`、新 Shell、焦点重定向或延迟补回车。成功表示本机 PTY 接受字节。若写入中途失败，先检查原终端，应用不会自动重试。

[控制器](controller.ts) 维护草稿、队列、历史、事件去重和活动请求。停用时取消订阅与计时器，未确认的发送保留为暂停状态。重新启用不会清掉当前应用中的草稿。[持久化](persistence.ts) 负责版本校验、暂停恢复、敏感过滤和延迟写入。

在 Cloud 独立工作树中运行。最后两条启动 GTK4 + Xvfb，分别验证本地 Agent 队列和受管 SSH 的断线重连，只影响本次测试的私有连接。

```sh
omg-dev test-headless tests/quick-input-core.test.ts tests/quick-input-safety.test.ts tests/quick-input-ui.test.tsx
omg-dev test-headless tests/builtin-extensions.test.tsx tests/dialog-focus.test.tsx tests/overlay-panels.test.tsx
omg-dev test-rust nex-core -- quick_input submission::
omg-dev test-rust nexd --test quick_input_ssh -- --ignored
omg-dev exec bash scripts/cloud/test-extensions.sh --local
omg-dev exec bash scripts/cloud/test-extensions.sh
```
