# 受管 SSH 端口转发

从 **Connect via OMG SSH** 连接受管主机，选中可用的 SSH 窗格，在命令面板选择 **Forward SSH Port**。也可以打开 **Settings → Remote Hosts → Port Forwarding**。

1. 在 **Remote port** 填写远端主机上服务的 TCP 端口，例如 3000。
2. **Local port** 留空时由系统分配可用端口。也可以填写 1024 到 65535 之间的端口。
3. 点 **Forward**。列表显示本机地址与远端端口。用 **Copy** 复制地址，按服务需要自行加上 http 或其他协议。
4. **Refresh** 更新连接数量和失败次数。**Stop** 释放该端口及活动连接。

## 作用范围

- 仅支持 Unix 会话服务上的 IPv4 回环地址。监听端位于运行 `nexd` 的电脑。每次本机客户端连接时，OpenSSH 通过该窗格已核验的主机别名与服务器 SSH 配置，把字节流转发到远端主机的 `127.0.0.1`。不会启动远端 Shell 或转到本机同名服务。不会自动打开浏览器。
- **Listening** 表示本地端口正在监听。远端服务是否可达，要在客户端实际连接后确认。OpenSSH 必须能以非交互方式完成认证、通过严格主机公钥检查，服务端也须允许 TCP 转发。
- 只有创建转发的应用连接能查看或移除该窗格的转发。在设置页切换或隐藏窗格时继续运行。关闭对应窗格、断开 SSH、应用连接关闭或服务重启后停止，不自动重建。
- 单个会话服务最多同时监听 16 个端口。每个监听端口最多服务 8 个并发流。每条流使用独立的 OpenSSH 标准输入输出通道，不使用现有的连接共享套接字。
- 不写用户 SSH 配置，不存储转发记录，不在局域网公开端口。同一台电脑上的其他程序仍可以连接本地监听地址。

## 协议与验收

协议 11 在请求枚举末尾追加 `PortForward`，回复追加 `PortForwards`。模型格式保持协议 10。旧服务协商到协议 4 至 10 时，应用不会向它发送转发请求。更新正在运行的会话服务后才能使用此功能。

```sh
omg-dev test-rust nexd --test ssh_forwarding
omg-dev test-rust nexd --test remote_reliability_safety protocol
omg-dev test-headless tests/ssh-forwarding.test.ts tests/remote-hosts.test.tsx
omg-dev test-gui scripts/cloud/port-forwarding.test.tsx
```

上述 SSH 测试只使用隔离的 `omg-ssh-test`。测试会创建仅绑定远端回环的临时回显服务，核对短消息、二进制响应、重复端口、客户端隔离、断线、关闭和重连。共享测试主机繁忙时使用 Cloud 的 `isolated-ssh` 测试工具。
