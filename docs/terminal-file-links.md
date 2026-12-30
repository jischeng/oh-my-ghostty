# 在终端中打开文件

点击终端输出中的文件路径，在当前工作区的 CodeViewer 里只读查看。应用程序接管鼠标时，按住 Command（macOS）或 Ctrl 再点击。拖动选择和普通网页链接保留原有操作。终端设置中选择 **Never Open** 会同时停用文件点击。

| 终端中的文本 | 行为 |
| --- | --- |
| `src/main.rs:42:7` | 从点击窗格的目录打开，定位第 42 行，列号不传给阅读器 |
| `../文档/说明.md#L12` | 从同一主机读取上级目录中的文件，定位第 12 行 |
| `"目录/带 空格.ts":18` | 保留引号里的空格，定位第 18 行 |
| `./a\ b.txt` | 把转义空格作为文件名的一部分 |
| `/tmp/log.txt` | 在来源窗格的主机上使用绝对路径 |
| `file:///tmp/a%20b.txt#L9` | 根据链接设置确认后在应用内打开，不交给桌面的 URL 处理器 |

路径检测针对 POSIX 终端输出。多个文件在一行时，带空格的文件名请使用引号或转义空格。相对路径使用点击时最近确认的工作目录。文件不存在、读取失败或目标无法确认时不会到另一台机器重试。

原生层只传出点击的引用、行号和来源标识。切换 Pane、工作目录、服务连接或 SSH 附着代次后，旧预览失效。**Escape** 关闭阅读器后，键盘回到原终端。SSH 上的 `~/` 只通过当前受管连接查询，无法确认时不使用本机 HOME。

## Cloud 验收

```sh
omg-dev test-rust nex-native terminal::
omg-dev test-headless tests/terminal-file-links.test.ts tests/terminal-files.test.tsx tests/code-viewer-code.test.tsx
omg-dev exec bash scripts/cloud/test-file-links.sh
```

GTK4 测试在开发容器和 `omg-ssh-test` 创建同名不同内容的临时文件。覆盖本地与远端、非焦点分屏、仅本地存在的路径、行号、断线、恢复、键盘焦点以及链接偏好。断流只中断该测试自己的 ProxyCommand。
