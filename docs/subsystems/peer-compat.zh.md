# 对等与同步兼容性

[English](peer-compat.md) | 中文

设备到设备配对与选择性同步会协商**三个相互独立的编号**。release 字符串仅用于显示，绝不决定一次调用是否被允许。

| 编号 | 所在位置 | 含义 |
| --- | --- | --- |
| `wire` / `minWire` | `packages/api/peer/src/connections/sync/formats.ts` | 对等请求协议。`wire` 是本构建写入的版本；`minWire` 是它接受的最旧版本。 |
| 每类别 `v` / `min` | 同一模块中的 `SYNC_FORMAT_VERSIONS` | 某个同步类别写入的值格式（`v`）与它能解码的最旧格式（`min`）。每个类别都在这一张表里声明。 |
| release | `HARNESS_VERSION`（`packages/api/peer/src/version.ts`） | 在 UI 中展示的包版本字符串。从不用于协商。 |

## 描述符交换

配对与同步载荷携带一个可选的 `compat` 描述符：

```ts
{ wire, minWire, formats: { [category]: { v, min } }, release }
```

它出现在：

- 密封的 `/api/connections/pair/verify` 响应中，
- 每个密封的 `/api/connections/pair/*` 控制体，
- `syncManifest` 响应以及 `syncPull` / `syncPush` 请求。

对端最近的描述符存放在配对条目旁（`invites.json → meta[deviceId].peerCompat`）以及该配对的同步状态中。`pair/list` 将其 release 暴露为 `peerRelease`，将协商结论暴露为 `compat`。

## 协商规则

- 整对 wire：当 `peer.wire < minWire` 或 `wire < peer.minWire` 时不兼容。配对、在线状态与最后可见时间仍然工作；同步与对等调用会以 `peer/version-incompatible` 和一条人类可读消息被拒绝。
- 类别：`effective = min(mine.v, theirs.v)`。
  - `effective` 低于任一方的 `min` → 该类别变为 `paused-incompatible`，原因会指明哪台设备需要更新。
  - 未列出某类别的对端被视为不支持该类别；该类别永远不会被发送。
  - 其他类别继续同步。
- 比本构建更新的对端会产生 `degraded`：双方都使用本构建仍能读取的最高版本。
- 没有描述符意味着旧版对端（`wire: 1`，每个类别 `v: 1, min: 1`），这让 2.8–2.13 的设备保持原样可用。

## 编解码规则

`SYNC_CODECS[category].encode(value, targetVersion)` 写出对端能读取的形状；`decode(value, fromVersion)` 把对端的值转成本构建的形状。版本 1 是恒等变换。

提升某个类别时：

1. 在 `SYNC_FORMAT_VERSIONS` 中递增 `v`。
2. 为每个仍受支持的版本增加一条降级编码分支。只丢弃目标版本不理解的字段；为旧对端丢弃的字段在本地仍会保留，因为本地基线是用完整值写入的。
3. 只有遇到真正无法读取的旧形状时才提高 `min`。这会让旧对端上的该类别暂停，而不是发送它们无法解析的内容。

传入的值会在 `settings.mutate` *之前*按本地类别格式校验。无法解码或无效的条目会连同原因被隔离在该配对的同步状态中，并计入 `sync.status`；它们永远不会被应用，也永远不会让引擎停止。其他方面有效条目上的未知字段会穿过设置写入被保留，因此能够往返而不产生哈希乒乓。
