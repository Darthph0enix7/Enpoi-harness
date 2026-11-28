---
description: "记录持久化类型更改及其兼容性确认。"
kind: persistence-change
---

# 2026-11-28-v5-merged-source-reconciliation

[English](2026-11-28-v5-merged-source-reconciliation.md) | 中文

## 概述

在把上游 V4 之后的确认记录与已接受的 V5 格式合并后，核对五个承载来源的根。上游的后续记录在已定稿的 V5 记录之上重放，因此本记录在当前源码树上重新确认由此产生的联合体差异：`model-selection` 来源种类不存在，存在 `max-tokens-continuation` 种类，`user` 来源可带可选的 `participant`，`model` 来源可带可选的 `chain`，子代理描述符可带可选的 `reportMode`。

## 目录

- [声明](#declaration)
- [兼容性](#compatibility)
- [验证](#verification)
- [开发备注](#dev-note)

<a id="declaration"></a>
## 声明

```yaml persistence-change
schemaVersion: 1
id: 2026-11-28-v5-merged-source-reconciliation
baseline: false
changes:
  - root: "event:agent/inbox/spliced"
    previous: "2026-11-19-cua-input-notices"
    after: "329f4a7e1ca29389f4a7dc1367098276c9d0ee361bc85210c2ece65292269648"
    decision: same-version
  - root: "event:developer/message"
    previous: "2026-11-19-cua-input-notices"
    after: "be580824e947f90f8b7e9cfef1a3164b46480b23ff107b6c3d37f4df0e08e87f"
    decision: same-version
  - root: "event:session/title-llm-request"
    previous: "2026-11-19-cua-input-notices"
    after: "a4961beff11a2fcc243a8f5008694dfee5b63d0eaa2fea9e3967f146f44d7603"
    decision: same-version
  - root: "event:subagent/descriptor"
    previous: "2026-09-23-subagent-descriptor-quiet"
    after: "b0c3cdea934ac3c202d8d162cc4514d2c1d9c035a3507435da7696e105d8510c"
    decision: same-version
  - root: "event:user/message"
    previous: "2026-11-19-cua-input-notices"
    after: "22f63b247b95582fed410f30300c108dd1d3a50486fa8ead0e5e37ef79d15f6f"
    decision: same-version
```

<a id="compatibility"></a>
## 兼容性

SessionHeader 保持 V5，因此这是一条同版本整合记录。整合后的历史把上游 V4 之后的同版本记录重放在已定稿的 V5 记录之后，这些根因此与其上游声明的状态不同。来源种类变化沿用 V5 的决定：既有日志中的 `model-selection` 来源会作为未知生产者种类逐字保留并保留其记录的归属数据，`max-tokens-continuation` 在不改变消息重放的前提下被接受，早于它的读取方会将其作为未知种类保留。不识别可选 `participant`、`chain` 和 `reportMode` 成员的读取方会忽略它们，缺失这些成员则维持先前的投影。不重新解释任何既有载荷变体，头部、信封和必填属性均不变。

<a id="verification"></a>
## 验证

CI=true pnpm run verify-persistence-changes：76 个根匹配 35 条历史记录。CI=true pnpm run verify-persistence-formats：v0 到 v5 已验证。CI=true pnpm run verify-persistence-releases：已验证 26 条记录、25 个相邻转换。CI=true pnpm run verify-persistence-catalog：最新。CI=true pnpm run verify-session-format-catalog：最新。./node_modules/.bin/vitest run scripts/persistence-changes.spec.ts scripts/persistence-formats.spec.ts scripts/persistence-releases.spec.ts scripts/persistence-review.spec.ts scripts/persistence-schema.spec.ts scripts/persistence-schema-model.spec.ts scripts/persistence-schema-snapshot.spec.ts scripts/persistence-developer.spec.ts scripts/persistence-epoch-header.spec.ts：9 个文件、320 个测试通过。

<a id="dev-note"></a>
## 开发备注

无。
