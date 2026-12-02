---
description: "Records a persistence type transition and its compatibility acknowledgement."
kind: persistence-change
---

# 2026-11-30-owner-message-authority

English | [中文](2026-11-30-owner-message-authority.zh.md)

## Summary

Record `source.authority` as an optional field on ordinary user-message sources. The Host records `owner`, `derived`, or `unknown` from the admitted caller, not a client-supplied participant label. The shared compaction classifier uses that authority for replay and summarizer input.

## Table of Contents

- [Declaration](#declaration)
- [Compatibility](#compatibility)
- [Verification](#verification)
- [Dev Note](#dev-note)

<a id="declaration"></a>
## Declaration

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
## Compatibility

Keep session format V5. The field is additive in the user source of `user/message`, `agent/inbox/spliced`, `developer/message`, and `session/title-llm-request`. Existing rows without it retain their prior attribution behavior; no historical logs are rewritten. An unrecognized marker does not elevate authority. Owner scope is not proof of a literal human. The released 2.134 V4 source-admission validator accepted a row with the additive field unchanged; that check does not qualify rollback of a complete merged session.

<a id="verification"></a>
## Verification

`authority-source.spec.ts` persists the field through a cold V5 reopen; `remote-access.host.spec.ts` checks Host attribution and rejects client labels as authority; `replay-integrity.spec.ts` exercises the shared classifier in replay and generated summarizer input. A separate read-only extraction executed the released 2.134 validator on the marked user-message row.

<a id="dev-note"></a>
## Dev Note

None.
