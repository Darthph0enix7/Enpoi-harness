# 对等互联

[English](peer.md) | 中文

[`@deepseek-ai/dsh-api-peer`](../../packages/api/peer) 的设备到设备对等 seam。一台宿主在 `peer` 命名空间下暴露一组窄接口——`handshake`、`list`、`state`、`create`、`prompt`、`receipt`、`cancel`、`answer`、`page`、`follow`、`models`、`selectModel`——它们在一个闭合的分发表之后映射到 `session.*` 操作；另一台设备据此驱动并观察已配对的会话。配对是寻址边界：每个调用首先通过宿主的配对表解析其 `PeerTarget`，因此只有表中列名的会话可被听见，而暴露过滤、参与者校验、跳数上限与孤儿看门狗都在宿主侧施加，绝不交给调用方。

源码：[`packages/api/peer/src/host.ts`](../../packages/api/peer/src/host.ts)

## 宿主服务与配置

`ctx.peerService` 是 `PeerService`，一个挂载在 `peer` 命名空间下的 `TypertRemoteService`。它注入 `agentDefaultModel`、`agents`、`sessionController` 与 `sessionQuery`，在构造函数中加载配对文档（文档格式错误会让加载响亮失败），安装 ask 注册表，并在 dispose 时清除所有孤儿看门狗定时器。

```ts
/** Peer API deployment policy. */
interface Config {
  /** Pairing document path; defaults to `~/.dsh/pairings.yaml`. */
  readonly pairingsPath?: string
  /** Created-session binding path; defaults to `~/.dsh/peer-state.json`. */
  readonly bindingsPath?: string
  /** Orphan watchdog in milliseconds; defaults to 15 minutes. */
  readonly watchdogMs?: number
  /** Harness version reported by `peer.handshake`. */
  readonly harnessVersion?: string
  /** Schema digest reported by `peer.handshake`. */
  readonly schemaDigest?: string
  /** Write-ahead input receipt path; defaults to `~/.dsh/peer-input-receipts.json` (or beside `bindingsPath`). */
  readonly inputReceiptsPath?: string
  /** Maximum retained create/prompt receipts; oldest evicted first. */
  readonly inputReceiptLimit?: number
  /** Maximum serialized UTF-8 byte size of the write-ahead receipt document. */
  readonly inputReceiptMaxBytes?: number
  /** Maximum code-unit length for caller-supplied `requestId` values. */
  readonly requestIdMaxLength?: number
}
```

`PEER_PROTOCOL_VERSION` 为 `1`，`DEFAULT_WATCHDOG_MS` 为 15 分钟，`DEFAULT_HARNESS_VERSION` 取自运行中的包清单。握手宣告可用能力；调用方不得假定未宣告的能力可用。只有在 `debug` 暴露且调用方主动选择时，`peer.follow` 才会发送 `assistant-stream` 帧。

## 配对模型

两个文档定义该边界。配对文档（`~/.dsh/pairings.yaml`，0600）是可选的、由操作者拥有；内置设备列表已移除，`dsh update` 不会创建或恢复它。首行为 `# dsh-managed: true` 的旧文件会在更新时移到 `~/.dsh/connections/pairs-backup/`；操作者拥有的文件（无标记或 `# dsh-managed: false`）保持原位。人工编辑的配对文档描述本宿主在每条链路上的角色；创建会话的绑定存放在另一个机器写入的文档（`~/.dsh/peer-state.json`，0600，原子替换）中，只有 `peer.create` 会写入它。每当配对文件的 mtime 或大小变化，`PeerPairingsStore.load()` 就会重新读取；校验失败的重载会保留上一份有效快照，文件消失会撤回暴露（空配对表，设备名回退到主机名），而首次加载即格式错误会抛出 `PeerConfigError`，而不是降级为空表。

```ts
/**
 * Address a peer call resolves through the target's pairing file. An explicit
 * session id is accepted only when some pairing maps it; ambient addressing
 * ("the session I am working in") is rejected by design (doc 69 §8).
 */
type PeerTarget =
  | { readonly kind: 'alias'; readonly alias: PeerAlias }
  | { readonly kind: 'session'; readonly sessionId: SessionId }
```

```ts
/** The pairing and session a peer call resolved to, echoed on every response. */
interface PeerTargetResolved {
  readonly device: PeerDeviceName
  readonly sessionId: SessionId
  readonly exposure: PeerExposure
  readonly alias?: PeerAlias
}

/**
 * What a pairing lets a peer observe. `answer-only` carries the durable
 * dialogue plus asks and terminals; `debug` adds tool/step/subagent internals
 * and, on request, assistant stream frames (doc 69 §9.1).
 */
type PeerExposure = 'answer-only' | 'debug'
```

别名解析到配对条目的 `sessionId`，或解析到 `peer.create` 在该别名下持久化的绑定；显式的 `sessionId` 通过直接列名它的配对条目解析，或通过任何包含该会话的绑定解析。线上 target 不带 peer 判别字段，因此加载器会拒绝跨条目重复的别名（`peer pairings ... repeats alias`）——唯一性是按宿主而非按 peer 计算的。

宿主与 peer 共享的唯一条目形状是 `PeerPairing`；`create` 存在当且仅当 peer 可以在该别名下创建或领养会话。

```ts
/** One pairing entry in `~/.dsh/pairings.yaml` (this host's side of a link). */
interface PeerPairing {
  readonly alias: PeerAlias
  readonly peer: PeerDeviceName
  /** What this host exposes for its own `sessionId`; required, no implicit default. */
  readonly exposure: PeerExposure
  /** This host's session bound to the pairing; absent with `create` for a peer-created session. */
  readonly sessionId?: SessionId
  /** Present when a peer may create (or adopt) a session under this alias; fields act as limits. */
  readonly create?: PeerCreateDefaults
  /** The session on `peer` this host calls; caller-role bookkeeping only. */
  readonly remoteSessionId?: SessionId
  /** Base URL of `peer`'s peer surface; caller-role addressing. */
  readonly endpoint?: string
  /** Hashed inbound bearer credential (`scrypt$...` or `sha256$...`); plaintext `inboundToken` in YAML is hashed at load and never retained. */
  readonly tokenHash?: string
  /** Plaintext bearer credential this host sends when dialing `endpoint` as a caller; never logged or echoed in RPC replies. */
  readonly outboundToken?: string
  /** Explicit opt-out allowing unauthenticated inbound calls when no credential is configured. */
  readonly insecure?: boolean
  /** Optional emergency stop; absent means unbounded agent-to-agent exchange. */
  readonly runawayCeiling?: number
  /** Allows an adopting `peer.create` to change routing; default off. */
  readonly allowModelChange?: boolean
}

/** The whole `~/.dsh/pairings.yaml` document (0600; loaded and validated on start and on change). */
interface PeerPairingsFile {
  readonly version: 1
  readonly device: PeerDeviceName
  readonly watchdogMs?: number
  readonly pairings: readonly PeerPairing[]
}
```

- `alias` 匹配 `[A-Za-z0-9._-]+`，且必须按宿主唯一。
- `exposure` 必填；没有隐式默认值，因此没有配对会隐式处于 `debug`。
- `sessionId` 与 `create` 至少存在其一，否则该条目不可达并在加载时被拒绝。
- `watchdogMs` 与 `runawayCeiling` 存在时必须是正的安全整数。
- 入站与出站凭据为独立的可选字段：`tokenHash`（`scrypt$<salt>$<hash>` 或 `sha256$<hex>`）或 `inboundToken`（加载时以 scrypt 哈希，绝不保留或写入日志）约束本别名对入站调用的鉴权；`outboundToken` 是本宿主作为调用方拨号 `endpoint` 时发送的明文 bearer（绝不写入日志，也不在 `handshake`/`list`/`state` 中回显，且当 `pairings.yaml` 对组/全局可读时会在加载时警告一次）。`inboundToken` 与 `tokenHash` 并存、`insecure: true` 与入站凭据并存，或使用歧义旧键 `token` 都会抛出 `PeerConfigError`。既无入站凭据又无 `insecure: true` 的条目作为未鉴权兼容条目加载：宿主对每个此类别名警告一次并指明 `tokenHash`/`inboundToken`/`insecure: true`，统一拒绝所有入站调用为 `peer/forbidden`（`reason: 'unauthorized'`），并保持 `endpoint`/`outboundToken` 出站调用正常可用。每个对等方法在运行前都会对解析出的配对以常量时间校验 `Authorization: Bearer`，将 `pairing.peer` 绑定为已认证设备，并在鉴权失败或未知目标上统一返回 `peer/forbidden`（`reason: 'unauthorized'`）。
- 绑定以别名为键，携带 `{sessionId, device, createdAt}`，外加可选的 `retired` 列表（该别名此前绑定过的会话）；格式错误的绑定文档会抛出 `PeerConfigError`。同一别名下再次 `peer.create` 会替换当前绑定并把旧绑定移入 `retired`，因此该别名解析到最新会话，而每个被替换的会话仍可通过同一配对以显式 `sessionId` target 寻址。

## 暴露过滤器

过滤在宿主侧产生记录与帧时进行，因此 `answer-only` 流绝不会包含工具、步骤、子代理或注入数据。判定函数是 `isExposedEvent(type, data, exposure)`；`toPeerRecord` 将其应用于持久事件，`follow` 将其同时应用于快照记录与事件记录。

| 事件族 | `answer-only` | `debug` |
|---|---|---|
| `assistant/message`、`turn/start`、`turn/end`、`approval/asked`、`approval/decided` | 可见 | 可见 |
| `source.kind` 为 `user`、`user-rpc`、`webhook`、`agent-message`、`subagent-settled` 或 `team-message`，或不携带 `source` 的 `user/message` | 可见 | 可见 |
| 所有其他持久类型（`tool/call`、`tool/result`、`step/*`、`assistant/attempt`、`subagent/*`、`goal/*`、`compaction/*`、`revert/*`、`model/selection`、`session/title` 等） | 被过滤 | 可见 |
| `assistant-stream` 帧（在 `follow` 上选择性启用） | `peer/forbidden` | 可见 |

## 握手

`handshake` 是唯一无需配对即可触达的方法。它协商协议世代，并报告宿主身份、能力与可见配对。

```ts
/** `peer.handshake` request: the caller's protocol, build, and schema identity. */
interface PeerHandshakeRequest {
  readonly protocolVersion: number
  readonly harnessVersion: string
  readonly schemaDigest: string
  readonly device: PeerDeviceName
}

/** `peer.handshake` value: the host's identity, capabilities, and visible pairings. */
interface PeerHandshakeValue {
  readonly protocolVersion: PeerProtocolVersion
  readonly harnessVersion: string
  readonly schemaDigest: string
  readonly hostDevice: PeerDeviceName
  readonly instanceId: string
  readonly capabilities: readonly PeerCapability[]
  readonly pairings: readonly PeerPairingSummary[]
}
```

`protocolVersion` 是鉴权之后的硬性兼容门：未鉴权请求以 `peer/forbidden`（`reason: 'unauthorized'`）失败，已鉴权请求中任何非 `1` 的值都会在任何其他握手工作之前抛出 `peer/version-skew`，并附带期望值与收到的值。`harnessVersion` 与 `schemaDigest` 是宿主返回给调用方自行比较的提示值，因此在协议版本一致时摘要不同也会被接受。`instanceId` 是每个 `PeerService` 实例启动时新生成的 UUID，并写入预写回执以使宿主重启可见。`device` 必须是非空字符串（否则为 `gateway/bad-request`），且必须匹配某个已授权配对的 `peer`（否则为 `peer/forbidden` `unauthorized`）。回复中的每个配对是对应 `request.device` 的已授权 `PeerPairingSummary`，包含别名、peer、exposure、`tokenRequired`，以及——当该别名当前可解析到会话时——解析后的 target。

## 发现

`list` 是只读的发现调用。不带 target 时，它报告调用方获准查看的每个配对；带 `target` 时，它先通过与其它调用相同的配对门鉴权并解析该 target（鉴权失败或未知会话为 `peer/forbidden` `unauthorized`，已鉴权但未绑定的别名为 `peer/not-paired`），并且只返回该配对。每一行携带别名、peer 与 exposure、该别名当前是否可解析到会话、绑定会话 id——即调用方的 `remoteSessionId`，来自配对自身的钉住或 `peer.create` 绑定——以及当 `sessionController.executionState` 能廉价回答绑定会话时，宿主 latch、最后活动时间与一行摘要（`latch · asks · last turn`）。仅声明为配对调用方角色 `remoteSessionId` 的钉住同样能解析显式的 `peer.state`/`peer.list` 会话 target，因此由另一台设备一侧撰写的共享文档保持可寻址，而不会因此授予任意会话 id。

```ts
/** `peer.list` request: an absent target lists every pairing; a target narrows the answer. */
interface PeerListRequest { readonly target?: PeerTarget }

/** One pairing row `peer.list` reports. */
interface PeerListEntry {
  readonly alias: PeerAlias
  readonly peer: PeerDeviceName
  readonly exposure: PeerExposure
  readonly bound: boolean
  readonly sessionId?: SessionId
  readonly remoteSessionId?: SessionId
  readonly latch?: PeerLatch
  readonly lastActivity?: number
  readonly summary: string
}

/** `peer.list` value: the serving host's device name and one row per pairing. */
interface PeerListValue {
  readonly hostDevice: PeerDeviceName
  readonly pairings: readonly PeerListEntry[]
}
```

## 会话：create、prompt、cancel

`create` 要求被寻址的配对条目带有 `create` 块（否则为 `peer/not-paired`）。配对的 `create.*` 字段在新建与领养时均作为上限约束：`workspaceId` 必须等于 `create.workspaceId`（`workspace-not-allowed`），`cwd` 必须规范解析并位于或等于 `create.cwd`（`cwd-not-allowed`），`agentPreset` 必须等于 `create.agentPreset` 或属于 `create.allowAgentPresets`（`preset-not-allowed`）。当显式给出已存在的 `sessionId` 时，只有已绑定到该别名或由其创建的会话才允许被领养（否则为 `session-adoption`），且 `created` 为 false；除非配对设置 `allowModelChange: true`，否则在领养时携带路由字段会被以 `peer/forbidden` 拒绝。提供可选 `requestId` 时，若省略 `sessionId`，`create` 会从 `(alias, requestId)` 推导确定性的 `peer-<hex>` 会话 id，在创建或领养前先向 `peer-input-receipts.json` 写入 `'prepared'` 预写回执（持久化失败则在副作用前以 `peer/unavailable` 拒绝），匹配的重试以 `replayed: true` 重放，同一 id 搭配变更载荷以 `peer/conflict`（`reason: 'request-id-reuse'`）拒绝；确定性 id 不能领养绑定在其他别名下的会话或未绑定的本地会话（`session-adoption`）。未提供 `requestId` 时仍通过 `sessionController.create` 非幂等地创建会话，因此 Jarvis 等调用方必须发送 `requestId`。在通过绑定解析的别名下创建会替换该绑定；旧绑定移入 `retired`，因此之后每次别名调用都到达最新会话，而被替换的会话仍可通过显式 `sessionId` target 寻址。由配对自身 `sessionId` 钉住的别名始终解析到该钉住的会话，`create` 写入的绑定只能通过显式 `sessionId` 访问；需要新会话又不想移动别名当前目标的调用方应改用另一个别名。

```ts
/** `peer.create` request: bind a fresh or explicitly adopted session to a pairing alias. */
interface PeerCreateRequest {
  readonly alias: PeerAlias
  readonly participant: PeerParticipant
  readonly requestId?: PeerRequestId
  readonly sessionId?: SessionId
  readonly workspaceId?: string
  readonly cwd?: string
  readonly agentPreset?: string
  readonly provider?: string
  readonly model?: string
  readonly chain?: string
  readonly reasoningEffort?: string
}

/** `peer.create` value: `created` is false when an existing session was adopted. */
interface PeerCreateValue {
  readonly target: PeerTargetResolved
  readonly created: boolean
  readonly replayed?: boolean
  readonly payloadHash?: string
  readonly instanceId?: string
}
```

create 上的路由通过 `sessionController.selectModel` 以 `persistDefault: false` 应用，所以 peer 的路由只影响该会话，绝不改写部署默认值；`provider` 与 `model` 必须成对提供（否则为 `gateway/bad-request`）。每次 create 都为解析出的会话记录一条宿主本地的 `create` 参与者动作。

```ts
/**
 * `peer.prompt` request: one inbound turn. Mode is fixed to `queue` so a human
 * message always preempts a peer (doc 69 §8); steer is not part of this API.
 */
interface PeerPromptRequest {
  readonly target: PeerTarget
  readonly participant: PeerParticipant
  readonly requestId: PeerRequestId
  readonly content: readonly PeerPromptContentPart[]
  /** Telemetry only: incremented by each forwarding bridge, never enforced unless a ceiling is configured. */
  readonly hopCount?: number
}

/** `peer.prompt` value: the turn entered the target inbox. */
interface PeerPromptValue {
  readonly accepted: true
  readonly queued: boolean
  readonly hopCount: number
  readonly replayed?: boolean
  readonly payloadHash?: string
  readonly instanceId?: string
  readonly disposition?: string
}

/** `peer.cancel` request: cancel the target's active turn, attributed to the peer. */
interface PeerCancelRequest {
  readonly target: PeerTarget
  readonly participant: PeerParticipant
  /** Discard this alias's pending peer prompts. Defaults to true for worker pairings, false otherwise. */
  readonly dropQueued?: boolean
}

/** `peer.cancel` value: `cancelled` is false when no turn was active. */
interface PeerCancelValue {
  readonly accepted: true
  readonly cancelled: boolean
  readonly stopIntent: PeerStopIntent
  /** Pending prompts actually removed. Never counts work already claimed by the driver. */
  readonly droppedQueued: number
}
```

`prompt` 恰好接纳一个排队轮次。其内容必须是非空文本部件列表，每个部件都含非空白文本（否则为 `gateway/bad-request`）；调用方铸造的 `requestId` 受 `requestIdMaxLength` 约束，并与 `(sessionId, content)` 的 SHA-256 绑定写入 `peer-input-receipts.json` 的预写回执（绝不存储提示词文本），持久化失败会在进入收件箱前以 `peer/unavailable` 拒绝，相同重试以 `replayed: true` 重放，变更载荷以 `peer/conflict`（`reason: 'request-id-reuse'`）拒绝。`participant` 会成为目标日志 `user/message` 中的持久归属信息，也即 latch 的 `lastParticipantAction` 所报告的内容。当解析出的配对配置了 `runawayCeiling` 且 `hopCount >= ceiling` 时，prompt 会被以 `peer/hop-limit` 拒绝；否则回复返回 `hopCount + 1`。prompt 准入会安排孤儿看门狗。

`receipt` 统一鉴权（`peer/forbidden` `unauthorized`），在 `peer-input-receipts.json` 中查询 `(alias, requestId, kind?)`（当省略 `kind` 且 `'create'` 与 `'prompt'` 同时命中 `requestId` 时抛出 `gateway/bad-request`）。它返回 `replayedAcrossRestart`（`entry.instanceId !== host.instanceId`），并在宿主端直接从原始会话事件（`agent/inbox/spliced`、`turn/start`、`user/message`、`turn/end`）推导提示词处置（`queued`、`claimed`、`cancelled_before_dispatch`、带 `terminalState` `completed | aborted | failed | budget | blocked | max-tokens | interrupted` 的 `terminal`，或 `unknown`），不经过暴露过滤，因此在 `answer-only` 与 `debug` 下都可用。

`cancel` 将停止归属到调用方，仅在 Agent 处于 `running` 状态时报告 `cancelled: true`，并清除该会话的看门狗。停止使用 `keepInbox: true`；若 `dropQueued: true`（`worker` 配对的默认值），主机随后只移除该别名接纳且仍在队列中的提示词。人工输入、其他别名的提示词以及结算或作业通知仍保留在队列中。`droppedQueued` 仅统计实际移除的提示词，不包括驱动已经认领的提示词。每次移除都记录一条带 `outcome: 'canceled'` 的 `agent/inbox/spliced` 事件，因此 `peer.receipt` 会报告 `cancelled_before_dispatch`；仅收到停止回执不能确认这一处置结果或会话已完全停稳。

## Worker 控制

`create.freshOnly` 禁止显式提供 `sessionId`，并要求 `requestId`。`worker` 策略启用仅新建模式，且要求通过 bearer 鉴权、别名未固定到会话，并提供作业描述。只有在 worker 配置档服务描述了已绑定的作业后，创建响应才会提供 `{hash, presetId}`。如果没有描述，主机会在别名暴露 worker 之前拒绝创建。

`ctx.peerJobBindings.get(sessionId)` 返回独立的快照；已过期的绑定保留原始 `expiresAt`，已撤销的绑定报告 `revoked: true`。执行防护必须在每次准入时检查两者。`revoke(sessionId)` 会持久化不可逆的撤销。只有通过鉴权的 `peer.jobUpdate` 才接受增加围栏值或更改过期时间，并同时持久化变更与回执。`ctx.get('peerProfileIdentity')` 是可选服务；`describe(sessionId)` 返回 `{hash, presetId, toolNames, configDigest}` 或 `undefined`。

`peer.ready` 报告依赖是否就绪，并在可用时提供已绑定 worker 的配置档。`peer.exportList` 与 `peer.exportFetch` 只读取当前别名对应的有效作业导出目录。参数、限制与中枢验收要求见[包契约](../../packages/api/peer/README.zh.md#host-surface)。`schemaDigest` 对方法和字段描述计算哈希；`methodsDigest` 仅对方法名计算哈希。

## 执行状态

`state` 观察会话，并经由观察游标折叠出聚合执行状态。优先级顺序是确定性的，先匹配者胜。

1. `waiting_approval` —— 待处理 ask 非空；审批与提问都意味着必须由人行动。
2. `waiting_subagents` —— 有轮次打开且 `activeDescendants > 0`。
3. `running` —— 有轮次打开，且无子代理、无待处理 ask。
4. `idle` —— 没有打开的轮次。

```ts
/**
 * Authoritative aggregate execution state of one session (doc 69 §8
 * correction 3). `waiting_approval` also covers pending user questions: either
 * ask kind means a human must act before the turn can proceed.
 */
type PeerLatch = 'running' | 'waiting_approval' | 'waiting_subagents' | 'idle'

/**
 * Aggregate execution state a peer observes instead of crawling child streams.
 * `source` says whether a host-owned latch produced it or whether it was
 * derived from the durable stream; `descendantsExact` is false when derivation
 * cannot prove descendant liveness (quiet children stay parent-invisible).
 */
interface PeerExecutionState {
  readonly latch: PeerLatch
  readonly since: number
  readonly source: 'host-latch' | 'derived'
  readonly activeDescendants: number
  readonly descendantsExact: boolean
  readonly pendingAsks: readonly PeerPendingAsk[]
  readonly stopIntent?: PeerStopIntent
  readonly lastTurnEnd?: PeerTurnTerminal
  readonly lastParticipantAction?: PeerParticipantAction
  readonly model?: PeerModelSelection
}
```

宿主闩锁可用时优先。`state` 和 `follow` 在可用时读取 `sessionController.executionState({ sessionId })`。宿主闩锁不可用时，`state` 先读取 `executionState` 或 `peerExecutionState` 投影，再从持久事件折叠推导（`source: 'derived'`）。折叠统计在当前回合生成、还没有 `subagent-settled` 消息的 `subagent/catalog` 子代理；此统计可能漏掉静默的子代理。模型选择优先来自最后一条持久 `model/selection`，其次是 `modelSelection` 投影（`pending` 优先于 `lastUsed`），最后来自 `agentDefaultModel.currentSelection()`。`lastParticipantAction` 优先取宿主本地的 peer 归属，其次是宿主闩锁，最后是折叠出的人类动作。

`stopIntent` 包含本宿主实例最近一次接受的 peer 停止请求的 `requestedAt`、`keepInbox: true`、观察到的 `turnState`、`activeDescendants`、`descendantsExact`，以及会话日志能够匹配 `tool/call` 与 `tool/result` 时的 `inFlightTools`。取消的即时回执不扫描日志，故报告 `quiescence: 'unknown'`。只有宿主闩锁为空闲、后代的精确数量为零、且没有待处理 peer 提问或未配对的工具调用时，状态才报告 `observed`，否则报告 `unknown`。宿主绝不报告 `confirmed`：闩锁和日志无法排除暂存的结算通知或独立运行的副作用。

`peer.waitQuiescent({alias, timeoutMs})` 在配置上限内轮询同一绑定，等待同样的观察结果，并返回 `{observation: 'observed', timedOut, last?}`。`last` 是最后一次完整读取的状态；没有完整读取时省略。观察结果不能证明某条输入已应用、工具副作用已撤销或排队工作不会在以后被唤醒。查询每条输入的处置请用 `peer.receipt`。

## 提问：answer 与竞态

ask 注册表以 `prepend: true` 观察 `approval/request` 与 `user-questions/request`，因此在任何本地转发停驻该 waterfall 之前就铸造好 `PeerAskId`。只有根会话被某个配对暴露的 ask 才会发布；子代理提出的 ask 通过遍历 `parentSession` 链（上限 32 层）绑定到 peer 所跟随的根会话，而无法归属到 agent 或无法解析根会话的 ask 保持本地。

本地链通过 `next()` 立即启动，最先结算的一方获胜。`peer.asks({alias, sessionId?})` 对别名的当前或保留会话返回 `{instanceId, asks}`，提问详情与 `state.pendingAsks` 相同。每条记录还包含 `alias`、`sessionId`、创建时的 `instanceId`、`createdAt`、`state`（`pending`、`answered`、`expired` 或 `cancelled`），以及可选的 `settledAt`、`settlementReason` 和 `answeredBy: {requestId, payloadHash}`。新宿主世代将旧的待处理记录标为 `expired`，并标记 `settlementReason: 'host-restarted'`；等待回答的回调不会保留。只有当前可回答的提问才出现在 `state.pendingAsks` 中。跟随流可直接观察提问变化，不必等待持久会话事件。

```ts
/** One ask a peer may answer, correlated by the host-minted `askId`. */
type PeerPendingAsk =
  | {
    readonly kind: 'approval'
    readonly askId: PeerAskId
    readonly toolName: string
    readonly callId?: string
    readonly reason?: string
    readonly since: number
  }
  | {
    readonly kind: 'question'
    readonly askId: PeerAskId
    readonly questions: readonly AskUserQuestionItem[]
    readonly since: number
  }

/** One peer answer to a pending ask, discriminated by the ask kind. */
type PeerAnswer =
  | { readonly kind: 'approval'; readonly outcome: PeerApprovalOutcome }
  | { readonly kind: 'question'; readonly answer: AskUserQuestionAnswer }

/** `peer.answer` request: settle the ask behind `askId`; races lose with `peer/conflict`. */
interface PeerAnswerRequest {
  readonly target: PeerTarget
  readonly participant: PeerParticipant
  readonly askId: PeerAskId
  readonly requestId: PeerRequestId
  readonly answer: PeerAnswer
}

/** `peer.answer` value: the decision was committed. A replay does not deliver it again. */
interface PeerAnswerValue {
  readonly accepted: true
  readonly settled: true
  readonly replayed: boolean
  readonly payloadHash: string
  readonly instanceId: string
}
```

`answer` 先校验再认领。peer 审批结果仅限 `allowed-once` 与 `rejected`；提问回答使用 `{answers: [{id, selected, custom?}]}`。写入失败会返回 `peer/unavailable`（`ask-write-failed`），且不交付回答。相同 `requestId` 和规范化载荷会回放已持久化的决定，不会再次交付，即使宿主已重启。同一 id 搭配不同载荷会返回 `peer/conflict`（`request-id-reuse`）；不同 id 对当前已结算的提问返回 `ask-already-settled`，对旧宿主的提问返回 `stale-generation`，对没有活动回调的当前提问返回 `ask-expired`。未知或已淘汰的 id 返回 `peer/not-found`（`ask-not-found`）；禁止操作其他绑定的提问。

## 历史：page 与 follow

`page` 从 follow 切点向后修复历史，返回一个连续的、经暴露过滤的记录窗口。

```ts
/** `peer.page` request: backwards history repair from a follow opening cut (doc 69 §12.3). */
interface PeerPageRequest {
  readonly target: PeerTarget
  readonly throughSeq: SessionSeq
  readonly beforeSeq?: SessionSeq
  readonly maxMessages?: number
}

/** `peer.page` value: one contiguous backwards window of the exposure-filtered stream. */
interface PeerPageValue {
  readonly records: readonly PeerEventRecord[]
  readonly hasMore: boolean
}
```

```ts
/** `peer.follow` request: opening snapshot then live frames, filtered by exposure. */
interface PeerFollowRequest {
  readonly target: PeerTarget
  readonly maxMessages?: number
  /** Debug exposure only; `answer-only` rejects the stream with `peer/forbidden`. */
  readonly assistantStream?: true
}

/** Every frame a `peer.follow` stream carries. */
type PeerFollowFrame =
  | PeerFollowSnapshotFrame
  | PeerFollowEventFrame
  | PeerFollowStateFrame
  | PeerFollowAssistantStreamFrame
  | PeerFollowGapFrame
  | PeerFollowEndFrame
```

`follow` 以 `snapshot` 开场，其中包含目标、头信息、执行状态、游标及近期历史窗口（默认 50 条消息）。随后发送 `event`、`state` 和可选的 `assistant-stream` 帧；`assistantStream: true` 要求 `debug` 暴露。`cursor` 是宿主已扫描的持久位置；暴露规则可省略记录而不破坏连续性。目标解除附着时可能收到 `end`；它描述的是流，不代表输入已完成。

在 `/api/remote.mux` 上，每消费一个非终止帧后，发送 `{type: 'item', streamId, value: {type: 'ack', frame}}`。`frame` 在每个世代从 1 开始递增。进程内迭代器通过请求下一条来确认上一条。达到并发或打开速率上限时，主机返回 `peer/unavailable`（`reason: 'follow-capacity'`）；调用方应退避。发生丢失或超时时，主机发送 `{type: 'gap', fromSeq, toSeq, reason, resync: 'refollow-and-page'}` 后以 `peer/gap` 失败，而不是正常 `end`。序号范围包括端点，未知的端点为 `null`。从最后一个可靠游标用 `peer.page` 修复持久历史并重新打开跟随流；瞬时助手增量无法恢复。载体无法交付缺口帧时，也应以同样的方式处理断流。

## 孤儿看门狗

跟随者离去的 peer 轮次是有界的。prompt 准入会武装看门狗；最后一个跟随者离开时，若 agent 仍在运行则重新武装；打开跟随者或取消会清除它。经过 `watchdogMs`（默认 15 分钟）后宿主再次检查，若无跟随者且 agent 仍在运行，它会记录警告并取消该轮次。看门狗取消不归属任何参与者。定时器均已 `unref()`，并在服务 dispose 时清除。

## 限制与已知缺口

- 提问日志记录的是决定，而不是决定是否已交付给回合。保留策略和传输限制见 [peer 包参考](../../packages/api/peer/README.zh.md#host-surface)。
- peer 已结算的 ask 不会被主动取消给本地应答者：竞速会启动浏览器链，只丢弃其迟到的值，因此浏览器仍可能显示一张结果已定的卡片。本地链以拒绝结算时，该拒绝会结算竞速并退役该 ask。
- `hopCount` 与 `runawayCeiling` 对随附调用方实际上处于保留状态：只有配对配置了上限才会强制执行，且比较的是调用方提供的原始 `hopCount`，而随附调用方发送 `0`。
- HTTP `/api/peer/*` 请求通过 `connection/request` 传递 `Authorization: Bearer`，WebSocket `/api/remote.mux` 流通过 `RemoteStreamMuxServer` 仅透传升级请求的 `Authorization` 头（不透传其他请求头），使 `PeerService.follow` 校验相同的 bearer 凭据。
- follow 的 latch 键省略了模型选择，因此仅模型变化不会发出 `state` 帧（且 `model/selection` 在 `answer-only` 暴露下被过滤）；`peer.state` 仍是权威。
- 当 ask 从未由注册表铸造时（例如无法归属的提问），宿主 latch 可能报告 `latch: 'waiting_approval'` 而 `pendingAsks` 为空；该状态不会合并这两个来源。
- 看门狗取消不带归属，且栈更深处抛出的 `create` 失败（例如 `agent-preset/not-found`）会按其原始错误码透传，而不是转为 peer 域错误。
- 已鉴权调用会将 `pairing.peer` 绑定为握手与 `participant.device` 上的调用方设备；提供且不同于 `pairing.peer` 的 `participant.device` 会以 `peer/forbidden`（`unauthorized`）失败。`participant.name` 仍在该已认证 peer 内由调用方提供。
- 预写输入回执（`peer-input-receipts.json`）受 `inputReceiptLimit` 与 `inputReceiptMaxBytes` 约束（LRU 淘汰）；被淘汰的回执在 `peer.receipt` 中会回退到会话存在性检查或 `'unknown'`。崩溃留下的 `'prepared'` 回执在根据会话存储或日志核对之前报告 `'unknown'`。

<!-- BEGIN GENERATED cordis-surface (gen-cordis-catalog.ts) — do not edit between markers -->

<a id="cordis-surface"></a>

## Cordis API

Generated from source by `scripts/gen-cordis-catalog.ts` (verified fresh by `pnpm run verify-cordis-catalog` in doc-sync; regenerate with `pnpm run gen-cordis-catalog`) — the language sides differ only in locale-specific paired document paths. Signature blocks use a `ts cordis-catalog` fence and keep the original source JSDoc; dispatch modes are defined in the [primer](../cordis-primer.zh.md#dispatch-modes), and the framework-inherited `ctx` API lives in [cordis-api/inherited.md](../cordis-api/inherited.md).

<a id="ctxpeerjobbindings--peerjobbindingsservice"></a>

### `ctx.peerJobBindings` — `PeerJobBindingsService`

Cordis service interface registered under `peerJobBindings`.

```ts cordis-catalog
/**
 * Deny subsequent guard reads immediately and persist before acknowledging.
 * @param sessionId - bound session identifier to revoke.
 * @returns true when a binding existed and was revoked, false when absent.
 */
revoke(sessionId: SessionId): Promise<boolean>
```

Types: [SessionId](core.zh.md)

Source: [`packages/api/peer/src/types.ts`](../../packages/api/peer/src/types.ts)

<a id="ctxpeerprofileidentity--peerprofileidentityservice"></a>

### `ctx.peerProfileIdentity` — `PeerProfileIdentityService`

Optional service seam implemented by the profile layer and read through `ctx.get('peerProfileIdentity')` to attest effective worker session identity.

```ts cordis-catalog
/**
 * Describe the effective profile identity for a session.
 * @param sessionId - created or bound session identifier.
 * @returns profile identity facts, or `undefined` when unavailable.
 */
describe(sessionId: SessionId): PeerProfileIdentity | undefined
```

Types: [SessionId](core.zh.md)

Source: [`packages/api/peer/src/types.ts`](../../packages/api/peer/src/types.ts)

<a id="ctxpeerrouting--peerroutingservice"></a>

### `ctx.peerRouting` — `PeerRoutingService`

Structural seam the peer host consumes through `ctx.get('peerRouting')`. The profile owns the catalogue, selector rules, chain registry, and route health; the peer package owns transport, pairing, and exposure. A host without this service serves neither `model-discovery` nor `model-switch`, and refuses any routing request on a pairing that carries a `routing` policy.

```ts cordis-catalog
/**
 * Policy-filtered discovery. Must not return credentials, URLs, or provider error text.
 * @param policy - the pairing's routing policy; runtime selection uses the host-attested copy.
 * @param request - optional filters plus opaque pagination cursor and page size.
 * @returns allowed chains and models, with the next cursor when more rows follow.
 */
discover(policy: PeerRoutingPolicy, request: { readonly filter?: PeerModelsFilter readonly cursor?: string readonly limit?: number }): Promise<{ readonly chains: readonly PeerChainInfo[] readonly models: readonly PeerModelInfo[] readonly nextCursor?: string }>

/**
 * Evaluate one requested selection; resolves chain members and catalogue
 * facts at call time. A chain-only request carries empty `provider` and
 * `model` strings, and the verdict answers the concrete route to apply.
 * @param policy - the pairing's routing policy; runtime selection uses the host-attested copy.
 * @param selection - the requested route or chain, as the controller sent it.
 * @returns the applied route, or a closed refusal reason naming the denied identifier.
 */
evaluate(policy: PeerRoutingPolicy, selection: PeerModelSelection): Promise<PeerRoutingVerdict>
```

Source: [`packages/api/peer/src/types.ts`](../../packages/api/peer/src/types.ts)

<a id="ctxpeerservice--peerservice"></a>

### `ctx.peerService` — `PeerService`

Host service backing the generated `ctx.remote.peer` namespace.

```ts cordis-catalog
/**
 * Negotiate protocol, capability, and pairing identity.
 * @param request - caller protocol, harness version, schema digest, and device name.
 * @returns the host identity, boot `instanceId`, capabilities, and authorized pairings for `request.device`.
 * @throws {@link RemoteError} `peer/forbidden` (`reason: 'unauthorized'`) when
 * credentials fail or `device` does not match the authenticated pairing,
 * `gateway/bad-request` when the request is absent or not an object,
 * `peer/version-skew` on protocol divergence.
 */
@Remote('handshake') handshake(request: PeerHandshakeRequest): PeerHandshakeValue

/**
 * `sync.manifest`: per-category hashes and version vectors.
 * @returns the manifest for the authenticated paired device.
 */
@Remote('syncManifest') async syncManifest(): Promise<SyncManifest>

/**
 * `sync.pull`: values for requested ids (keys nested-AEAD sealed).
 * @param request - category and item ids the peer asked for.
 * @returns the requested values and their vectors.
 */
@Remote('syncPull') async syncPull(request: SyncPullRequest): Promise<SyncPullValue>

/**
 * `sync.push`: apply incoming items and answer one outcome per id.
 * @param request - category and items the peer pushed.
 * @returns one outcome per pushed id.
 */
@Remote('syncPush') async syncPush(request: SyncPushRequest): Promise<SyncPushValue>

/**
 * `sync.resolve`: one shared conflict decision (chosen value/hash, merged
 * vector, decidedAt/decidedBy) from the paired peer.
 * @param request - the decision to apply.
 * @returns acknowledgement once it is recorded.
 */
@Remote('syncResolve') async syncResolve(request: SyncResolution): Promise<SyncResolveValue>

/**
 * Read the aggregate execution state for one paired Session. The host's
 * `session.executionState` latch wins when it answers (`source:'host-latch'`);
 * a cold Session or a host without that call keeps the derived fold.
 * @param request - resolved target.
 * @returns latch, descendants, pending asks, model selection, and cursor.
 */
@Remote('state') async state(request: PeerStateRequest): Promise<PeerStateValue>

/**
 * Read retained pending and settled asks for an authenticated binding.
 * @param request - alias and optional current or retired Session id.
 * @returns retained ask records and the current host identity.
 */
@Remote({ name: 'asks', resources: PAIRING_CHECKED }) async asks(request: PeerAsksRequest): Promise<PeerAsksValue>

/**
 * List pending session asks across chats for one of the owner's full-access
 * paired devices. A restricted pairing, worker, or USB stick is refused: it
 * must never receive requests belonging to other chats.
 * @param request - caller alias.
 * @returns pending session asks, oldest first.
 */
@Remote({ name: 'approvals', resources: PAIRING_CHECKED }) approvals(request: PeerApprovalsRequest): PeerApprovalsValue

/**
 * Poll one binding for an observed quiet state; never certify descendant teardown.
 * @param request - alias and bounded polling timeout in milliseconds.
 * @param signal - carrier cancellation.
 * @returns last observed state and whether the deadline elapsed.
 */
@Remote('waitQuiescent') async waitQuiescent(request: PeerWaitQuiescentRequest, signal: AbortSignal): Promise<PeerWaitQuiescentValue>

/**
 * List the pairings this caller is authorized to see with a cheap live
 * summary. Discovery is read-only and reports each pairing at its own
 * exposure; a supplied target authenticates and resolves through the same
 * pairing gate as every other call.
 * @param request - optional target narrowing the answer to one pairing.
 * @returns the host device and one row per authorized pairing.
 * @throws {@link RemoteError} `peer/forbidden` (`reason: 'unauthorized'`) on
 * invalid credentials; `peer/not-paired` when an authenticated unbound alias
 * is targeted.
 */
@Remote('list') list(request?: PeerListRequest): PeerListValue

/**
 * List this host's Sessions a pairing may discover, newest first.
 *
 * Visibility is the pairing's `sessionAccess` (`all` by default for
 * user-owned pairs, `shared` for explicitly shared Sessions only, `none`
 * for discovery-off). Subagent children are never advertised. A page row
 * carries the facts a controller needs to choose a Session — title, preset,
 * model, workspace, running state, last activity, and observed participants
 * — while the expensive per-row observation is paid only for this page.
 * @param request - alias, optional query, cursor, and page limit.
 * @param signal - carrier cancellation for the catalog read.
 * @returns one page of visible Sessions plus the policy that shaped it.
 * @throws {@link RemoteError} `peer/forbidden` on bad credentials;
 * `peer/not-paired` when the alias is unknown.
 */
@Remote('sessions') async sessions(request: PeerSessionsRequest, signal?: AbortSignal): Promise<PeerSessionsValue>

/**
 * Bind an existing Session to a pairing without a pre-configured pin.
 *
 * The pairing's `sessionAccess` is enforced here before any binding is
 * written: `all` accepts any non-subagent Session, `shared` only an
 * explicitly shared (or already bound) one, `none` refuses. The binding is
 * durable, so every later prompt/follow/answer/cancel addressed by the alias
 * resolves to this Session and records the caller's attribution.
 * @param request - alias, participant, and the Session to attach.
 * @returns the bound target and its discovery facts.
 * @throws {@link RemoteError} `peer/forbidden`; `peer/not-found` for an
 * unknown Session.
 */
@Remote({ name: 'attach', resources: PAIRING_CHECKED }) async attach(request: PeerAttachRequest): Promise<PeerAttachValue>

/**
 * Mark or unmark one of this host's Sessions as shared with paired devices.
 * The flag is host-owned metadata; a `sessionAccess: shared` pairing
 * discovers exactly these Sessions (plus the one it is bound to).
 * @param request - alias (for authentication), participant, Session, and flag.
 * @returns the Session and its applied share state.
 */
@Remote({ name: 'share', resources: PAIRING_CHECKED }) async share(request: PeerShareRequest): Promise<PeerShareValue>

/**
 * Create or explicitly adopt a Session and bind it to a pairing alias.
 *
 * Pairing `create.*` values (`workspaceId`, `cwd`, `agentPreset`,
 * `allowAgentPresets`) act as upper-bound limits: callers may narrow `cwd`
 * within the pinned directory or select a preset within the allowed set, and
 * any attempt to widen is refused with `peer/forbidden`. Adoption is
 * restricted to sessions already bound to or created by this alias (`reason:
 * 'session-adoption'`).
 *
 * When `requestId` is supplied, the host derives a deterministic session id
 * from `(alias, requestId)` when `sessionId` is omitted, writes a write-ahead
 * payload-bound receipt before creating/adopting, replays identical retries
 * with `replayed: true`, and rejects changed payloads under the same id with
 * `peer/conflict` (`reason: 'request-id-reuse'`). If the write-ahead receipt
 * cannot be persisted, creation is refused with `peer/unavailable` before any
 * session or binding side effect.
 *
 * A pairing with a `routing` policy is authoritative: every create (new or
 * adopt) must name a route, the policy is evaluated before any session or
 * selection exists, and the applied selection is the verdict's `selection`
 * (a chain-only request is resolved there). Without a policy the legacy
 * behavior is unchanged and `allowModelChange` gates adopt-time routing.
 * @param request - pairing alias, participant, optional requestId/session, routing, and token ceiling.
 * @returns the resolved target, whether a new Session was created, and receipt metadata when `requestId` was supplied.
 * @throws {@link RemoteError} `peer/not-paired`; `peer/forbidden` for auth,
 * scope limits (`workspace-not-allowed`, `cwd-not-allowed`,
 * `preset-not-allowed`, `session-adoption`), policy refusal, a missing
 * routing service, a ceiling on a host without the usage seam (reason
 * `budget-unmetered`), or an adopt without `allowModelChange`;
 * `peer/conflict` (`reason: 'request-id-reuse'`); `peer/unavailable` when
 * receipt persistence fails; `peer/not-found` for a deeper create failure.
 */
@Remote({ name: 'create', resources: PAIRING_CHECKED }) async create(request: PeerCreateRequest): Promise<PeerCreateValue>

/**
 * Read a bounded transcript tail plus the normalized execution status of one
 * resolved Session. Unlike the debug read surface this is ordinary control:
 * it returns user/assistant message text (truncated per the request) and the
 * last assistant text, enough for a controller to check what a session did
 * without streaming the whole session.
 * @param request - resolved target and bounded window options.
 * @param signal - carrier cancellation for persistence reads.
 * @returns status, latch, last assistant text, pending question, and tail.
 */
@Remote('transcript') async transcript(request: PeerTranscriptRequest, signal?: AbortSignal): Promise<PeerTranscriptValue>

/**
 * Archive one resolved Session in the target's Workspace registry (the same
 * archive set the GUI and workspace-controller use). An active Session is
 * refused unless `stopActivity` is set; the caller may answer a pending ask
 * and resume instead.
 * @param request - resolved target, participant, and stop option.
 * @returns the archived target and whether work was stopped.
 */
@Remote('archive') async archive(request: PeerArchiveRequest): Promise<PeerArchiveValue>

/**
 * Change one resolved Session's title, agent preset, or both.
 * @param request - resolved target, participant, and the new values.
 * @returns the target and the values now in effect.
 */
@Remote('rename') async rename(request: PeerRenameRequest): Promise<PeerRenameValue>

/**
 * Find Sessions by message content. Only Sessions this pairing may discover
 * AND read (workspace scope) are returned, as `peer.transcript` would allow.
 * @param request - alias and text to find.
 * @param signal - carrier cancellation.
 * @returns matching Session ids, best match first.
 */
@Remote('searchSessions') async searchSessions(request: PeerSearchSessionsRequest, signal?: AbortSignal): Promise<PeerSearchSessionsValue>

/**
 * Ask a read-only side question about one Session. Nothing is written into
 * the Session; authorization matches `peer.prompt`. A pairing may continue
 * only threads it started, never the owner's or another device's.
 * @param request - resolved target, participant, question, and optional route.
 * @returns the side answer.
 */
@Remote('peek') async peek(request: PeerPeekRequest): Promise<PeerPeekValue>

/**
 * Policy-filtered model and chain discovery for one alias.
 * @param request - alias, participant, optional filter, cursor, and page limit.
 * @returns selectable chains/models with the policy echoed for the caller.
 * @throws {@link RemoteError} `peer/forbidden` (`reason: 'unauthorized'`) on
 * invalid credentials, `peer/forbidden` when the pairing configures no policy
 * or the host mounts no routing service, `gateway/bad-request` for an invalid
 * page cursor, and `peer/forbidden` reason `routing-unavailable` when the
 * service throws.
 */
@Remote('models') async models(request: PeerModelsRequest): Promise<PeerModelsValue>

/**
 * Switch one idle Session's routing for its next turn. The policy decides the
 * exact selection; the caller's request is only an input.
 *
 * Durability and retry guarantees:
 * - A replay of the same `requestId` with the same payload while the receipt is
 *   retained returns the original value (`replayed: true`) before the idle
 *   check and without re-applying over any newer selection.
 * - An unreadable or invalid receipt document blocks the switch before evaluation.
 * - If `receipts.put()` fails after applying, the host logs a warning and
 *   returns `receiptPersisted: false` (and in-memory replays also carry
 *   `receiptPersisted: false`) so callers know cross-restart idempotency is
 *   not guaranteed.
 * - On a post-restart retry without a persisted receipt, the host compares the
 *   Session's live selection to the resolved verdict selection before calling
 *   `sessionController.selectModel` and skips re-applying when they already
 *   match (no duplicate `model/selection` event).
 * @param request - target, participant, request id, and requested route.
 * @returns the applied selection, the previous one when known, replay status,
 * and `receiptPersisted: false` when durable receipt storage failed.
 * @throws {@link RemoteError} `peer/forbidden` for auth, a policy refusal, or
 * a disallowed switch, `peer/conflict` for a busy Session or a reused request
 * id, `peer/not-paired` for an unresolved target, or `peer/unavailable` when
 * the receipt store cannot be read.
 */
@Remote('selectModel') async selectModel(request: PeerSelectModelRequest): Promise<PeerSelectModelValue>

/**
 * Read the deployment settings this pair may control. The response is the
 * compact view (default route, persona routes, provider enablement, picker
 * visibility), never raw namespace values or secrets.
 * @param request - target and participant.
 * @returns the current settings view.
 * @throws {@link RemoteError} `peer/forbidden` when the pair is not allowed
 * settings control or the settings service is absent.
 */
@Remote('settingsGet') async settingsGet(request: PeerSettingsGetRequest): Promise<PeerSettingsView>

/**
 * Apply one or more closed-set settings changes through the same
 * `settings.mutate` path the Settings UI uses. Each write bumps the
 * namespace revision, so the target's clients update live and connections
 * sync treats it as an ordinary user edit.
 * @param request - target, participant, and the changes to apply.
 * @returns the settings view after the changes committed.
 * @throws {@link RemoteError} `peer/forbidden` when policy refuses, or
 * `gateway/bad-request` for a malformed change.
 */
@Remote('settingsSet') async settingsSet(request: PeerSettingsSetRequest): Promise<PeerSettingsSetValue>

/**
 * The total-token ceiling recorded for one created Session, for the
 * enforcement lane that stops a Session at its budget.
 *
 * The answer comes from an in-memory reverse index so the per-append
 * watcher check never reads the pairing document; the index is rebuilt
 * whenever a `bind` republishes the binding snapshot. Ceilings themselves
 * only change through `peer.create`.
 * @param sessionId - Session to look up.
 * @returns the ceiling, or `undefined` when none was requested or clamped.
 */
ceilingOf(sessionId: SessionId): number | undefined

/**
 * Queue a prompt on a paired Session or steer its active turn, with a
 * write-ahead receipt binding the request id to its payload.
 * @param request - target, participant, request id, delivery mode, content, and hop telemetry.
 * @param signal - carrier cancellation before prompt admission begins.
 * @returns acceptance, incremented hop count, receipt metadata, and disposition.
 * @throws {@link RemoteError} on a hop, budget, or authority refusal; conflicting request id or stale work; or a failed receipt write.
 */
@Remote('prompt') async prompt(request: PeerPromptRequest, signal: AbortSignal): Promise<PeerPromptValue>

/**
 * Look up a durable `peer.create` or `peer.prompt` receipt and derive its
 * current host-side disposition directly from the Session store / log.
 * @param request - pairing alias, caller request id, and optional kind disambiguator.
 * @returns receipt metadata, `replayedAcrossRestart`, and derived disposition.
 * @throws {@link RemoteError} `peer/forbidden` (`reason: 'unauthorized'`) on
 * invalid credentials or unknown alias, `gateway/bad-request` on malformed input
 * or ambiguous match without `kind`, `peer/unavailable` when the receipt store failed to open.
 */
@Remote('receipt') async receipt(request: PeerReceiptRequest): Promise<PeerReceiptValue>

/**
 * Update a bound worker job's fence, expiration timestamp, or revocation
 * state. Fence bumps are strictly monotonic and exposed only through this
 * authenticated method, with payload-bound idempotency receipts persisted
 * alongside the binding.
 * @param request - pairing alias, request id, job id, and mutation fields.
 * @returns the updated binding and receipt metadata.
 * @throws {@link RemoteError} `peer/forbidden` on auth failure or non-worker
 * pairing, `gateway/bad-request` on malformed input, `peer/not-found` when
 * the job binding is absent, `peer/conflict` on fence regression, expired
 * non-extended job, already-revoked job, or changed payload under the same
 * `requestId`, `peer/unavailable` when binding persistence is unavailable.
 */
@Remote('jobUpdate') async jobUpdate(request: PeerJobUpdateRequest): Promise<PeerJobUpdateValue>

/**
 * Probe authenticated host and pairing readiness before dispatching work.
 * @param request - pairing alias to check.
 * @returns readiness boolean, missing capability list, advertised capabilities,
 * optional attested profile summary when bound, boot `instanceId`, and harness `version`.
 * @throws {@link RemoteError} `peer/forbidden` (`reason: 'unauthorized'`) on
 * invalid credentials or unknown alias, `gateway/bad-request` on malformed input.
 */
@Remote('ready') ready(request: PeerReadyRequest): PeerReadyValue

/**
 * List regular files inside the bound worker session's fixed export root.
 * Requires a live (non-expired, non-revoked) job binding.
 * @param request - pairing alias owning the worker session.
 * @returns bounded list of regular files with relative paths and truncation flag.
 */
@Remote('exportList') exportList(request: PeerExportListRequest): PeerExportListValue

/**
 * Fetch one bounded regular file from the bound worker session's fixed export
 * root, refusing traversal, symlinks, non-regular files, oversize reads, and
 * size changes between stat and read. Requires a live job binding; the hub
 * must still independently re-verify returned bytes and SHA-256.
 * @param request - pairing alias, relative file path, and optional caller byte cap.
 * @returns relative path, exact byte length, SHA-256 over the returned bytes, and base64 content.
 */
@Remote('exportFetch') exportFetch(request: PeerExportFetchRequest): PeerExportFetchValue

/**
 * Project the W7 result of one accepted prompt from committed Session state.
 * Correlates the prompt receipt to its claimed turn; never uses the newest
 * assistant line. Non-terminal, restarted, expired and revoked states return
 * honest non-completion instead of inventing a final answer.
 * @param request - alias, accepted prompt request id, optional session assertion.
 * @param signal - caller cancellation.
 * @returns the terminal manifest, or a non-terminal running projection.
 */
@Remote({ name: 'result', resources: PAIRING_CHECKED }) async result(request: PeerResultRequest, signal: AbortSignal): Promise<PeerResultValue>

/**
 * Fetch one path only when a stored `peer.result` manifest for the same
 * alias/request lists it. This fences artifact/final fetches to the result,
 * not merely to the session export root.
 * @param request - alias, request id, listed path, optional byte cap.
 * @returns exact bytes, byte length, and SHA-256 from the export file.
 */
@Remote('resultFetch') async resultFetch(request: PeerResultFetchRequest): Promise<PeerExportFetchValue>

/**
 * Stop a paired Session and optionally discard the pairing's pending prompts.
 * @param request - target, participant, and optional queue removal intent.
 * @returns acceptance, whether a turn was active, the immediate stop observation, and the number removed.
 */
@Remote('cancel') cancel(request: PeerCancelRequest): PeerCancelValue

/**
 * Interrupt current work without dropping queued input, changing the job
 * binding, or requesting process termination. Quiescence stays an
 * observation; the durable session remains available for a follow-up.
 * @param request - target and participant.
 * @returns the native stop request observation.
 */
@Remote('interrupt') interrupt(request: PeerInterruptRequest): PeerInterruptValue

/**
 * Report authenticated health counts from local state without probing dependencies.
 * @param request - authorized pairing alias.
 * @returns observed route and MCP health counts, with explicit no-observation flags.
 */
@Remote('health') health(request: PeerHealthRequest): PeerHealthValue

/**
 * Read a bounded snapshot from committed Session events and projections without
 * opening a stream or returning raw tool arguments or uncommitted chunks.
 * @param request - alias, optional session assertion, and row/text bounds.
 * @returns recent tools, assistant previews, todos, goal progress, and the committed sequence.
 */
@Remote({ name: 'progress', resources: PAIRING_CHECKED }) async progress(request: PeerProgressRequest): Promise<PeerProgressValue>

/**
 * Settle a pending ask for a paired Session. An answer may resume a turn
 * the host paused on that ask; the ceiling watcher stops it after the next
 * response when the Session is already over budget.
 * @param request - target, participant, ask id, retry id, and answer payload.
 * @returns the persisted decision receipt, replayed without another delivery on a matching retry.
 */
@Remote('answer') answer(request: PeerAnswerRequest): PeerAnswerValue

/**
 * Repair history backwards from a follow cut, exposure-filtered.
 * @param request - target, inclusive cut, and optional backwards cursor.
 * @param signal - carrier cancellation for persistence reads.
 * @returns one contiguous backwards window of visible records.
 */
@Remote('page') async page(request: PeerPageRequest, signal: AbortSignal): Promise<PeerPageValue>

/**
 * Open a filtered stream: opening snapshot, then durable events and latch transitions.
 * @param request - target, window budget, and debug-only assistant stream opt-in.
 * @param signal - carrier cancellation owned by the Remote stream.
 * @returns acknowledgement-paced peer frames; a gap item is followed by a `peer/gap` failure.
 */
@Remote({ mode: 'stream' }) follow(request: PeerFollowRequest, signal: AbortSignal): RemoteStream<PeerFollowFrame, PeerFollowAck>

/**
 * One-call Session digest: latch, model/chain, recent tool traffic with
 * sizes, injection index, subagent tree, failures, usage, and compaction.
 * @param request - target/sessionId and the recent-tool-call budget.
 * @returns the resolved target and the bounded digest.
 */
@Remote({ name: 'debugDigest', resources: PAIRING_CHECKED }) async debugDigest(request: PeerDebugDigestRequest): Promise<PeerDebugDigestValue>

/**
 * What the model was last sent for one target. Bodies require `includeBodies`
 * on a user-owned `debug` pair and are redacted even then.
 * @param request - target/sessionId and the body opt-in.
 * @param signal - carrier cancellation for the capture read.
 * @returns the snapshot and the body policy applied.
 */
@Remote({ name: 'debugSnapshot', resources: PAIRING_CHECKED }) async debugSnapshot(request: PeerDebugSnapshotRequest, signal: AbortSignal): Promise<PeerDebugSnapshotValue>

/**
 * The target's incident store (list plus pattern rollups), bounded.
 * @param request - authorized alias plus `since`/`limit`.
 * @returns incident rows and patterns from the target's diagnostics store.
 */
@Remote('debugDiagnostics') async debugDiagnostics(request: PeerDebugDiagnosticsRequest): Promise<PeerDebugDiagnosticsValue>

/**
 * Follow a descendant child's own stream, exposure-filtered exactly like
 * `peer.follow` on the parent. The child must resolve below the addressed
 * session; debug exposure is full transparency, not ambient access.
 * @param request - parent target/sessionId, child id, and window budget.
 * @param signal - carrier cancellation owned by the Remote stream.
 * @returns the same follow frames, addressed to the child session.
 */
@Remote({ mode: 'stream', resources: PAIRING_CHECKED }) debugFollowChild(request: PeerDebugChildRequest, signal: AbortSignal): RemoteStream<PeerFollowFrame, PeerFollowAck>
```

Types: [RemoteStream](typert.zh.md) · [SessionId](core.zh.md)

Source: [`packages/api/peer/src/host.ts`](../../packages/api/peer/src/host.ts)

<a id="ctxpeershareservice--peershareservice"></a>

### `ctx.peerShareService` — `PeerShareService`

Owner-facing share toggle shared with the peer host's `peer.share` path.

```ts cordis-catalog
/**
 * Mark or unmark one Session as shared with paired devices.
 * @param request - target Session and desired flag.
 * @returns the applied share state.
 */
@Remote('set') async set(request: PeerShareSetRequest): Promise<PeerShareSetValue>

/**
 * List the Sessions this host currently shares.
 * @returns shared Session ids.
 */
@Remote('list') list(): PeerShareListValue
```

Source: [`packages/api/peer/src/share-service.ts`](../../packages/api/peer/src/share-service.ts)
<!-- END GENERATED cordis-surface -->

## Worker 组合哈希与重启

Worker 在 `peer.ready` 与 `peer.create` 上以 `profile: { hash, presetId }`
报告稳定的组合身份（即使尚无会话）：哈希为
`sha256(canonicalJson({ presetId, harnessVersion, composition, configDigest }))`，
不随会话内容变化。Jarvis 应将 `profile_hash` 固定为会话前
`peer.ready.profile.hash` 的值，保持 `agent_preset` 为配置的预设（默认
`orchestrator`），仅在预设或组合变化时重新读取。`diagnostics.hash` 是每次会话的
有效表面哈希，不是固定值。

`dsh worker install` 在重启运行中的单元前检查 `peer-job-bindings.json`；若有活动
任务，它会写入新单元/配置但推迟重启并打印恢复命令，除非传入
`--force`/`--now`。`reseed`、`restart` 以及安装器的 `reconcile` 同样会推迟，
因此更新不会杀掉正在运行的任务。
