---
description: "Host 与 Client 会话控制：创建、恢复、提示、跟随历史并投影实时会话状态。"
kind: "package-reference"
---
# Session Controller

[English](README.md) | 中文

桌面埋点遵循[产品采集策略](../../client/product-analytics/README.zh.md)及其启动时开关，不包含 Web 使用情况。

## 概述

`@deepseek-ai/dsh-api-session-controller` 拥有 Host 的 `ctx.sessionController` 服务，以及生成的 Client `session`、`skills` 和 `fileReferences` Remote namespace。它提供 Session 生命周期与历史、Host generation 模型目录、人工后台任务终止、工作区路径打开、用户可调用 skill（技能）发现和 Agent（智能体）范围的文件引用。当 Client 需要按 Session 寻址的操作时，请通过 API Gateway 使用它。

## 目录

- [使用本包](#use-this-package)
- [Client 引用](#client-references)
- [会话媒体引用](#session-media-references)
- [会话投影回填](#session-projection-backfill)
- [操作员上下文修复](#operator-context-repair)
- [配置](#configuration)
- [模型体验](#model-experience)
- [已知限制与延期工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="use-this-package"></a>
## 使用本包

fork 保留包含截点的 `atSeq` 请求字段，并默认选择已完成轮次的截点。命令把观察到的历史作为 fork 来源传递：截至 `persistedEventCount` 的已存储父前缀，其后是子会话的标记和冷读取修复事件。工厂用实时父会话的 log 替换该前缀，共享前缀的后端在引用前先排空父写者；父会话已存储历史短于截点时不会创建子会话。创建参数见 [fork 升级指南](../../../docs/upgrade-guide/v0.2.2-rc.3/session-fork-source/guide.zh.md)。

提示重试按首次已提交入队记录中的请求标识去重，消息被领取或删除后仍然有效。异步附件准备结束后再次检查，因此并发重试只接受一条输入。接受确认入队，不代表执行或完成。

控制器通过可选服务方法 `agentPresets.presetForSession(session)` 读取 Session 已记录的预设。null 结果表示未记录预设；服务缺席表示控制器无法获知预设身份。

历史页与 follow opening 快照为每个持久 Session 事件携带一条 `{ type: 'event', event: SessionWireEvent }` record。Client 把每条已接受 record 保留为一个持久 `SessionEventLikeEntry`；Assistant token 边界保留在 `assistant/message` 或 `assistant/attempt` 的紧凑流内。工具参数、结果内容、失败信息和 `tool/result.data.meta` 原样通过；控制器不解析工具定义、不运行展示转换器，也不附加 UI 数据。

Client journal 在发布 follow 快照、live entry 或历史页之前验证当前 Session 事件 envelope。它复用浏览器安全的 Session validator，检查必需的 surface marker、精确的 replacement endpoint、更早且唯一的 source seq、内嵌 Assistant 提供方元数据、request header 可选字段的省略规则以及工具错误一致性。无效 record 直接失败，不删除字段或归一化；范围成员与来源存在性仍由 Host 的持久日志检查。

每个 endpoint 都声明自己的激活策略。列表返回至多 `listPageSize` 行（默认 50）的最新优先窗口，并用不透明 cursor 指向下一个更旧的窗口；可选的 `workspaceId` 请求把该窗口限定到一个 Workspace 记账的 Session（包括 cwd 恰为该 Workspace 根目录而未记账的 Session，与侧边栏挂接一致），`ungrouped` 则限定到所有 Workspace 记账之外的 Session（包括 cwd 不属于任何已注册 Workspace 根目录的行）；两者互斥。`rootsOnly`、`nonBlank` 与 `archived`（`include`、`exclude` 或 `only`）均在分页前筛选，因此最新已归档或空白行不会占满 Workspace 页面；限定窗口的响应携带 `total`，表示排除缺失文件并按筛选后的精确匹配数。未知 Workspace 返回空页且总数为 0，`cwdCounts` 仍覆盖整个目录。限定窗口的 cursor 指向不可变 id 快照（`w:<token>:<offset>`），因此分页之间被更新、归档或删除的 Session 不会把其它行挤出窗口；快照会过期且内存有界，旧式数字 cursor 从该偏移开始一个新快照。省略全部限定字段的调用方仍得到全局最新优先窗口。它只读取持久化 header 与 projection cache row，绝不调用逐 Session stat 或打开冷 Session body。逐 Session 的重型 projection 值（context-lens 视图载荷、request header 正文、生成标题输入，以及仅由打开 Session 的 Watchtower 通过自身投影面读取的整会话文档 `keeperBlock` 与 `livingBrief`）不进入列表行，而是随该 Session 自身的 history 或 control 帧到达；`contextTimeline` 保留在行内，因为跨会话读取面（dsh-context 的 Context Insights 仪表盘）从中推导逐会话洞察，且分页窗口限制了其 wire 成本；排序只读取 list-metadata 切面。`session.search` 接受 `scope`（默认 `all`，或 `metadata`、`content`）；metadata 在可见目录上以缓存标题匹配标题、Session id、Workspace 标题或 cwd 标签并返回每个命中的行摘要，不调用内容索引；content 保留提供方顺序并同样携带行摘要。每个命中都携带 `match` 和可用的列表等价 `summary`，因此未加载的 Session 无需拉取更早的列表窗口即可渲染和打开；内容索引仍在构建时返回 `session/search-indexing`，而不是通用失败。当前格式 cache identity 可以提供全部列表 hint；生命周期匹配的 predecessor cache 只能提供版本兼容的 title，作为可能过时的展示事实，绝不能作为权威 fold seed。搜索、附件、历史页、日志跟随、skill 发现和工作区路径打开可以在不激活 Agent 的情况下检查 persistence；`canOpenWorkspacePath()` 无需指定 Session 即可报告原生打开能力。取消要求 live 状态；queue 变更、模型、重命名、prompt 和文件引用操作可以解析或恢复普通 Session。提示词会在解析 Agent 或追加 Session 事件前，拒绝既没有非空白文本也没有附件的 content；queue edit 只接受非空文本 content。prompt 准入从注入的 [`fileUploads`](../../client/file-upload/README.zh.md) Host 服务取得不透明凭证，在把完整有序内容列表交给 `ctx.attachments` 前解析每个属于同一 Agent 的凭证。prompt 内容也可以改为引用 Session 日志已经引用的持久 `image-ref` 或 `file-ref`；Host 会依据该日志授权并规范化每一个引用，因此客户端无需再次上传字节即可恢复被撤回消息的媒体。`revert` 通过 `revertedContent` 返回被撤回查询的文字以及这些持久引用。`requestId` 已进入 queue 或日志时，prompt 重试直接返回原来的接受结果，不会重复插入消息。携带 `revertFromSeq` 的 prompt 在锚点可用时提交从该锚点到最后一个 surface 节点的替换（空的或失败的轮次尾部则替换锚点自身）；边界不可用（锚点已消失，或不再是用户消息 surface 节点）时清除陈旧边界并直接追加消息，因此任何 revert 结果都不会卡住后续发送。只有 create 与 fork 会直接创建新 Agent。该服务把同一套感知 preset 的恢复策略和 subagent ownership fence 同时用于自身方法，以及其他 Remote namespace 使用的 Typert Agent 与 Session lookup。Queue 变更只有一个狭窄例外：当前 projection identity 为 continuable 且来自自身非 seed suffix 的在线 child，可以在两个 inbox 目标上使用普通 Edit、Remove 与 QueueDock Steer action。One-shot、缺失、未知、损坏、仅含 seed identity 或冷 child 继续被拒绝，且不会恢复。skill 目录优先使用已有 live Agent，否则使用所记录 preset 的常驻 scope，因此列表查询绝不会启动 Agent。经过鉴权的文件交付路由通过 `workspaceDesktop()` 获取提供服务的 Host 名称和文件管理器行为。`openWorkspacePath({ path, action: "reveal" })` 将文件管理器导航委托给原生适配器；省略 `action` 时按文件类型关联打开，包括 HTML 和 SVG。两种操作都要求当前文件系统将请求的 Host 路径映射到同一个规范进程路径；无法映射的远端路径会在执行原生命令之前被拒绝。 `session.projections` 通过一次 live-preferred Session observation 读取完整基线，不激活 Agent。Session 不存在时返回 null，并可提供任意已注册的 projection key。Client 通过 `projectionsBySession` 暴露共享值和显式读取状态，由领域选择自身的 key。Session 列表摘要携带 `agentAvailable`，通过已有摘要与状态事件更新，与持久化 projection 相互独立。初始读取与实时 projection 帧使用相同的序号排序规则。取消携带可选的停止意图：`detach` 只放弃当前活动轮次，仍在运行的可持续子代理继续运行；`stop-all` 同时将其停放；缺失意图保持意图引入前的 `stop-all` 行为。Revert 以 `revert` 意图和所回退消息的锚点发起取消，因此只有该区段内派生的子代理会停放；待处理的子代理结算通知在该取消中保留下来，并在不唤醒轮次的情况下静默重新排队。锚点之后没有 surface 节点的 revert（空的或失败的轮次尾部）仍会在该消息上建立边界，下一次发送恰好替换该消息。队列变更还接受 `wake` 动作，将一条静默排队的通知作为其自身的下一轮次送达。

Client 列表刷新会拉取第一个窗口，并通过 `loadMore()` 追加更早的窗口（滚动、已归档会话页面以及单列表）；部分窗口绝不删除已建立的行，而结束整个目录的刷新仍以缺失表示删除。`loadWorkspace(workspaceId, options)` 与 `loadUngrouped(options)` 通过 `workspaceId`/`ungrouped`、`rootsOnly`、`archived` 与 `nonBlank` 请求单个 Workspace 或未分组分组自己的最新根会话窗口，在列表快照的 `workspaceWindows`（按 Workspace id 或未分组的空字符串键）中保留各窗口的游标、筛选、总数与失败状态，瞬态失败用共享退避自动重试（手动调用也会重试），重放拉取期间到达的实时删除与更新，并将行合并到同一目录行集合。切换归档或空白筛选会替换该窗口并丢弃旧游标重新开始；重连会清空限定窗口但保留已加载行可见，并隔离上一连接的在途响应，因此展开的分组会重新加载一次。即使已注册成员仍指向缺失文件，Host 返回无游标时窗口也会停止。搜索返回 Host 行摘要，不再拉取更早的列表窗口；打开未加载命中时会把其摘要并入目录，使打开的 Session 出现在所属分组中。Client 列表刷新保留未变化的行对象，并在顺序和值均相同时复用条目数组。每行的 `retainedBy` 包含本地引用来源的正计数；Host 元数据刷新不能覆盖它们。缓存成员检查使用每次刷新构建的 ID 集合，因此对账成本随当前列表和保留缓存的规模线性增长。

已接入 Session 从其内存日志生成摘要。凭证指向一个暂存文件或一张暂存图片；图片凭证与编码图片一样要经过图片输入检查。冷态 skill 目录使用投影中的当前目录，依次回退到记录的起始目录与配置的默认目录，并保留 preset 常驻 scope。`session.projections` 正常读取准确基线，包括当前格式的冷日志，返回 `kind: sequenced`；只有需要迁移时才返回不带 `asOfSeq` 的 `kind: migration-required` 提示。Fork 调用者可设置 `allowMigration: false` 以收到 `session/migration-required`；省略则保持自动迁移。

每个 Remote 端点都受访问控制：principal 不是 owner 的 Peer 只有在本次调用访问的每个资源上，该 principal kind 在 [`dsh-api-remote-access`](../remote-access/README.zh.md) 中的 policy 都有某个 binding 授予列出该 action 的 role 时，才能调用该端点（[Peer 身份属性 Agent Note](../../../.agents/notes/implemented/architecture/2026-10-12-peer-principal-and-remote-access.zh.md)）。控制器注入 `remoteAccess`，并经 `typert.resources` 为 `session` 资源种类登记默认 resolver。它读取具名 `sessionId` 参数，否则读取第一个对象参数的 `sessionId` 或 `address`；无关字符串参数不指明 Session。对象同时包含 `sessionId` 和 `address` 时无效，即使两者指向同一 Session。`session/events`、已弃用的 `session/page`、`session/observeEvent` 与 `session/follow` 使用该 resolver：对普通 Session 地址读 `address.sessionId`，对 subagent 地址读 `address.childSessionId`；父会话的访问权是否覆盖其子会话由 policy 决定。`session/projections`、`session/observeProjections`、`session/state`、`session/observeState` 与 `session/wait` 从 `request.sessionId` 读取会话资源，因此每次调用与订阅都只点名它可读的会话。`session/list`、`session/search` 与 `session/control` 不读取资源，其调用访问 `global` 资源，需要 `global` role；对非 owner 调用方，`session/list` 只返回其 Session 被 `ctx.remoteAccess.allows()` 按同一 action 允许的行，`session/search` 只返回这类 Session 的命中，`session/control` 也只返回这类 Session 的 baseline projection 与 projection 帧，因此该 action 也要列在 `session` role 中；owner 的结果不过滤。`session/prompt` 在其 Remote 方法内构造持久的 `user-rpc` 消息 source，且只为非 owner 调用方记录经 `principalOf(this.ctx.invocation)` 读取的 `principal`；不带 `principal` 的 source 属于 owner。

`events` 从一个持久切点读取一页时间正序的记录，返回记录、`hasMore` 和包含末项的 `cursor`；省略 `throughSeq` 时选取观察到的日志末尾，兼容的 `page` 方法提供同样的读取，但入口已弃用。`events`、`observeEvent` 和 `follow` 接收 Address，投影和状态操作接收 Session ID。分页读取与 Follow 开场会校验传入的 Address。纯 `observeEvent` 和 `observeProjections` 订阅既不获取 Observation，也不确认实体存在：其 `ready` 帧不携带快照游标。

列表行在状态可用时携带 `formatStatus`，Client 无需请求其投影即可识别需要迁移的 Session。

Host 仅在配置的工作时间片耗尽时，于完整条目之间让出事件循环；剩余工作较少时直接返回，不强制让出。每行及每次让出之后检查请求取消，取消时拒绝返回部分结果。每行同步计算；列表不承诺跨 Session 的统一快照。已经进入冷态队列的 Session 若在让出期间接入，仍返回缓存行：Client 对进行中请求的变更重放会纠正其可用性，带序号的投影会覆盖缓存提示。已接入 Session 的摘要通过[`sessionQuery.getListMetadata`](../../session-query/session-query/README.zh.md#session-list-metadata)读取是否为空和最后一次提示词的最近活动时间，其投影提示携带通过 `snapshot` 计算的每个摘要 key。已接入 Session 的首次摘要在其完整内存日志上计算这些投影，之后的摘要增量推进；这次计算在单行的同步工作内进行，`listWorkSliceMs` 无法切分它。

Client 列表行和驻留 Session 使用当前 `sessionListMetadata` 投影纠正过期的空白会话提示；最近活动时间取摘要时间戳与投影中最后一次用户提示词时间的较晚值。当 SessionManager 在列表行到达前创建实例时，会使用已保留的该 Session 元数据对账空白状态。因此，即使旧列表响应仍将已有对话标为空白，新会话操作也不会复用已经打开过的对话。

`session.create` 返回一个用于新对话的 Session，响应指明实际使用的 Session。请求指明的 `sessionId` 在满足以下条件时被复用：仍为空白（尚未开始任何轮次）、属于请求的目录、是请求的工作区中未归档的成员，且未被其他写者占用；活动 Session 原地复用，持久化 Session 被恢复并持续持有其写锁。被复用的 Session 运行请求的 `agentPreset`，请求未指明时运行配置的默认 preset：不解析它记录的 preset，变更在 Agent 发布前记录为 `agent-preset/selected`。指明的 Session 若已开始、不满足工作区归属，或被其他写者占用，则保持不变，改为新建 Session。没有对应已存储 Session 的 `sessionId` 成为新 Session 的标识。指明其他目录中的 Session 返回 `session/conflict`，指明由 subagent 路由拥有的 Session 返回 `session/agent-busy`；这两项检查先于 preset 解析。记录目录的符号链接写法指向同一目录。指明同一标识的创建请求按到达顺序执行，preset 解析也包含在内，每个响应报告其自身请求完成时该 Session 运行的 preset。`session.list` 根据缓存元数据列出持久化空白会话，不打开冷日志正文。

Client 列表刷新保留未变化的行对象，并在顺序和值均相同时复用条目数组。每行的 `retainedBy` 包含正数的本地引用来源计数，Host 元数据刷新不能覆盖它们。缓存成员检查使用每次刷新构建的 ID 集合，因此对账成本随当前列表和保留缓存的规模线性增长。 Host 摘要更新会替换运行状态与 Agent 可用性；本地 create/fork 响应只补充已有行缺失的元数据。仅由目录声明的 child 行使用其直接子项创建时间作为 `updatedAt`；已加载目录只在恰好一个 parent 声明该 child 时补齐缺失的 parent 与 `origin`，绝不替换行内权威 parent。普通 Session 被移除后，仅在目录仍有子项时保留其投影 store。

后台 job 的名册行与观测流属于 [`dsh-api-job-controller`](../job-controller/README.zh.md)；控制流只承载投影。

投影读取独立于其值保留加载与失败状态。单次读取是有界的：未在截止时间内结算的传输会落入可重试错误，而非 live Session 的 null 响应会保留缓存的检查点值，使持久目录绝不会塌缩。重连会把保留的值作为临时的 cached 值继续显示，取消上一连接的读取，并从新的 control baseline 对账父 Agent 目录：baseline 覆盖的父项直接播种而不读取，未覆盖的父项才发起一次条件式 `session.projections` 读取。实时成员更新通过 control stream 到达。父 Agent 可用性来自 Host 摘要，在收到对应摘要或成功的列表 baseline 前保持未知。地址查找直接解析投影中的子项，不会选择它们或创建 scope。

已受理的提示词与已观察到的运行，会使客户端展示转换跨列表刷新、重连及 Session 对象替换保留。Manager 按 Session id 保留这些观察；它们不证明持久历史已经产生。草稿、投影存储和侧边栏展示规则保留原有行为。[blank 回退修复决策](../../../.agents/notes/implemented/bug-fix/2026-09-15-client-session-blank-reconciliation.zh.md) 定义保留期限及迟到响应处理。

Client 适配器提供 `SessionEventStream`，即绑定到一个普通 Session 或 direct subagent address 的 Gateway `RemoteJournalStream`。它在读取首个 page 前打开 follow，只发布连续的 `replace`、`prepend`、`resume`、`append` 与 `settle-assistant` 变更，并通过 tail page 修复重连或 seq 缺口。重连会把最后接受的持久 seq 作为可选的 `afterSeq` 发送；能够继续该日志的 Host 会在现有 `snapshot` 帧上返回 `resumedFromSeq` 与密集后缀，Session 将其追加，同时保留窗口头部、`baseSeq` 与 `hasMore`。忽略该字段的 Host 返回普通完整快照；格式错误的后缀会用一次完整快照重试，而位于保留 cursor 之后的完整快照会替换窗口，不会使 stream 失败。向后分页有两个动词：`loadOlder()` 拉一页按轮次开头对齐的历史，而 `loadThrough(seq)`——轮次跳转加载器——按轮次开头对齐页面循环拉取直到窗口覆盖目标 seq，重复调用会下调共享目标，遇到无进展的页即停止，忙碌状态复用同一个 `loadingOlder` 快照位。Web 适配器显式选择接收无 cursor 的 Assistant frame：每个 opening 携带活跃 attempt 的 `startedAfterSeq`、`nextIndex` 与紧凑 stream，每个 stream member 都成为排在持久 cursor 之间的 Client-only `assistant/live-chunk` 条目。Host 会随该 baseline 捕获 follower 本地到达序号，并抑制该 cut 及之前的 buffered frame；replacement Agent 可以从 revision 一重新开始。活跃 opening 之后到达的持久 `assistant/message` 或 `assistant/attempt` 只有在其 seq 晚于 `startedAfterSeq` 且轮次与步骤匹配时才会保持暂存；匹配的 end type、seq 与 index 会发布持久条目。成功消息的瞬态 row 保留到所属 `step/end`，让待派发工具的身份持续可用；失败或中断的 settlement 立即移除对应 row，同一步骤中更早的 retry 仍然保留。已知 attempt 的 revision、密集 index 或 settlement 缺口会重新打开 follow；若 controller 错过 start，则忽略 unknown-attempt frame，并正常发布其持久 settlement。Abandoned end 会发布不含持久条目的 settlement delta，使瞬态 row 立即退出。持久缺口修复 page 不携带 Assistant baseline，因此 held notification 会重新打开 follow 一次，以取得配对的 page 与 baseline。每条历史 record 只覆盖自身的事件 seq。业务、persistence 或无法恢复的连续性错误会终止 stream，只有物理载体断开才触发自动恢复。`SessionControlStream` 是 Gateway `RemoteSnapshotStream`；每代都以完整的进程本地 baseline 开始，因此重连会对账 projection 状态，而不会把瞬态值当作 durable event。每次 Host generation 就绪时，同步的 Client 订阅会先把保留的投影值降级为临时 cached 值，再刷新查询并重新打开 control stream，其中也包括 control baseline 中没有列出的 Session。降级值保持可见，但会让位于新 generation 的任何写入，因此失效的 generation 不能压过新 baseline。首次 control stream 会等待 generation 就绪，确保其 opening 值不会先于对账到达。上一代尚未完成的 list 响应无法重新发布这些值。同一 generation 内，延迟到达的 control baseline 不能覆盖或清除较新的 sequenced 值，无论它们来自活 Session 的 list block、history page 还是 frame；冷 Session 从 projection cache 看出来的 cached list block 则不论水位都让位于建连 Session 的 baseline。持久 `inbox` 投影通过与其他投影相同的冷读取和重连路径传输两份待处理列表。Client Agent 上下文提供独立 [`fileUpload`](../../client/file-upload/README.zh.md) 服务使用的身份；Session 对象提供生命周期、prompt、queue 与历史操作，不提供文件传输。

Session 对象还承载本地提交回显：`session.beginSubmission` 在调用方序列化与发送提示词之前登记一条回显，Host 接收该提示词后，Session 才把它公开在 `SessionSnapshot.pendingSubmissions` 中；`prompt` 的回执和带有该请求 id 的 `inbox` 行都能表明已接收，以先到者为准。因此会话 UI 从接收起显示消息，直到它的持久条目渲染出来，Chat 和 QueueDock 也从对应的 Inbox 行到达起就把它排除。新会话从空白进入 engaging 也发生在这次接收时。回显按顺序存放图片预览与持久文件引用。Session 根据当前运行状态与请求的投递模式推导其 `transcript`、`queued` 或 `steering` 位置，并保留该位置直到展示接管。提示词的 `requestId` 是关联标识：Host 把它回显为 durable user source 的 `rpcId`，`inbox` 投影中的待处理消息也保留同一 source。排队回显在队列接受后延迟一个动画帧退休；Chat 回显遵循下述入档规则。尚未入档的回显在带标识的提示词失败或被放弃时立即退休。销毁时保留已观察到的入档结果，其余未结算提交按 failed 退休。接收时触发一次 `onAccept`，与公开回显处于同一次更新，让发送方与回显同时结算输入框。每次退休恰好触发一次 `onRetire`；observed 退休还会携带有序的持久附件引用，让发送方释放或移交已发送的附件。回显只存在于 Client 内存；刷新与重连只从持久事件重建会话。


正常在线时，transcript 与 steering 回显在 Inbox 接受与领取期间留在 Chat，直到持久消息到达。本地 Chat 消息入档后，其身份保留到 Inbox 水位覆盖 next-turn 或 next-step 领取序号：Chat 已显示真实 Node，而 Chat 与 QueueDock 排除匹配的旧 Inbox 行。其他排队消息照常显示。新的 follow 基线会将已有接收回执的回显按 observed 撤去，使用已接受的附件引用完成结算；尚未确认接收的提交继续保留。待处理或已入档的消息随后由 Host 数据呈现。在领取与入档之间重连时，气泡可能短暂消失；撤去回显只确认接收，不代表执行或失败。

面向用户调用的 `skills/list` 元数据包含胜出提供方可选的指令文件 `path`。输入框可据此预览文件，无需加载每个 skill 的正文或激活冷态 Agent。

Fork 将 `atSeq` 选定的含边界事件前缀（包括开放轮次内的截点）复制到不带 `parentSession` 的独立 Session。客户端占位项同样省略 `parentSessionId`；列表缩进仅适用于 subagent 来源的行，历史普通 fork 即使保留父 ID 也不缩进。工作区绑定及可选标题递增使用本次操作选定的源会话；递增时会跳过其他由 Host 列出的标题已使用的编号。子会话在合成的 fork 结果和结束事件之前记录继承标记。省略 `atSeq` 时选择最近已结束轮次及其独立尾部，在下一轮次或排队输入之前停止；不存在的事件会被拒绝。聊天操作选择已结束轮次。

恢复会话时若已有写句柄占用，返回 `session/writer-held`，并携带会话 id；其他恢复失败仍返回 `gateway/internal`。

`loadThrough(seq)` 在共享目标被覆盖或加载结束前私下保留较早页面，随后把成功取得的页面按顺序作为一次前插发布。历史加载期间实时事件仍然可见。后续页面失败时保留已成功取得的部分；历史窗口被替换时丢弃被替换窗口的暂存页面。普通 `loadOlder()` 准备并消费 Host 选取的一页；传入 `{ deferConsumption: true }` 时保留这一页，直到 `consumeOlder()` 同步发布。暂存页阻止重复普通请求，但不阻止实时事件。`historyLoadStatus` 区分 `idle`、`loading`、`pendingConsumption` 和 `error`；`loadingOlder` 从 `loading` 派生，包含 Turn 跳转。失败和无进展页面允许明确重试，不伪装成历史耗尽。`historyWasPartial` 在客户端 Session 生命周期内记住可见窗口曾不完整，重连保留，但不持久化呈现状态。

Client 的首次 `follow`、重连首屏与 `loadOlder()` 至少请求 50 条以 append 方式追加的 `user/message` 和 `assistant/message` 事件，并向前跨过至少两个 `turn/start`，其中包含已加载窗口开头尚未补齐的轮次。Host 在首次同时满足两个下限的轮次开头停止；若先达到 500 条计数消息或历史已耗尽，则立即返回。Steering 不增加轮次分界。区间内的其他事件随页返回，但不计入消息预算。分页和 follow 请求可选的 `turnWindow` 在 `maxMessages` 上限内指定这两个下限。`loadThrough()` 复用相同规则，仅将每页消息数下限设为 200；500 条上限不限制整次跳转。不带 `turnWindow` 的请求保留按消息对齐的分页方式。

队列编辑仅允许用非空文本替换待处理内容。

`session.attachment` 接收 `{ sessionId, attachment: ImageAttachmentRef }`，并把完整引用交给 `AttachmentStore.readImage()`，不读取或遍历 Session 历史。Client 通过 `session.readAttachment(ref)` 传入消息中的引用。连接身份认证和 Gateway 权限检查仍然适用；`sessionId` 为该接口的权限检查指定 Session 资源。授权通过后，处理函数不检查该 Session 是否存在，也不会仅因其不存在而返回 `session/not-found`。获准调用的身份可以读取同一存储中的任意图片，包括仅被其他 Session 引用或未被任何 Session 引用的图片。响应在把 ID、媒体类型、字节数、宽度和高度与存储字节校验后，保留传入的引用。可选的 `name` 和 `originalDimensions` 作为调用方提交的显示信息原样返回，不根据文件校验。对象缺失或无效时返回明确的附件失败。Client 的历史图片缓存按 Session 和附件 ID 保留一份结果与浏览器 URL。

本控制器通过 `ctx.plugin` 组合 `ArchivedSessionGate`：在 Agent 注册表、Session store 与 Workspace 注册表就绪后加载，随控制器一起释放。它的 `agent/pre-step` 监听器会拒绝为已归档会话或其子代理子孙——沿可用的 Session header 读取，从不包括 fork——提出的步骤，因此迟到的唤醒投递会让该回合以 `blocked` 收口而不发出模型请求；取消归档即为整条血缘解除门禁。Subagent runtime 另行检查保留的创建祖先，覆盖中间创建者已离线的托管后代。已归档会话仍在跑的工作由各自的 owner 通过 Workspace 注册表的归档准入（[接缝](../../workspace/workspace/README.zh.md)）报告与停止：运行中的回合由 [Agent 注册表](../../core/agent/README.zh.md)负责，所属任务由[任务注册表接缝](../../jobs/jobs/README.zh.md)负责，子代理子孙由 [Subagent](../../subagent/subagent/README.zh.md) runtime 负责，提醒由 [Schedule](../../schedule/schedule/README.zh.md) 插件负责；本控制器自己不报告任何内容。

<a id="client-references"></a>
## Client 引用

`sessions.retain(target, { source, connection?, facets?, signal? })` 立即获取一个精确 Client generation 的引用，并启动其共享的首次历史打开。目标是已知 Session id 或持久的直接父子 subagent 地址；Host 在打开历史时校验显式地址。返回引用支持幂等的 `release()` 和 `Symbol.dispose`；其 `ready` Promise 跟随共享的 `Session.open()` 结果，并在该次尝试结算时解析为确切 binding，包括 Remote failure 以 `openState: 'error'` 表示的情况。仅当 `Session.open()` 拒绝、等待方取消或引用提前释放时，`ready` 才拒绝。取消一个等待方不会取消其他 owner 的打开。`sessions.using(target, options, operation)` 等待该次结算，持有引用直到回调结束，并传播被拒绝的就绪与回调失败。

引用保活本地会话数据、作用域 Context 和历史流，不保活 Host Agent。普通 Session 不因保留引用而添加目录行。已保留且具有明确直接父子地址的 subagent 即使尚未收到父目录，也会保留兜底行并通知列表读取方；这些行不加入 Host 列表成员集合。Fork 标题设置直接发送 rename 并应用返回的标题投影，不 retain 子会话，也不打开其历史。最后一个引用释放时，generation 先退出可访问映射，再执行清理；后续获取可以为同一 id 创建新 generation。`binding(id)` 和 `scope(id)` 只借用已有 generation。`retainInfo(id)` 独立于目录成员关系观察稳定的只读来源计数，不执行历史 I/O。消费方来源键可通过声明合并扩展；导航和完成确认属于 UI 消费方，不属于本控制器。每个引用都保活 Session 对象及其作用域。`connection` 默认为 `true`，同时保活 Session 自己的事件连接及其维持最新的事件窗口；没有引用保留连接时，Session 断开连接、清空窗口并保留发送回显等本地状态，下一个保留连接的引用按首次打开的流程重新连接。`connection: false` 的引用在 binding 建好时即就绪。`facets` 指明由 owner 声明、基于这些数据的计算，例如 `conversation`。连接仍在而最后一个子要素被释放时，Session 只让按 Turn 对齐的最后一页可见，更早的条目由其事件流留在内存里，读页时先从本地返回、不发请求，用完后再走 Host 分页。owner 通过声明合并扩展 `SessionRetainFacetMap`；只有值为 `true` 的键才被保留，该集合在引用生命周期内固定，`retainInfo(id)` 在 `retainedFacets` 中报告各子要素的正计数，在 `connectionCount` 中报告保留连接的引用数，为零时字段不存在。控制器只计数，不解释子要素含义或其依赖。所有权与清理规则见 [Client 会话引用](../../../.agents/notes/implemented/architecture/2026-09-15-client-session-references.zh.md)。 模式未知的子代理地址允许读取历史，但仍校验直接父级的一致性；访问权单独按子 Session 检查。成功恢复 descriptor 后确定展示模式；失败只影响该子会话。控制请求仅携带目标 id，由 Host 检查是否支持继续执行。Client 快照仅保留子代理地址；是否能接收续接输入由运行时校验。

`@deepseek-ai/dsh-api-session-controller/client/directories` 导出无运行时导入的目录读取函数，客户端插件内联它们而不是导入本插件的 bundle：`selectSessionDirectory(state, sessionId)` 从列表快照选出 Session 的目录（投影的 `workingDirectory`，否则为该行的 header 目录），供 `useSessions` 选择器使用；`sessionDirectory(sessions, sessionId)` 在手势发生时先读已连接 Session 的投影面、再读列表快照。文件视图、地址基准、在应用中打开操作和相对路径都使用这个目录。

<a id="session-media-references"></a>
## 会话媒体引用

当 `connection`、`fs` 与 `attachments` 均被组合时，`SessionMediaReferences` 在鉴权 `connection.fetch` 通道上挂载 `GET|HEAD /api/file?path=<绝对路径>`。它通过 `ctx.fs` 读取普通文件，包括已注册工作区之外的临时路径与远程提供方中的文件。目录包含关系与 MIME 类别均不限制访问；`mime-types` 提供响应类型，未知扩展名使用 `application/octet-stream`。GET 复用 `readBytes` 执行读取前及读取中的字节限制；HEAD 只读取元数据。所有文件均使用 `ctx.attachments.imageLimits.maxImageBytes`（通常为 50 MiB）；超过此上限返回 413。`v` 参数与文件当前 `ctx.fs` 版本不同（包括没有该参数）的请求，会收到 `private, no-store` 的 302，跳转到只含 `path` 与当前 `v` 的同一路由；版本化响应为 `private, max-age=31536000, immutable`，因此浏览器在文件变化前复用缓存内容，私有文件内容可能进入浏览器磁盘缓存。响应包含完整文件，忽略 Range，并携带 `nosniff` 与沙箱 CSP，使直接打开的 HTML/SVG 无法以 API 源身份执行脚本。客户端重写位于 `ui-chat`（`AssistantMarkdown`）；音视频文件响应已可用，Markdown 音视频播放器节点仍是独立工作。

`buildModelCatalog` 投影实际请求输入种类：解析出原生文件描述符的确切模型会在 `inputModalities` 中获得获准的种类（`pdf`、`audio`、`video`），而只有目录或端点公开的模态仍留在 `advertisedInputModalities`。路由上的其他模型不会获得这些种类，也不会查询厂商徽标、端点或模型名。GUI 模型选择要求确切提供方／模型对出现在可用目录中；不可用的选择以 `session/model-unavailable` 拒绝。提示词准入保留已保存的路由，不按目录可用性阻断发送，由请求执行报告凭据缺失或模型不可用。`initializeDefaultModel()` 在账号登录后、其他提供方均未配置 API key 时，将第一个可用账号模型保存为默认模型；凭据检查使用已配置的引用，不依赖模型是否可用。提供方没有可用模型时，初始化以 `session/provider-models-unavailable` 拒绝。可用性变化不会替换模型或改写会话选择。

`selectModel` 成功返回表示会话模型选择已记录，不等待默认 profile 设置保存。循环注册该投影；变更从下一个步骤开始生效，已准备的步骤保留捕获的选择。默认设置在后台按提交顺序保存；保存失败会记录警告，并保留会话选择。尚未记录选择或请求的会话通过 `AgentOptions` 的动态访问器读取最近一次成功保存的默认值。显式选择即使与默认值相同也会记录。省略推理强度会清除显式强度，让每次请求使用适配器默认值。

<a id="session-projection-backfill"></a>
## 会话投影回填

当 `connection`、`sessionQuery`、`sessionPersistence`、`sessions` 与 `sessionProjectionCache` 均被组合时，`SessionProjectionBackfill` 在同一鉴权 `connection.fetch` 通道上挂载 `POST /api/session-projections/backfill`。它运行 [`dsh-session-query`](../../session-query/session-query/README.zh.md) 的宿主内重建：JSON 请求体可带可选 `keys`（存量记录必须已提供哪些投影 key 才跳过该会话）、`delayMs` 与 `limit`，成功响应为 `{ ok: true, report }`，含折叠、实时、已服务、缺失、不支持与失败的计数。影响范围仅限于每个被折叠会话的一条派生缓存记录：本轮绝不写入 Session 日志，也不产生任何模型可见变化；已挂接的会话会被跳过，因为其检查点由自身写入路径负责，而任一上限都让本轮可续跑。格式错误的请求体以 `400` 拒绝；单个会话的读取或写入失败会被隔离并计入报告，而任何会话之外的失败（例如语料库列表读取）会拒绝该请求。

-----

<a id="operator-context-repair"></a>
## 操作员上下文修复

`contextRepairPreview` 与 `contextRepairApply` 让已认证操作员修正一条活动模型生成上下文消息中的一行，而不重写持久历史、不追加通用事件，也不暴露模型工具。可修复目标是 source 为 compaction 检查点或 Enpoi keeper 检查点的活动 surface `user/message` 节点。每次 preview 与 apply 都通过 Gateway 的已认证操作员面寻址 Session；两者都不调用模型。wire 契约是 `SessionContextRepairTarget`、`SessionContextRepairPreviewRequest`/`Value`、`SessionContextRepairApplyRequest`/`Value`、`SessionContextRepairReceipt` 与进程内 `SessionContextRepairCommittedEvent`；不透明的 `ContextRepairPreviewId` 与 `ContextRepairFingerprint` 把一个 apply 绑定到其 preview。

compaction 检查点修复是有界修正，不是通用变更：它在轮次之间运行，只替换恰好一个当前检查点节点，保留该节点的 `compactionId` 与 `sourceCommandId`，并在 `sourceEventSeqs` 中引用它。它不打开 compaction 标记对，也不创建新检查点；新检查点仍需要完整的 `compaction/start` → summary → replacement → `compaction/end` 事务。该修正复用既有 `user/message` 与 `compact-checkpoint` 词汇，不新增事件类型、schema 字段或格式版本，原始事件仍保留在日志中。

### 预览精确变更

`contextRepairPreview` 是只读操作。它接收 Session id、目标 surface seq、从零开始的文本块索引、完整块与唯一旧行的 SHA-256 摘要，以及一条替换行。目标必须是活动 surface 节点，块文本必须匹配给定摘要，旧行必须恰好出现一次且非空，替换内容必须是一条不含 CR、LF、NEL 或 Unicode 行分隔符的非空行。替换文本默认上限为 16,384 个码元。

预览会把日志重放到一个 detached Session，并验证替换落在同一 surface 位置且不移动任何其他节点。它还会带 Session 的消息投影，通过 `validateCompactionEvents` 重放完整当前日志加拟议事件，因此违反不变式的拟议 compaction 流会在任何追加或 preview token 存在之前被拒绝。它返回不透明的一次性 preview id、计划指纹、捕获的 head seq 与 SHA-256、前后派生上下文投影（活动 seq，以及每条消息的 role、source kind 与内容摘要，绝不含消息正文），以及最小旧行/替换行 diff。提供的 `expectedHeadSeq`/`expectedHeadSha256` 对必须匹配当前 head，且必须成对给出。计划默认在进程内存中保留 5 分钟，最多保留 32 个；未知、过期或已消费的 preview 都会在任何写入前被拒绝。

### 在 Agent maintenance 下应用

`contextRepairApply` 只接受 Session、preview id 与指纹；替换文本来自已保存的计划。token 会在任何写入前被消费，每个 Session 同时最多一个 apply 在途，且 live 根 Agent 必须空闲、没有待处理 inbox 工作、审批或运行中的后代。subagent Session 会被拒绝。apply 在 `Agent.runMaintenance` 下运行，重新校验同一 head、目标块、目标 source 与活动 surface，并在修复前 flush 之后再次检查这些条件。

追加之前，控制器解析规范持久化制品，核对提供方解码 head 的 seq 与 SHA-256 是否匹配预览，并把制品复制到仅所有者可访问的私有备份目录，在提交前将所有新建祖先目录条目一直 fsync 到最深层的已存在祖先目录。备份根默认是 `$DSH_HOME/backups/context-repair`；它必须是绝对路径或 `~/` 前缀，不能是 harness home 本身，也不能与 Session 日志树重叠。复制使用不跟随符号链接的源描述符、默认 256 MiB 字节上限，以及前后 device、inode、size 与修改时间检查。`prepared` 回执在追加前记录旧行、替换行与制品身份。

追加是一条 `user/message`，携带 `surfaceOp: { op: 'replace', startSeq: target, endSeq: target }`，因此只替换一个生成节点，被引用的 source 链保留在 `sourceEventSeqs`。追加后，控制器发出可选的进程内 `session/context-repair/committed` 通知。它不是 Session 事件，不新增日志记录；当前 keeper 不需要它，因为每次唤醒与缓存命中都会读取权威的 active keeper 消息。控制器随后验证模型 surface 未改变，执行追加后的持久化 flush，并写入 `applied` 回执。追加已提交但持久化屏障失败时，返回状态 `partial`、原因以及用于显式操作员回滚的 prepared 回执路径；`applied` 回执写入失败时返回 `applied` 并附带 warning。响应绝不断言追加、flush 与回执写入之间的原子性。

失败使用稳定代码：目标不合格或 preview 已消费返回 `session/context-repair-invalid`；预期或解码 head 变化返回 `session/context-repair-stale`；另一个 apply 或 Agent 正持有 Session 时返回 `session/context-repair-busy`；挂载的后端无法暴露规范制品时返回 `session/context-repair-unsupported-persistence`；任何追加前的备份失败返回 `session/context-repair-backup-failed`；计划被接受后的失败返回 `session/context-repair-failed`。请求快照语义不变：`requestSnapshot` 仍报告最近一次主模型请求，修复只在后续请求发送后影响派生上下文。

<a id="configuration"></a>
## 配置

| 字段 | 默认值 | 含义 |
|---|---:|---|
| `nativeOpen` | 平台探测 | 是否能把 Session 工作区路径交给原生桌面打开器 |
| `listWorkSliceMs` | `16` | 列表工作时间片，单位为毫秒，取正整数；在完整条目之间检查 |
| `sessionFollowBufferMaxItems` | 16384 | 客户端未拉取期间，单次 follow 生成保留的实时条目数 |
| `sessionFollowBufferMaxBytes` | 8 MiB | 单次 follow 生成在接受新快照前可保留的估算字节数 |
| `sessionFollowResume` | true | 是否允许用持久后缀回答客户端持有的 follow cursor，而不是完整快照 |
| `sessionFollowResumeMaxEvents` | 2048 | 单次 resume 的 follow opening 最多携带的密集持久事件数，超出则回退完整快照 |
| `contextRepairBackupRoot` | `$DSH_HOME/backups/context-repair` | 私有备份与回执目录；只接受绝对路径或 `~/`，不能是 harness home 本身，也不能与任何 Session 日志树重叠 |
| `contextRepairPreviewTtlMs` | 300000 | 单个已准备上下文修复 preview 计划的生存期 |
| `contextRepairPreviewMaxPlans` | 32 | 每个控制器保留的已准备上下文修复计划上限 |
| `contextRepairMaxArtifactBytes` | 268435456 | 单次修复备份复制的规范制品字节上限 |
| `contextRepairMaxReplacementChars` | 16384 | 单条替换行的码元上限 |
| `contextRepairMaxPreviewBytes` | 524288 | 返回给操作员的序列化 preview 字节上限 |

生成的[配置目录](../../../docs/config-catalog.zh.md#deepseek-aidsh-api-session-controller)是所有受支持字段及其 JSDoc 的完整来源。

每次 follow 生成都会限制客户端未拉取期间保留的实时条目。快照之后安装监听器之前追加的事件从 Session 日志回放，绝不入队，因此慢速的打开传输不会为持久历史额外占用 Host 内存。瞬时 Assistant 帧与客户端未消费期间追加的事件共享同一上限：`maxItems`（默认 16384）和 `maxBytes`（默认 8 MiB），以 `DEFAULT_SESSION_FOLLOW_BUFFER_LIMITS` 导出，并可通过 `sessionFollowBufferMaxItems` 与 `sessionFollowBufferMaxBytes` 配置；`SessionHistoryController` 接受经过校验的替代值。超出任一上限时会丢弃已保留条目并结束该 follow 生成，客户端随后的载体重试会打开新快照，因此不会有事件被静默跳过。

follow opening 会把客户端最后接受的持久 seq 作为可选的 `afterSeq` 携带。只有当该 seq 位于当前仅追加日志内、该下标处的密集日志事件仍携带同一 seq，且后缀长度不超过 `sessionFollowResumeMaxEvents`（默认 2048，以 `DEFAULT_SESSION_FOLLOW_RESUME_MAX_EVENTS` 导出）时，Host 才会 resume；其余情况返回普通完整快照。resume 从持久日志而非 follow buffer 读取后缀，因此重连不会增加 Host 保留。`sessionFollowResume: false` 会在不改变 wire 的前提下禁用 resume 路径。Revert、compaction、surface replacement、repair 与 migration 事件都是普通追加事件，会出现在后缀中；快照的持久 revert fold 以 resume cursor 为切点。

-----

Blockquote 作为普通 prompt 文本传递，不携带 quote 元数据。本地提交回显与持久消息使用同一文本渲染规则；队列编辑替换 content，同时保留 prompt 关联信息。

空的 `prompt.content` 数组仅在普通 Session 空闲、最新失败符合继续条件且使用 queue 模式时请求新轮次。待消费的用户输入阻止准入，非唤醒的注入上下文保留。`conversationContinuation` 提供共用的六码手动策略，独立于提供方重试配置。输入遵循普通 inbox 和 Loop 准入，记录带 `source.kind: 'retry'` 的空 `user/message`；输入身份与调用方元数据用于去重和恢复。仅含空白的文本块仍无效。

<a id="model-experience"></a>
## 模型体验

无；任何模型可见效果都由被调用的 Agent 命令负责。

#### KV Cache 影响

无直接影响；模型请求仍由 Agent 和 LLM（大语言模型）包拥有。

## 已知限制与延期工作

<a id="known-limitations-and-deferred-work"></a>

- 单个摘要、查询提供方自身的枚举、最终排序和响应序列化都可能超出列表时间片目标；它不是 Host 延迟的硬上限。
- 图片字节上限不校验解码后的尺寸或像素数。
- follow 恢复失败会对调用方可见，而不会无限重试。
- 浏览器原始字节上传使用一次不带断点续传偏移的流式 HTTP 请求；重试会从第零字节重新传输整个文件。
- Fork 标题递增会在 Host 规范化候选标题之前，先将其与客户端列表比较：同一来源的并发 Fork，或被 Host 按字节上限截断的标题，仍可能产生重复标题。
- 文件引用补全使用共享 Agent lookup，因此可能恢复冷 Session；`skills/list` 目录是不激活 Agent 的 skill 元数据读取路径。
- 受理/运行的展示记忆只存在于客户端内存，页面重载后即丢失。
- 该记忆不在 tab 之间共享：同一会话可能在一个 tab 中已转正，在另一个 tab 中仍显示为 `New Session`。
- 迭代恢复（`revertIterationRestore`）需要 live Agent；无 Agent 的冷恢复被延期。◀ x/y ▶ 预览只携带文本——媒体仍以附件 id 引用。
- 日志轮转/GC 尚未实现。未来任何裁剪、轮转或清理都必须在持久日志上计算 `computeRetentionPins`，并让每个候选删除经过 `assertRemovalSafe` / `retentionGuardOf`；该守卫拒绝被固定的 `revert/iteration` 与 `revert/branch` 字段、每个 live surface 节点的 `sourceEventSeqs`、每个 `image/offload` 决策及其目标、每个 `compaction/summary.shadowedSeqs`、每个压缩检查点引用，以及每个 `revert/state` 边界目标。未经该守卫的清理不得发布（DESIGN §4.10/§1.4 I1）。
- `verifyLog` 与 `repairLog` 作用于派生视图：修复会在那里重建折叠并中和悬空引用，但持久事件永不重写，因此修复后的 Session 在下一次 `verifyLog` 中仍会报告其原始损坏。
- 上下文修复只支持一个活动 surface 节点内的一条生成上下文行。它需要 live 空闲根 Agent，以及能暴露规范制品的持久化提供方（`resolveCurrentLog`）；没有该方法的后端返回 `session/context-repair-unsupported-persistence`。
- 上下文修复的 apply fencing、preview 计划与 committed 通知都是进程内的。写入同一 Session 的第二个进程由 head 检查发现，而不是共享修复锁。该通知是可选的，当前 keeper 并不使用：修复连续性来自权威的 active keeper surface，因此不需要监听器或 version 提升。原始 `state/checkpoint` 展示（例如 Watchtower State）可能落后到下一次真实刷新；这只是展示延迟。
- 修正后的 compaction 检查点日志需要具备匹配修正规则的读取器。较旧 V4/V5 读取器会把它当作缺少匹配 `compaction/start` 的检查点替换而拒绝；请用当前读取器重开。兼容性说明由 [V3-to-V4 关系契约](../../session/session-format-v3-to-v4/README.zh.md#known-limitations-and-deferred-work) 拥有。


<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者工作上下文——点击展开</summary>

无。

</details>
