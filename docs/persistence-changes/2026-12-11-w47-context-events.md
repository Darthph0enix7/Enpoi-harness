---
description: "Records a persistence type transition and its compatibility acknowledgement."
kind: persistence-change
---

# 2026-12-11-w47-context-events

English | [中文](2026-12-11-w47-context-events.zh.md)

## Summary

Acknowledge the additive W47 persistence vocabulary: the `compaction/telemetry` event, the optional `goal.pausedReason` field on `goal/change`, and the `context/*` event family (`context/ledger`, `context/compartment`, `context/keeper-block`, `context/board`, `context/fold-prepared`). Every event is log-only and appended with the ignorable envelope marker; the optional field preserves prior behaviour when absent.

## Table of Contents

- [Declaration](#declaration)
- [Compatibility](#compatibility)
- [Verification](#verification)
- [Dev Note](#dev-note)

<a id="declaration"></a>
## Declaration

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
## Compatibility

Keep session format V5. All changes are additive. The new events are written with `ignorable: true`, so an older reader skips an unknown record and resumes the session unchanged; a new reader materializes derived context-store rows and ignores them when the v2 engine is off. The `context/fold-prepared` payload only records a prepared fold and is revalidated for staleness before any apply, so an older writer/reader never interprets it as a required mutation. `goal.pausedReason` is optional; rows without it retain their existing goal state semantics.

<a id="verification"></a>
## Verification

`pnpm gen-persistence-catalog` regenerated the catalog, schema inventory and known-event-type set; `pnpm verify-persistence-catalog` reports them current. `pnpm verify-persistence-changes` passes with this record. `pnpm typecheck` is green and the context-engine suites (including fold/validator/tier-merge/no-loss property tests) pass. Bench replay with the new event present does not change legacy request curves.

<a id="dev-note"></a>
## Dev Note

None.
