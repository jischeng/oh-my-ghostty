# Agent Status

为保留现有面板的数字快捷键，此插件默认关闭。在 **Settings → Plugins → Built-in** 启用 **Agent Status** 后，从命令面板选择 **Toggle Agent Status**，或在 Inspector 选择 **Agents**。**Project** 按主机和当前工作目录分组，**Host** 按主机分组。同一路径在本地和 SSH 会分别显示。点击一行会收起 Inspector 并返回对应 Session、Tab 和 Pane。

- **Waiting** 表示程序报告 Blocked，**Error** 表示异常，**Working** 表示进行中，**Done** 表示程序报告完成。等待和异常优先。只报告进度的程序也会显示。消息和进度由程序自己提供，不能据此确认进程身份。
- 已退出、脱离标签、连接未就绪或身份未知的窗格不会出现在列表中。跳转前重新核对服务代次、连接代次、主机、Session 和 Tab。原 Activity 的已读规则仍然生效。
- 面板合并终端与内置智能体的状态，依次优先显示等待、错误、工作和完成。同一窗格只显示一个来源的标题、消息和进度，选择隐藏智能体的任务会打开原会话。面板订阅已有窗格和视图状态，无需后台扫描。不会读取终端文本、执行 Git、查询供应商或保存活动内容。关闭面板或在 **Settings → Plugins → Built-in** 停用此项即解除订阅。**Show Activity** 和 **Quota** 独立可用。

在 Cloud 开发容器验证时，仅使用隔离的 SSH 目标。

```sh
omg-dev test-headless tests/agent-status.test.tsx tests/activity.test.tsx tests/builtin-extensions.test.tsx
omg-dev isolated-ssh test-gui scripts/cloud/agent-status.test.tsx
```
