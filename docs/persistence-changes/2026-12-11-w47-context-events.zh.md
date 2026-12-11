---
description: "记录持久化类型更改及其兼容性确认。"
kind: persistence-change
---

# 2026-12-11-w47-context-events

[English](2026-12-11-w47-context-events.md) | 中文

## 概述

确认 W47 的新增持久化词汇：`compaction/telemetry` 事件、`goal/change` 上的可选字段 `goal.pausedReason`，以及 `context/*` 事件族（`context/ledger`、`context/compartment`、`context/keeper-block`、`context/board`、`context/fold-prepared`）。所有事件均为仅日志记录并使用 ignorable 信封标记；可选字段缺失时保持原有行为。

## 目录

- [声明](#declaration)
- [兼容性](#compatibility)
- [验证](#verification)
- [开发备注](#dev-note)

<a id="declaration"></a>
## 声明

```yaml persistence-change
schemaVersion: 1
id: 2026-12-11-w47-context-events
baseline: false
changes:
  - root: "event:agent/inbox/spliced"
    previous: "2026-11-30-owner-message-authority"
    after: "891f70a5be365df2b69581d5e1a372af534973910c554890b7f1e436214c136a"
    decision: same-version
  - root: "event:compaction/telemetry"
    previous: null
    after: "59e92261c99c39e61b8b57a6cc13adae7243623728b6e8b9d041e63ea8414868"
    decision: same-version
  - root: "event:context/board"
    previous: null
    after: "4055c8fe15feee74270c6a8333710cac3b11c4dc07e29f4c5f0eee73b5170758"
    decision: same-version
  - root: "event:context/compartment"
    previous: null
    after: "e805737321ed90c3251ad0f2d625345f88bc9c4f218dae3c72ce63d85deceef9"
    decision: same-version
  - root: "event:context/digest"
    previous: null
    after: "b26752f48d26a0074072220f073298591cac883766ea0ea1d7b1fc95df7af0fd"
    decision: same-version
  - root: "event:context/fold-prepared"
    previous: null
    after: "6a05e950b19fdac1dd6ac1a8c9484128f4713338117fa3f29c95854f0c881e02"
    decision: same-version
  - root: "event:context/keeper-block"
    previous: null
    after: "5e3e3698744b8dc1a2fb631b507be822fd848f9915e9506dd93c85084b4a1f57"
    decision: same-version
  - root: "event:context/ledger"
    previous: null
    after: "488dc7ffac23fac83098aed8ce88ea34ea35d042d5888ee86387ef63a1a704d7"
    decision: same-version
  - root: "event:developer/message"
    previous: "2026-11-30-owner-message-authority"
    after: "83755623588edf835cad98d60a4bf52aff3280de1a0e12e1d58f57e61bf231e2"
    decision: same-version
  - root: "event:goal/change"
    previous: "2026-09-11-initial"
    after: "0cd0c5388fe0e425b62f24b69cc8f258b2e0182dd3ac1af65c0d5d81ca9ec371"
    decision: same-version
  - root: "event:session/title-llm-request"
    previous: "2026-11-30-owner-message-authority"
    after: "fa0f2d71d8b815cea2492230879b017c843d03e7bedf3d172b06f70e36c13aec"
    decision: same-version
  - root: "event:user/message"
    previous: "2026-11-30-owner-message-authority"
    after: "f80ef7d5ea83286a35d507ee5fd8074305745d0927288af322aee5d4bfa7478c"
    decision: same-version
```

<a id="compatibility"></a>
## 兼容性

保持会话格式 V5。所有改动均为追加式。新事件以 `ignorable: true` 写入，旧读取器会跳过未知记录并原样恢复会话；新读取器物化上下文存储行，在 v2 引擎关闭时忽略它们。`context/fold-prepared` 仅记录一次已准备的折叠，应用前会重新校验是否过期，因此旧写入/读取端不会将其视为必需变更。`goal.pausedReason` 为可选字段；缺失时保持既有目标状态语义。

<a id="verification"></a>
## 验证

`pnpm gen-persistence-catalog` 已重新生成目录、模式清单和已知事件类型集合；`pnpm verify-persistence-catalog` 报告为最新。`pnpm verify-persistence-changes` 在本记录下通过。`pnpm typecheck` 通过，context-engine 测试套件（含折叠、校验器、层级合并与无丢失属性测试）全部通过。在新事件存在的情况下进行基准重放不会改变旧引擎请求曲线。

<a id="dev-note"></a>
## 开发备注

无。
