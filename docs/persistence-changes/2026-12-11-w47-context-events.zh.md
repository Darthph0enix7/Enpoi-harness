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
    after: "e86b5918651c252eb08f3028c60e57f62165a71dd2357e13d1aa7862d2c0e1b8"
    decision: same-version
  - root: "event:compaction/start"
    previous: "2026-09-11-initial"
    after: "fcdc4fe367d1b8787b32707cf8bfdbb93c42830a47bbad079589b7cc2dab4375"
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
    after: "eb8f98f5189c67abb7e4379013aac0232bd83184a23c973a0600d782301e6d7a"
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
    after: "6f03bfd6c8638b513a1122bb5a6b278ee5e64f375ecc7d454f960f97630e11b0"
    decision: same-version
  - root: "event:goal/change"
    previous: "2026-09-11-initial"
    after: "0cd0c5388fe0e425b62f24b69cc8f258b2e0182dd3ac1af65c0d5d81ca9ec371"
    decision: same-version
  - root: "event:session/title-llm-request"
    previous: "2026-11-30-owner-message-authority"
    after: "e64d7dfddd7c2770c2fb40a62ac0ce355892263992aad7a79982f5cb2c90ad44"
    decision: same-version
  - root: "event:user/message"
    previous: "2026-11-30-owner-message-authority"
    after: "3e93db72f5ebb4ff1b0ff879e29c9f1e6dd11cbbe0f122e335edc8e015017cae"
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
