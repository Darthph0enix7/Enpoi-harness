---
description: "记录持久化类型更改及其兼容性确认。"
kind: persistence-change
---

# 2026-11-30-owner-message-authority

[English](2026-11-30-owner-message-authority.md) | 中文

## 概述

在普通用户消息来源中增加可选字段 `source.authority`。宿主根据通过准入检查的调用方记录 `owner`、`derived` 或 `unknown`，而不是信任客户端提供的参与者标签。压缩重放和摘要输入使用同一套权限分类规则。

## 目录

- [声明](#declaration)
- [兼容性](#compatibility)
- [验证](#verification)
- [开发备注](#dev-note)

<a id="declaration"></a>
## 声明

```yaml persistence-change
schemaVersion: 1
id: 2026-11-30-owner-message-authority
baseline: false
changes:
  - root: "event:agent/inbox/spliced"
    previous: "2026-11-28-v5-merged-source-reconciliation"
    after: "e93e1c6b7837aaae31383dbdcdb525f9296f310881444c5944cb25041848e65c"
    decision: same-version
  - root: "event:developer/message"
    previous: "2026-11-28-v5-merged-source-reconciliation"
    after: "7f395ea246ac4cd6442f2b3b524a13b958d7eafb8fda25b7aa8141d3cb464e32"
    decision: same-version
  - root: "event:session/title-llm-request"
    previous: "2026-11-28-v5-merged-source-reconciliation"
    after: "aeb69b5022bea6306bec6ba8e5e97f7cc041fa2a3001b65653c97c713680222b"
    decision: same-version
  - root: "event:user/message"
    previous: "2026-11-28-v5-merged-source-reconciliation"
    after: "9d98d2595e8fb1da7483d6d760c0798548e42f8ba4937f30fbe503308291fd75"
    decision: same-version
```

<a id="compatibility"></a>
## 兼容性

会话格式仍为 V5。此字段仅扩展 `user/message`、`agent/inbox/spliced`、`developer/message` 和 `session/title-llm-request` 的用户消息来源。没有该字段的历史记录仍沿用原有归因规则，不重写历史日志。无法识别的标记不会提升权限；所有者权限也不代表消息一定由真人输入。已发布的 2.134 版本的 V4 来源准入校验器接受了带有新字段的记录且未更改内容，但这不代表完整的合并版会话能够安全回退。

<a id="verification"></a>
## 验证

`authority-source.spec.ts` 验证 V5 会话冷启动重开后字段仍存在；`remote-access.host.spec.ts` 验证宿主侧归因，并确保客户端标签不能提升权限；`replay-integrity.spec.ts` 验证重放和摘要输入共享分类规则。另在独立的只读提取环境中，用已发布的 2.134 校验器检查了带有标记的用户消息记录。

<a id="dev-note"></a>
## 开发备注

无。
