# enpoi-jarvis

The Jarvis worker as a normal harness plugin. It is **not enabled by the
shipped profile**: the package ships with `lib/` and its protocol contract, and
the operator adds the row (or a bundle) when he wants it. Enabling adds Jarvis
to his existing harness; removing the plugin removes everything it added.

## What it registers

| Registration | Behaviour |
|---|---|
| Settings namespace `jarvis` | The Web/TUI form described in [SETTINGS.md](SETTINGS.md); live reload through the normal config editor |
| Workspace `Jarvis` | `~/jarvis-work` (configurable), created on enable |
| Preset `jarvis` | Jarvis prompt + a trimmed general composition (files, shell, web, schedule, sub-agents, compaction) plus the hub and browser MCP mounts |
| Roles `errand`, `organizer` | Plugin-owned personas; written through the harness role registry when the W66 seam exists, otherwise through `enpoi-orchestration.roles` with an ownership marker that is removed on disable |
| MCP `jarvis-hub` | Hub MCP endpoint; per-call `X-Jarvis-Job-ID` / `X-Jarvis-Job-Fence` and the hub bearer come from `mcpHeaderProvider` |
| MCP `browser` | Browser gateway (`http://127.0.0.1:17746/mcp` by default) |
| Protocol endpoint | Loopback `POST /v1/rpc` + one WebSocket `/v1/events`, bearer auth, schema-validated, idempotent `requestId`, fences, resumable `seq` with ack |
| Orchestrator | One long-lived session in the Jarvis workspace; jobs are queued prompts carrying `[JARVIS-JOB <id> <fence>]` |
| Asks | Approval and question forwarding to the hub; local Web/TUI answers still win |
| Budgets | Per-job tokens/wall time/tool calls, deny-only, `job.result status=budget` |
| Memory | A separate Jarvis SQLite store (`$DSH_HOME/jarvis/memory.db`); hub facts carry trust `jarvis-hub`; rescinded facts never return |

Removal disposes every registration. The memory store is kept unless
`memory.keepOnRemove` is false (the headless equivalent of the keep/delete
prompt, default **keep**).

## Enabling

Add a profile row in the operator's profile patch:

```yaml
- insert:
    - id: enpoi-jarvis
      name: 'dsh-enpoi-jarvis'
```

or install it as a bundle and add its package to `dsh.profile.bundles`. Set
`hub.credential` to a credential reference holding the hub bearer (or export
`DSH_JARVIS_HUB_BEARER` while pairing). The plugin refuses to serve without a
bearer.

## Protocol

The contract lives in [`protocol/v1/`](protocol/v1/README.md): JSON Schema
2020-12 for every message in spec §6, conformance vectors and a short transport
guide. The hub copies that directory to
`contracts/jarvis-worker-protocol/v1`; see
`/home/adam/dsh-migration/95-jarvis-worker-protocol-v1.md`.

## Tests

```sh
cd profile/web
../../node_modules/.bin/vitest run packages/enpoi-jarvis/tests --config vitest.config.ts
```

The suite is a fake hub driving the real endpoint with a scripted executor:
protocol vectors, fence/idempotency/restart, asks (hub and local first), two
jobs with cancel, budget, stream resume, and session-event projection. The live
university-calendar acceptance (spec §11 step 3) remains a live test.

## Known seams (lane W66)

Where the harness does not yet expose a seam, the plugin checks for one and
keeps working without it:

- `ctx.subagentRoles.register` — role registration; fallback writes owned
  `enpoi-orchestration.roles` entries.
- `ctx.jarvisWorkerSeams.hideWorkspaceSessions` — D7 hide; fallback is the
  normal workspace visibility.
- `ctx.jarvisWorkerSeams.setSubagentLimit` — the configured sub-agent cap;
  fallback is the harness limit.
- `ctx.jarvisWorkerSeams.setContextEngine` — D14 v2 for Jarvis sessions;
  fallback is the operator's context engine (v2 remains opt-in in 2.43).
- `ctx.jarvisWorkerSeams.registerStatusProvider` — status projection for other
  plugins; the protocol `status` event works without it.

`hubRouteOverride`, `allowedRoutes` and per-role `subagents.roles.*` routes are
read from settings today; enforcing a per-job route beyond the orchestrator
route is the W66 route seam.
