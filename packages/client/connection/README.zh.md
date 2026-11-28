---
description: "Web GUI 的浏览器与 Host 之间的协议层：Remote RPC、带重连的事件流投递、精确 Fetch 路由、/api HTTP 桥与浏览器信任栅栏。"
kind: "package-reference"
---

# @deepseek-ai/dsh-client-connection

[English](README.md) | 中文

## 概述

本包承载浏览器到 Host 的 Remote 调用、精确 Fetch 响应与 connection generation。Client 插件挂载 `ctx.connection`，其中包含当前页面的 loopback 状态、通用 RPC、当前 generation 及其 Host 信息、可观察的恢复状态、立即重连命令，以及单一 generation source 的注册点。source 报告 ready 后 generation 才可见；source 结束、失败、被撤回或显式 stop 都会清空它，再由 `ConnectionController` 执行重试策略。

## 目录

- [使用本包](#use-this-package)
- [浏览器认证与请求信任](#browser-authentication-and-request-trust)
- [Connection generation](#connection-generation)
- [模型体验](#model-experience)
- [已知限制与暂缓事项](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="use-this-package"></a>
## 使用本包

`./client` 导入在 Node 中选择独立的 `lib/client.node.js` ESM bundle，在浏览器中选择 `lib/client.browser.js` loader factory。Web Host 仍以逻辑 URL `/plugins/.../client.js` 提供浏览器导出。非页面 Cordis 树应导入 Client 入口；独立的包根入口是 Host 入口。

静态桌面页面可以通过 `__DSH_TRANSPORT__.streamBaseUrl` 提供其所拥有 Host 的 HTTP origin。Gateway 将该 origin 用于 WebSocket，HTTP 传输仍独立选择。桌面载体负责认证；仅设置 origin 不会授予访问权限。

一元 RPC 请求使用 JSON。Host handler 可以返回已经从 JSON 兼容结果值中分离的字节附件，每个附件标明其相对于结果的路径。Connection 将这些值写为 multipart 部分。JSON `metadata` 部分包含带 `null` 占位值的 RPC 响应信封，以及记录各路径、codec 和部分标识符的附件表。路径使用字符串键与数字数组下标，不保留任何业务字段名。Client 校验信封、`rpcId`、附件表和各部分，再将每个字节值恢复为以 `ArrayBuffer` 为底层缓冲区的视图。没有附件的结果（包括 base64 字符串）与失败仍使用 JSON。逻辑 RPC 载体直接返回解码后的原生值。Connection 不识别二进制字段，也不依赖 Typert；拥有结果协议的 handler 在返回前执行按类型或按运行时值的投影。不支持二进制参数、事件和二进制流式结果。

浏览器通过 HTTP POST 执行 Remote 一元调用；API Gateway 自己拥有 `/api/remote.mux` WebSocket 及其逻辑流。由 shell 持有的组合通过 `connection.rpc.open` 提供等价的 Remote 流（包括流的上行），不打开 WebSocket。浏览器插件读取页面 transport、同步的恢复设置与 location，再委托 `installConnection(ctx, options)`。持有自身载体的组合可以直接调用同一个安装函数；整机客户端测试档就是这一消费者。非页面载体通过 `ClientTransportHooks.createWebSocket` 使用与 HTTP 相同的认证 Cookie，并提供 `streamBaseUrl`；`ConnectionHandle.openWebSocket()` 根据该 base 解析 Mux 路径，再调用所选工厂。每次调用都会创建一个归所属 Context 的服务，因此同一 realm 中的多棵 Client 树可以使用不同载体。Host half 始终提供与载体无关的 RPC 注册表和精确 `GET`/`HEAD`/`POST` 路由注册表。存在 Web 载体时，它还持有唯一 `/api` route、Fetch bridge 与 Host/Origin 校验，并委托 ConnectionAuthentication 验证凭据；由 shell 持有的载体则直接分派共享 Fetch handler。每条精确路由会在 bridge 读取任何字节前声明缓冲或流式请求体处理方式。Typert Gateway 认领生成的 Remote endpoint，功能包注册 Session 日志下载、原始文件上传等非 JSON 响应，未认领的请求返回 404。Loopback hostname 判定只供浏览器侧当前页面状态使用，留在包内。浏览器原始请求体传输由 [`dsh-client-file-upload`](../file-upload/README.zh.md) 提供。

-----

<a id="browser-authentication-and-request-trust"></a>
## 浏览器认证与请求信任

每个 Host RPC 方法与 WebSocket 流都要求认证 Peer。独立的 [`dsh-host-authentication-token`](../../host/authentication-token/README.zh.md) 插件拥有默认 Token 验证、Cookie 交换与签名入口 URL 贡献；启动发布归 WebApp。Connection 通过同步 `webserver/authorize` 集中提供来源与凭据决策；WebServer 执行匹配路由的 `auth` 并直接传入选定 Peer。`frontend-static` 声明 index 认证访问及资源匿名访问。匿名路由免凭据验证，但仍经过活动 Connection 的来源检查。

Host Connection 插件将同包的 `ConnectionAuthentication` 挂载为独立嵌套服务 `connection.authentication`。插件注入 `connection.authentication`，通过 `ctx.connection.authentication.register(provider)` 注册 `AuthenticationProvider` 对象。验证器同步返回已有且存活的 `PeerScope` 或 `undefined`。`connection.authentication.authenticate(request)` 返回 `PeerAdmission`，按注册顺序采用首个成功结果；此方法只验证凭据，不处理 HTTP 响应或来源策略。异常仍允许后续 Provider 成功；全部失败时，有异常返回503，普通拒绝返回401。注册归调用插件，Peer 归创建者。请求不含页面/API purpose；Token v2 Cookie 可认证两者，principal 与 RemoteAccess 决定操作权限。

Token 插件拥有既有 `client-connection/browser-session` 凭据记录、Cookie 签名、authority 绑定、有效期与 TLS 属性。它的 `cookieMaxAgeDays` 配置默认为30，在激活时加载签名密钥。Provider 注册表归 ConnectionAuthentication，Token 与 Cookie 算法保留在各自 Provider 内部。凭据协议与撤销规则由各注册实现负责，参见[默认 Token 实现](../../host/authentication-token/README.zh.md)。

HTTPS cookie 名称与签名 audience 包含 `https:` scheme，因此即使 hostname 和 port 相同，HTTP cookie 也无法通过 TLS 监听器的认证。默认端口按监听器的 scheme 归一化。既有 HTTP cookie audience 保持不变。

对匹配到的 `anonymous` 与 `required` WebServer 路由，Connection 在凭据验证前执行 `src/api-request-trust.ts`。`Host` 必须为回环、等于监听器绑定 IP 字面量（端口不限），或匹配 `trustedHosts`：`host:port` 精确匹配，无端口条目接受任意端口。Host 与配置条目按监听器 scheme 做 WHATWG 默认端口归一化，不采信转发头或 `Origin`。附带 HTTP(S) `Origin` 必须指向同一 authority；按该 Origin 的 scheme 解析 Host，以支持 HTTPS 代理转发到 HTTP 上游；拒绝 `sec-fetch-site: cross-site`。畸形配置 authority 使插件加载失败。`allowsRemoteAuthorities` 表示 `trustedHosts` 是否允许非回环 authority；接受绑定 IP 不改变该列表。这些检查防御 DNS rebinding 与跨站请求，不建立身份。来源拒绝即使在匿名资源或登录路由也返回403；来源可信但未认证访问受保护路由返回401。不支持 `dsh web --host 0.0.0.0`。决策记录：[浏览器请求信任](../../../.agents/notes/implemented/architecture/2026-07-28-api-browser-trust-boundary.zh.md)与[浏览器令牌认证](../../../.agents/notes/implemented/architecture/2026-08-24-browser-token-authentication.zh.md)。

每个认证请求代表一个 `PeerScope`：`principal` 指明调用方，`interactions` 决定转发事件参与，`signal` 在作用域结束时中止。`ctx.connection.browserPeer` 保留给可信进程内调用方；网络 handler 使用 WebServer 选定的 Peer，不重复准入。直接 `ctx.connection.admit(request)` 为其他适配器保留来源与凭据检查。`createPeer({ principal, interactions? })` 在调用 Context 中创建 Peer；interactions 默认 `answer`。Connection 不维护 Peer 查询表或 Socket 认领；各 Provider 保存自己的 Peer。创建者作用域或 `dispose()` 可释放 Peer。`fetch(request, peer)` 与 HTTP bridge 显式接收 Peer；精确路由要求 owner，方法级判断归 [`dsh-api-remote-access`](../../api/remote-access/README.zh.md)。

Token 插件拥有供 API 调用方使用的 `GET /connect?token=...&interactions=answer|none`：验证 Token 后通过 Connection 创建 API Peer，返回302、Mux 目标地址和签名 API Cookie。API 连接默认 `none`，非法或重复声明返回 400。HTTP 可先于 WebSocket 建立。Token 的 `webserver/upgrade` 监听器在路由准入后拥有 API Socket 认领：重复关联返回409，关闭时在释放 Peer 前同步撤销 Cookie，之后使用它的 HTTP 被拒绝。其他 Provider 的 Peer 委派后续处理，不应用 Token 的单 Socket 策略。已受理 unary 调用保留请求级取消，但 Peer 释放后 `invocation.peer.ctx` 不再接受新的 effect 注册。API 调用方将 Cookie 与浏览器存储分开；两者使用相同的 authority 专属 Cookie 名称。

通过认证的共享 HTTP 请求在传输请求体之前经过 `connection/request` waterfall。监听器可以拒绝新请求，或等待 `next()` 直到响应完成；释放所属 fiber 会移除准入行为。Desktop 使用此扩展点，在已批准的安装期间锁住新的 API 工作，而不取消已接纳的工作。客户端断开会中止处理函数的信号；桥接器停止写入 socket，并排空剩余响应块。WebSocket 流仍由 API Gateway 负责。

<a id="connection-generation"></a>
## Connection generation

未显式指定时，`installConnection` 将页面的 `interactions` 解析为 `answer`，非页面调用方解析为 `none`。只有回答型 Client 把内部 `$events` 逻辑流注册为唯一 generation source，与有无 `$on` 订阅无关。Host 在 API Remotes source factory 同步挂好所有增量 listener 后，先发送唯一 `{ type: 'ready', clientId, host: { home } }` 项，再发送事件。`ConnectionController` 仅在收到该 ready 项后发布 generation 并调用 `onConnected`，因此 baseline 不会跑在增量 listener 前面。

`$events` 结束、Remote 流报错、收到非 ready 首项或畸形事件项，都会使当前 generation 失效。默认情况下，挂起的握手在 3 秒后记录 Host 响应缓慢告警，在 15 秒后记录就绪超时并中止，包含等待物理 socket 的时间。取消后，source 必须停止投递、释放资源并结束，替换 source 才能启动；已取消 source 迟到的 ready 不能发布 generation。浏览器报告网络可用时，Controller 发布 `connecting`，并在 500ms、1s、2s、4s、8s 与 10s 上限内采用 50%–100% 抖动重试，达到终档后继续尝试直到恢复。每次重试都要求 Gateway 替换一次物理 WebSocket，再重开 `$events`。 忽略取消的源会被围栏隔离直到其落定，已取消源的迟到 readiness 也无法发布 generation。

`ctx.connection.reconnect()` 会中断活动工作、重置序列，并立即开始 retry 1。浏览器 `offline` 与 `online` 事件簇按 `networkDebounceMs`（默认 1 秒）防抖，因此一次接口抖动不会反复中断工作或推进重试阶梯；恢复在线后沿用现有阶梯，而不是重置。`navigator.onLine` 只是提示而非证明：它报告离线时观察到的唤醒会保留为待处理请求，而不是被丢弃；下一次 `online` 事件会请求一次合并后的恢复，即使防抖后的可用状态从未变化（即休眠/唤醒时未收到离线转换的情况）；其事件时间会与最近一次唤醒恢复比较，因此属于同一事件簇的迟到 `online` 不会替换刚建立的 generation。真实的离线到在线转换仍通过 `setNetworkAvailable` 重启循环，不会追加第二次重连。可见的 `visibilitychange`、Page Lifecycle `resume` 或 `pageshow`（包括 bfcache 恢复）会按唤醒事件簇合并为一次与陈旧程度匹配的防抖重连；在首次连接结果产生之前、连接为 `connected` 且最近 `wakeStaleThresholdMs`（默认 30 秒）内收到过帧时，或握手开始不足 `wakeConnectingGraceMs`（默认 3 秒）时跳过该请求；`disconnected` 或退避中的 generation 会立即被替换。低频看门狗（`watchdogIntervalMs`，默认 5 秒）会在已连接 generation 连续 `watchdogStaleMs`（默认 30 秒）未收到任何帧时重连一次，并把重复触发合并为一次请求；但它只在该 generation 至少收到过一个应用层心跳帧之后才启用：忽略心跳协商请求的旧 Host 永远不会发送该帧，因此纯粹空闲的 generation 仍依靠 Host 关闭、唤醒与网络变化恢复，而不是每个窗口都重连。每次唤醒重连以及已就绪 generation 丢失后的重试都会增加有界的每标签页随机偏移（`reconnectStaggerMs`，默认 100 毫秒；0 表示禁用），避免多个标签页同步重连；从未就绪的首次握手仍只使用普通的 50%–100% 重试抖动。Client 在任意 Remote 流上收到的每一帧都会推进该存活窗口，包括 mux 只发给已声明能力的 Client bundle 的应用层 `{ type: 'heartbeat' }` 帧。控制帧 Ping 本身仍无法被浏览器脚本观察。只有 ready 项会发布 `connected`。Gateway mux 不拥有独立重试调度。

可通过 Host Connection 行的 `config.recovery` 覆盖重试上限、增长因子、握手告警与取消时间、generation 结算窗口与退役 generation 预算、稳定性窗口、唤醒/唤醒宽限与看门狗窗口、网络防抖、每标签页重连错峰或 unary RPC 期限；[配置目录](../../../docs/config-catalog.zh.md#deepseek-aidsh-client-connection)列出接受的字段。Host 校验这些值，并将其注入所提供的每个页面。Client 在提供 Connection 前校验启动数据，并在 Gateway 启动循环时采用这些默认值；显式传给 `start()` 的时序覆盖优先。增长因子必须是至少为一的有限数。若就绪、失败、取消或硬期限先于告警发生，该告警会被取消。Unary RPC 调用共享 `rpcTimeoutMs`（默认 45 秒）：半开 HTTP 交换会在期限到达时拒绝，并传播调用方的取消；共享 `settings.describe` 读取超时后会清除其 in-flight promise，使后续读取发起新请求。修改 Host 恢复配置后需重新加载页面。 `recovery` 通过插件的[同步 Config](../modules/README.zh.md#synced-plugin-configuration)到达浏览器，Client 在其插件激活时读取一次。


<a id="model-experience"></a>
## 模型体验

无。协议消费层只在浏览器与主机之间搬运已经组合好的消息；这里没有任何内容进入模型请求。

#### KV Cache 影响

无；该包既不组装也不发送提供方请求。

## 已知限制与暂缓事项

<a id="known-limitations-and-deferred-work"></a>

- **唤醒陈旧窗口未从 Host 心跳策略推导**：页面拿不到 Gateway 解析后的心跳间隔与超时，因此 `wakeStaleThresholdMs` 保持保守的校验默认值（30 秒），部署可通过 Host 恢复配置覆盖；它刻意不再是旧版“两个 2 秒间隔即 4 秒”的硬编码副本。
- **缓冲型 `/api` 路由会把每个请求体保留在内存里**：`maxRequestBodyBytes`（默认 300 MiB，按默认 200 MiB 图片总量上限经 base64 膨胀加信封余量得出）限制普通图片与 RPC 信封。显式启用的流式路由接收带背压的分块并绕过总量上限；路由实现负责持久化、取消与存储配额。
- **明文 HTTP 监听器会在传输中暴露 bearer cookie**：此类部署无法给浏览器 cookie 加 `Secure`；若把同一 authority 暴露到网络上，会话 cookie 可能泄露；在 Web 载体（[`dsh-host-webserver`](../../host/webserver/README.zh.md)）上配置 TLS 即可让 cookie 带上 `Secure` 并只经 TLS 发送。
- **未使用的 API Peer 可以保留到 Host 退出**：调用方从未建立 WebSocket 时，其轻量记录不受建联期限或空闲回收约束。Cookie 过期仍拒绝新请求。其生命周期 socket 关闭或 Host 重启后，API 调用方必须通过 `/connect` 重新接入。
- **凭据撤销归其 Provider**：默认 Token 插件的 Cookie 与注销限制记录在其 [README](../../host/authentication-token/README.zh.md)。


<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者工作上下文——点击展开</summary>

无。

</details>
