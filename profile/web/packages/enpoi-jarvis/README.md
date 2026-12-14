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
| MCP `jarvis-hub` | Hub MCP endpoint; per-call `X-Jarvis-Job-ID` / `X-Jarvis-Job-Fence` and the hub bearer (read per request, so rotation is live) come from `mcpHeaderProvider`. The roster is re-listed at every job start, on MCP `notifications/tools/list_changed`, and on a hub `tools.refresh` request; a session-less roster fetch carries the plugin bearer so the preset mounts tools before any job exists |
| MCP `browser` | Browser gateway (`http://127.0.0.1:17746/mcp` by default) |
| Protocol endpoint | Loopback canonical v1: `POST /v1/protocol/request`, one WebSocket `/v1/protocol/stream` (cursor resume), `GET /v1/protocol/health`; `/v1/rpc` and `/v1/events` stay as aliases. Bearer auth, schema-validated acks, idempotent `requestId`, fences ≥1 |
| Orchestrator | One long-lived session in the Jarvis workspace; jobs are queued prompts carrying `[JARVIS-JOB <id> <fence>]`. New sessions are seeded full-access (`danger-full-access`, approval `never`) unless `fullAccess: false`; shell calls are bounded by a timeout + per-job call cap; a read-only `done` reports `effects: none` |
| Asks | Approval and question forwarding through the W66 `ctx.approvals.registerDecider` seam; local Web/TUI answers still win and close the hub ask |
| Budgets | Per-job tokens/wall time/tool calls, deny-only, `job.result status=budget`; the harness budget seam attaches when the job prompt is published (the session is live by then) |
| Live reload | Every Config field is volatile: routes/limits/debug/asks/guard/credential apply live; prompt/roles/hub/browser URL re-register the preset+roles in place; enabled/workdir/listen/visibility reload only this plugin's fiber. Snapshot/vendored hub protocol v1 (`protocol/v1/`, hub commit `3d7c2aa` + 2026-12-14 README clarifications) |
| Memory | A separate Jarvis SQLite store (`$DSH_HOME/jarvis/memory.db`); hub facts carry trust `jarvis-hub`; a rescind by id or content hash tombstones every row with that content, so re-added duplicates are absorbed |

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

The contract is the hub's canonical v1, vendored verbatim into
[`protocol/v1/`](protocol/v1/) from `~/Jarvis_V2/contracts/jarvis-worker-protocol/v1`
(hub commit `3d7c2aa`; see `protocol/v1/SOURCE.md`). It ships the JSON Schemas
and the hub's conformance vectors; the plugin test suite runs every vector
(valid passes, invalid fails) through the same runtime validators the endpoint
uses. The retired plugin-local v1 and its translation layer are gone: requests
carry no `protocolVersion`, `context` is an object, `priority` is an enum,
`expiresAt` is RFC 3339, and a `done` result states `effects`.

## Tests

```sh
cd profile/web
../../node_modules/.bin/vitest run packages/enpoi-jarvis/tests --config vitest.config.ts
```

The suite is a canonical-v1 fake hub driving the real endpoint with a scripted
executor: the hub's conformance vectors, fence/idempotency/restart, asks (hub
and local first), two jobs with cancel, budget, stream resume, and
session-event projection. `apps/cli/tests/jarvis-worker.e2e.ts` additionally
seeds the real worker profile into a scratch `DSH_HOME`, overlays this plugin
and a scripted HTTP model provider, boots the source CLI, and drives
`job.submit → preset session → ask round-trip → job.result done` plus cancel.

## Harness seams (lane W66)

The plugin registers through the generic seams and degrades gracefully when a
seam is absent (older 2.43 compositions):

- `ctx.subagentRoles.register` — `errand` and `organizer`; fallback writes
  owned `enpoi-orchestration.roles` entries and removes them on disposal.
- `ctx.workspaceRegistry.createOwned` — the Jarvis workspace is owned, tagged
  `jarvis`, and hidden when `visibility.hideSessions` is set; fallback creates
  an ordinary workspace and leaves the operator's registration alone.
- `ctx.mcpScopes.registerHeaders` — per-call `X-Jarvis-Job-ID`/`X-Jarvis-Job-Fence`
  and the bearer (as a credential reference) for `jarvis-hub`; fallback
  provides `mcpHeaderProvider` directly.
- `ctx.sessionBudgets.attach` — the hard token/tool-call/wall budget on the
  orchestrator tree; the plugin's own counters remain the fallback and the
  `budget` terminal.
- `ctx.approvals.registerDecider` — scoped approval/question forwarding; the
  seam starts the local chain first, so a Web/TUI answer still wins and the
  hub receives `ask.closed`.
- `ctx.contextScopes.register` — Context v2 for Jarvis sessions (D14).
- `ctx.hostStatus.register` — a `Jarvis worker` row in `hostStatus`/`dsh doctor`.

Per-job routes: `hubRouteOverride` and `allowedRoutes` are enforced when a job
carries a route (an empty `allowedRoutes` means any route the harness catalog
resolves). Per-role child routes still have no plugin seam: the harness reads
them from `enpoi-orchestration.personas.<role>` (Fleet Routing), so set them
there; `subagents.roles` is documented as advisory until that seam exists. A
global sub-agent concurrency cap is likewise still enforced by the harness's own
limit.
