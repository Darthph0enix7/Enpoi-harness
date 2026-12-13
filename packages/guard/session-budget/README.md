---
description: "Hard per-session and per-subagent-tree budgets for tokens, tool calls, and wall time, enforced deny-only with a structured budget terminal."
kind: "package-reference"
---

# @deepseek-ai/dsh-session-budget

English | [中文](README.zh.md)

## Summary

Use this package when a host must bound unattended work. `ctx.sessionBudgets.attach(session, limits)` counts cumulative provider tokens (input, output, cache reads, cache writes), committed tool calls, and wall time across the attached session and, by default, its subagent tree. A reached limit cancels the running work and records a structured `budget` terminal in `read()`. Enforcement is deny-only: the service never widens a limit or allows a call.

The service is not mounted by default. A worker plugin attaches budgets from its own settings; limits are never hard-coded here.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Further Exploration](#further-exploration)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="use-this-package"></a>
## Use this package

```ts
const handle = ctx.sessionBudgets.attach(session, { tokens: 400_000, wallMs: 1_800_000, toolCalls: 500 })
ctx.effect(() => () => handle.dispose())
```

`attach` returns a caller-owned handle: `update(partial)` merges limits, `read()`/`report()` return a detached usage report, and `dispose()` stops enforcement. `tree: false` bounds only the attached session. `terminalReason` sets the hook cancel reason recorded on the agent.

### When to choose it

Choose it for headless jobs, hub-driven workers, or any Session whose spend must be predictable. It replaces re-implementing a token watcher per plugin.

### When not to use it

Do not use it as a permission or quota system for interactive users; it stops work, it does not deny individual tool calls. The token counter can overshoot by one in-flight model call.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

- Tokens come from the durable `tokenUsage` projection when `sessionQuery` is mounted; the four buckets are summed. Without that service the budget falls back to Assistant-settlement usage events.
- Tool calls count committed `tool/call` events.
- Wall time starts at attach.
- A trip cancels every running member Agent with `{ kind: 'hook', reason }` and emits `session-budget/reached` with the exact report.
- The wall lane runs on one unref'd interval configured by `wallCheckIntervalMs`.

-----

<a id="further-exploration"></a>
## Further Exploration

- [Session subsystem](../../docs/subsystems/session.md) — durable events and projections.
- [Worker harness seams](../../../dsh-migration/94-worker-harness-seams.md) — the lane contract this service belongs to.

<a id="known-limitations-and-deferred-work"></a>
## Known Limitations and Deferred Work

Cost is not reported: the harness has no billing data. An in-flight model call can cross the token ceiling before its usage commits; the next observable checkpoint stops the turn.

<a id="dev-note"></a>
## Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

The service is a guard, not a loop change. Consumers own the handle and must dispose it on unload; the service also removes membership on dispose so a later Session event cannot resurrect a dead budget.

</details>
