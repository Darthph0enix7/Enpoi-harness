---
description: "Records a persistence type transition and its compatibility acknowledgement."
kind: persistence-change
---

# 2026-11-28-v5-merged-source-reconciliation

English | [中文](2026-11-28-v5-merged-source-reconciliation.zh.md)

## Summary

Reconciles the five source-bearing roots after merging upstream's post-V4 acknowledgements with the accepted V5 format. Upstream's later records replay on top of the finalized V5 record, so this record re-acknowledges the resulting union differences on the current tree: the `model-selection` source kind is absent, the `max-tokens-continuation` kind is present, `user` sources may carry an optional `participant`, `model` sources may carry an optional `chain`, and the subagent descriptor may carry an optional `reportMode`.

## Table of Contents

- [Declaration](#declaration)
- [Compatibility](#compatibility)
- [Verification](#verification)
- [Dev Note](#dev-note)

<a id="declaration"></a>
## Declaration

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
## Compatibility

SessionHeader stays at V5, so this is a same-version integration record. The integrated history replays upstream's post-V4 same-version records after the finalized V5 record, which is why these roots differ from the announced upstream states. The source-kind changes follow the V5 decision: `model-selection` sources in existing logs are preserved verbatim as unknown-producer kinds and keep their recorded attribution data, while `max-tokens-continuation` is admitted without changing message replay and is retained as an unknown kind by readers that predate it. The optional `participant`, `chain`, and `reportMode` members are ignored by readers that do not know them, and their absence keeps the previous projection. No existing payload alternative is reinterpreted, and no header, envelope, or required property changes.

<a id="verification"></a>
## Verification

CI=true pnpm run verify-persistence-changes: 76 roots match 35 history records. CI=true pnpm run verify-persistence-formats: v0 through v5 verified. CI=true pnpm run verify-persistence-releases: 26 records, 25 adjacent transitions verified. CI=true pnpm run verify-persistence-catalog: current. CI=true pnpm run verify-session-format-catalog: current. ./node_modules/.bin/vitest run scripts/persistence-changes.spec.ts scripts/persistence-formats.spec.ts scripts/persistence-releases.spec.ts scripts/persistence-review.spec.ts scripts/persistence-schema.spec.ts scripts/persistence-schema-model.spec.ts scripts/persistence-schema-snapshot.spec.ts scripts/persistence-developer.spec.ts scripts/persistence-epoch-header.spec.ts: 9 files and 320 tests passed.

<a id="dev-note"></a>
## Dev Note

None.
