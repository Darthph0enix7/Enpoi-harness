---
description: "USB 棒版中继：独立设备中继、加密设备链路与 PeerClient 载体。"
kind: "package-library"
---

# @deepseek-ai/dsh-api-relay

[English](README.md) | 中文

## 概述

`dsh-api-relay` 是 USB 棒版的中继核心。它提供严格的线协议编解码与固定限制、带 owner/node 角色、一次性票据、登录、转发与心跳的独立中继服务器、带重连的出站中继客户端、使用每方向 AES-256-GCM 密钥与信用流控的签名临时 X25519 加密链路，以及供 `PeerClient` 使用的 `fetch`/WebSocket 载体函数。中继只看到设备 id、连接时间与加密帧大小。接收侧载体只把允许列表中的路径转发给显式提供的本地处理器或基础 URL。

## 目录

- [使用本包](#use-this-package)
- [中继服务器](#relay-server)
- [加密链路](#encrypted-link)
- [载体](#carrier)
- [模型体验](#model-experience)
- [已知限制与后续工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="use-this-package"></a>
## 使用本包

本包没有 Cordis 插件入口，也不导入任何 harness 服务。把中继作为独立进程启动：

```sh
dsh-relay serve --state /var/lib/dsh-relay/state.json --host 127.0.0.1 --port 8787 --relay-host relay.enpoi.vip
dsh-relay add-owner --state /var/lib/dsh-relay/state.json --device-id <id> --name <name> --public-key <base64url>
dsh-relay list --state /var/lib/dsh-relay/state.json
dsh-relay remove --state /var/lib/dsh-relay/state.json --device-id <id>
```

`serve` 接受 `--trust-proxy` 以从 `CF-Connecting-IP` 读取客户端地址；未开启时使用套接字地址。状态文件是一个以 0600 权限原子写入的 JSON 文档。owner 只能通过 `add-owner` 或 `RelayServer.addOwner` 添加；node 只能通过已登录 owner 的票据或 `device.add` 添加。

<a id="relay-server"></a>
## 中继服务器

`RelayServer` 暴露 `listen()`、`close()`、`addOwner()`、`removeDevice()` 与 `devices()`。登录使用设备 Ed25519 密钥签名 `enpoi-relay:v1:<relay host>:<challenge>:<deviceId>`。一次性票据只存 SHA-256 哈希，10 分钟后过期，只能使用一次，并把 node 绑定到发出邀请的 owner。owner 可以联系自己的 node 与其他 owner；node 只能联系邀请它的 owner；node 到 node 的流量被拒绝。移除设备会立即断开其连接；同一设备密钥的第二次连接会替换第一次。限制：每帧 1 MiB、每设备等待 8 MiB、每链路 64 条流、每分钟每地址 5 次失败登录、10 秒登录时限、每 20 秒心跳、60 秒空闲结束。日志只包含 id、时间、大小与事件码。

<a id="encrypted-link"></a>
## 加密链路

`RelayClient` 完成登录、应答心跳，并以 250 ms 起步、倍增到 30 s 的抖动退避重连。`initiateSecureLink` 与 `acceptSecureLink` 交换由 Ed25519 设备密钥签名的临时 X25519 密钥，签名覆盖双方设备 id、双方临时密钥与角色。对共享密钥与完整握手做 HKDF-SHA256，得到每方向一个 AES-256-GCM 密钥；nonce 为计数器。任何缺口、重复或校验失败都会结束链路。`SecureLink` 暴露 `open`、`onStream`、`close` 与 `closed`；`LinkStream` 暴露 `header`、`send`、`end`、`cancel` 与 `signal`。连接丢失会使所有打开的流失败，且不会重放任何内容。`LinkManager` 把中继载荷路由到链路，并按设备 id 解决同时连接。

<a id="carrier"></a>
## 载体

`createRelayCarrier` 返回供 `PeerClient` 通过 `SecureLink` 使用的 `fetch` 与 `webSocket` 函数。`attachRelayReceiver` 只把允许列表中的路径（默认 `/api/peer/`、`/api/remote.mux`、`/api/connections/pair/`）转发给显式提供的本地处理器或基础 URL。绝对 URL、其他源、`..`、编码穿越以及允许列表之外的路径都会被拒绝；逐跳、cookie、host 与转发头在双向都会被剥离。

## 模型体验

无，因为本包只传输加密字节，不注册任何提示词、模式或结果文本。

#### KV Cache 影响

无直接影响：本包不贡献请求 token，也不修改请求前缀，因此提供方缓存复用不受影响。

## 已知限制与后续工作

<a id="known-limitations-and-deferred-work"></a>

- **审批与模型共享不在范围内。** `grants.ts`、审批界面与模型代理是独立工作；本包只提供中继、链路与载体。
- **中继是汇合点，不是存储。** 它在已连接设备之间转发不透明帧，不为离线设备排队消息；对离线对端的链路尝试会失败并由调用方重试。
- **node 联系绑定到邀请它的 owner。** node 只能联系邀请它的 owner，这是对票据规则与角色表的更安全解读。
- **中继信任其配置的主机字符串。** 生产环境必须把 `relayHost` 设为公开主机名；由绑定地址推导的默认值仅用于本地测试。
- **载体缓冲一元 HTTP 响应体。** `fetch` 在返回前读取完整响应体；载体不支持流式响应。

<a id="dev-note"></a>
### 开发备注

`src/protocol.ts` 负责帧、编解码与限制；`src/server.ts` 负责中继进程与状态文件；`src/link.ts` 负责中继客户端、握手、加密链路与链路管理器；`src/carrier.ts` 负责 `PeerClient` 载体与接收侧；`src/bin.ts` 负责 CLI。测试位于 `tests/`。
