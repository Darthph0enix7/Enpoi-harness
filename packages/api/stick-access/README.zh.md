---
description: "USB 棒访问审批：棒卡片、所有者邀请、签名访问授权、机器 ID 哈希、比对码，以及所有者端与棒端服务。"
kind: "package-reference"
---

# @deepseek-ai/dsh-api-stick-access

[English](README.md) | 中文

## 概述

批准 USB 棒所在 PC 的远程访问，同时不让棒获得所有者设备的会话访问权限。所有者从卡片注册棒，每个棒最多看到一个待处理请求和短比对码，并签署绑定棒与 PC 哈希机器 ID 的授权。棒只在内存中验证授权，仅在授权有效时挂载中继接收器，绝不把授权写入磁盘。撤销会删除授权、通知棒、关闭链路并移除配对条目。

## 目录

- [使用此包](#use-this-package)
- [理解实现](#understand-the-implementation)
- [进一步探索](#further-exploration)
- [模型体验](#model-experience)
- [已知限制与后续工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="use-this-package"></a>
## 使用此包

在所有者设备上挂载所有者服务，并在棒上构造 `StickAccessClient`。

### 何时选择

当 USB 棒需要向所有者设备请求其所在 PC 的访问权限时选择此包。它不是通用配对替代品：普通设备配对保留现有凭据和会话访问权限。

### 最小配置

```yaml
- id: stick-access
  plugin: "@deepseek-ai/dsh-api-stick-access"
  config:
    relayUrl: wss://relay.enpoi.vip
    storeDir: ~/.dsh/stick-access
```

| 字段 | 默认值 | 含义 |
|---|---|---|
| `relayUrl` | 省略 | 中继 WebSocket URL；省略则保持中继停止。 |
| `storeDir` | `$DSH_HOME/stick-access` | 棒与授权目录。 |
| `connectionsDir` | `$DSH_HOME/connections` | 连接状态目录。 |
| `identityPath` | `$DSH_HOME/connections/identity.json` | 所有者身份文档。 |
| `pairsDir` | `<connectionsDir>/pairs` | 配对条目目录。 |

生成的[配置目录](../../../docs/config-catalog.zh.md#deepseek-aidsh-api-stick-access)是每个可接受字段的完整来源。

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>实现内部细节 — 点击展开</summary>

`card.ts` 负责严格的 `enpoi-stick:v1:`、`enpoi-stick-owner:v1:` 和 `enpoi-stick-invite:v1:` 编解码。`grant.ts` 负责规范化域分隔授权编码、Ed25519 签名、验证和原子 0600 授权存储。`machine-id.ts` 在有限超时内读取操作系统机器 ID，并与棒 ID 一起哈希。`code.ts` 从链路 ID 和机器 ID 推导比对码。`access-protocol.ts` 负责 `access` 流头部和按行分隔的应答。`owner.ts` 运行中继客户端和链路管理器，只接受 `access` 流类型，每个棒最多保留一个待处理请求，并管理授权与过期。`stick.ts` 导入邀请、打开 `access` 流、在内存中验证授权，并仅在有效授权点名所有者设备时挂载中继接收器。

| 文件 | 职责 |
|---|---|
| `src/card.ts` | 棒、所有者与邀请编解码。 |
| `src/grant.ts` | 签名授权与所有者授权存储。 |
| `src/machine-id.ts` | 操作系统机器 ID 读取与棒绑定哈希。 |
| `src/code.ts` | 比对码推导。 |
| `src/access-protocol.ts` | `access` 流头部与应答编解码。 |
| `src/owner.ts` | 所有者端中继、待处理请求、授权、撤销、封禁。 |
| `src/stick.ts` | 棒端邀请导入、授权验证、接收器生命周期。 |

</details>

-----

<a id="further-exploration"></a>
## 进一步探索

- [中继包](../relay/README.zh.md) — 中继服务器、加密链路与载体。
- [对等包](../peer/README.zh.md) — 配对存储与设备间 API。

-----

<a id="model-experience"></a>
## 模型体验

无，因为此包只审批 USB 棒访问，不注册任何提示、模式或结果文本。

#### KV 缓存影响

无直接影响。

## 已知限制与后续工作

<a id="known-limitations-and-deferred-work"></a>

- **模型共享尚未实现。** 授权预留了 `models` 字段和范围，但目前只签发 `access` 授权。
- **机器 ID 是 PC 的声明。** 被操纵的 PC 可以报告虚假 ID；棒密码仍是对此的保护。
- **所有者服务本身不发起载体请求。** 它暴露 `linkToStick` 供访问 PC 的调用方使用；载体调用方是单独的工作。
- **仅当该棒不再有任何授权时才移除棒配对条目。** 同一棒的其他已批准 PC 保留其配对条目和授权。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者工作上下文 — 点击展开</summary>

测试在回环上使用真实 `RelayServer` 和真实加密链路，并采用短时序。`packages/api/peer/tests/stick-pair.spec.ts` 覆盖无凭据棒配对条目和尽力而为的密封 `/revoke` 调用方。

</details>
