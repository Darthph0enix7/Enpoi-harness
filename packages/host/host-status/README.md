---
description: "Plugin-registerable host status providers aggregated on the hostStatus Remote and a snapshot that dsh doctor prints."
kind: "package-reference"
---

# @deepseek-ai/dsh-host-status

English | [中文](README.zh.md)

## Summary

A worker plugin needs to expose its own health without teaching the host about the plugin. `ctx.hostStatus.register({ id, label, source, status })` contributes one row for the caller's lifetime. The service aggregates every row on the `hostStatus.list` Remote, isolates a throwing or slow provider, and writes `$DSH_HOME/status/host-status.json`; `dsh doctor` prints those rows in a `Plugin status` section.

The service is not mounted by default.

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
ctx.effect(() => ctx.hostStatus.register({
  id: 'worker',
  label: 'Worker',
  source: 'plugin:example',
  status: async () => ({ queued: 0, running: 1, lastError: null }),
}))
```

### When to choose it

Choose it for any plugin that owns background work, a network link, or a durable queue whose health an operator should see beside the host's own checks.

### When not to use it

Do not use it for per-request telemetry or secret-bearing diagnostics; status rows are written to a plain file.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

- Each provider read is bounded by `providerTimeoutMs` (default 5000).
- A failure produces `{ state: 'error', error }` for that row only.
- The snapshot is rewritten on every registration change and every `refreshIntervalMs` (default 30000, 0 disables).
- Writing the snapshot is best-effort; an unwritable home never fails `list()`.

-----

<a id="further-exploration"></a>
## Further Exploration

- [Host group](../README.md) — the other Host services.
- [Worker harness seams](../../../dsh-migration/94-worker-harness-seams.md) — the lane contract.

<a id="known-limitations-and-deferred-work"></a>
## Known Limitations and Deferred Work

The snapshot is not an authenticated endpoint; it inherits the DSH home's permissions. Remote consumers read the `hostStatus.list` Remote instead.

<a id="dev-note"></a>
## Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

`DSH_HOST_STATUS_FILE` overrides the snapshot path for tests and managed installs. `dsh doctor` reads the same path without starting the host.

</details>
