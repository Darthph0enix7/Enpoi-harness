# enpoi-jarvis

The Jarvis worker as a normal harness plugin. It is **not enabled by the
shipped profile**: the package ships with `lib/` and its protocol contract, and
the operator adds the row (or a bundle) when he wants it. Enabling adds Jarvis
to his existing harness; removing the plugin removes everything it added.

## What it registers

| Registration | Behaviour |
|---|---|
| Settings namespace (entry id) | The Web/TUI form described in [SETTINGS.md](SETTINGS.md); live reload through the normal config editor |
| Settings tab (Web + TUI) | Plugin-contributed Jarvis tab in Web Settings (`settings.section` slot) and TUI settings section (`tuiSettingsSections`), present only while enabled; status overview + all settings + MCP/skills/tools/memory CRUD, every action backed by the `enpoiJarvis.*` Remote (`remote.ts`/`admin.ts`) |
| Workspace `Jarvis` | `~/jarvis-work` (configurable), created on enable |
| Preset `jarvis` | Jarvis prompt + a trimmed general composition (files, shell, web, schedule, sub-agents, compaction) plus the hub and browser MCP mounts |
| Roles `errand`, `organizer` + owned `roles[]` | Plugin-owned role definitions (persona, model route, tool allowlist, Jarvis-owned MCP subset, skill list, groups) stored under settings `roles[]`; shipped `errand`/`organizer` defaults, editable/removable and creatable at runtime from the `jarvis-admin` tools; re-registered hot with source `jarvis` via `ctx.subagentRoles.register` (fallback writes legacy defaults through `enpoi-orchestration.roles` with an ownership marker removed on disable) |
| MCP `jarvis-hub` | Hub MCP endpoint; per-call `X-Jarvis-Job-ID` / `X-Jarvis-Job-Fence` and the hub bearer (read per request, so rotation is live) come from `mcpHeaderProvider`. The roster is re-listed at every job start, on MCP `notifications/tools/list_changed`, and on a hub `tools.refresh` request; a session-less roster fetch carries the plugin bearer so the preset mounts tools before any job exists |
| MCP `browser` | Browser gateway (`http://127.0.0.1:17746/mcp` by default) |
| MCP `mcpServers` | Jarvis-owned extra servers from settings, mounted only in the `jarvis` preset scope (HTTP with credential-ref headers or stdio cwd=workdir); live re-register; failures in `status.get` (`mcp` extension) + `lastError` |
| Skills | Jarvis skills dir (`skills.dir`, default `<workdir>/.jarvis/skills`) via scoped `skill-filesystem` + `tool-skill`; coding skills excluded unless `skills.include`; seeded with the `harness-authoring` skill when absent; `jarvis_skill_write` persists a skill for the next job without restart |
| Tools | Assistant-authored script tools from `tools.dir/manifest.json`, registered in the Jarvis preset scope, hot-reloaded, listed in settings status |
| Admin tools | Static `jarvis-admin` group on the Jarvis seat only: `jarvis_settings_get/set` (allowlisted Jarvis paths, no hub credential), `jarvis_mcp_*`, `jarvis_skill_*`, `jarvis_tool_*`, `jarvis_role_*`, `jarvis_seat_groups_get/set`, `jarvis_learning_suggest`; every mutation records a change in `job.result changes[]`; delete tools refuse without `operatorRequested: true` |
| Memory tools | Scoped `memory_save/search/confirm/rescind` over the Jarvis store; coding sessions keep the global store; `memory.searchOtherStores` adds read-only coding hits |
| Protocol endpoint | Loopback canonical v1: `POST /v1/protocol/request`, one WebSocket `/v1/protocol/stream` (cursor resume), `GET /v1/protocol/health`; `/v1/rpc` and `/v1/events` stay as aliases. Bearer auth, schema-validated acks, idempotent `requestId`, fences ≥1 |
| Orchestrator | One long-lived session in the Jarvis workspace; jobs are queued prompts carrying `[JARVIS-JOB <id> <fence>]`. New sessions are seeded full-access (`danger-full-access`, approval `never`) unless `fullAccess: false`; shell calls are bounded by a timeout + per-job call cap; a read-only `done` reports `effects: none` |
| Asks | Approval and question forwarding through the W66 `ctx.approvals.registerDecider` seam; local Web/TUI answers still win and close the hub ask |
| Budgets | Per-job tokens/wall time/tool calls, deny-only, `job.result status=budget`; the harness budget seam attaches when the job prompt is published (the session is live by then) |
| Live reload | Every Config field is volatile: routes/limits/debug/asks/guard/credential apply live; prompt/roles/hub/browser URL re-register the preset+roles in place; enabled/workdir/listen/visibility reload only this plugin's fiber. Snapshot/vendored hub protocol v1 (`protocol/v1/`, hub commit `3d7c2aa` + 2026-12-14 README clarifications) |
| Memory | A separate Jarvis SQLite store (`memory.path` or `$DSH_HOME/jarvis/memory.db`); hub facts carry trust `jarvis-hub`; Jarvis sessions' memory tools read/write this store only (scoped shadows), coding sessions never see it; `memory.searchOtherStores` (default false) allows labelled read-only coding hits; a rescind by id or content hash tombstones every row with that content |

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
(hub commit `5d5c497`: `tools-refresh.schema.json`, vectors 43/44, updated
README; see `protocol/v1/SOURCE.md`). It ships the JSON Schemas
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
session-event projection. `apps/cli/tests/jarvis-worker.e2e.ts` additionally seeds the real worker profile
into a scratch `DSH_HOME`, overlays this plugin and a scripted HTTP model
provider, boots the source CLI, and drives `job.submit → preset session → ask
round-trip → job.result done` plus cancel, a Jarvis-owned MCP server (called by
a Jarvis job, absent from the coding preset scope), a skill written in job A and
used in job B without restart, memory isolation both ways, and a harness restart
where the first job still reaches the hub tools.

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
  provides `mcpHeaderProvider` directly. Installed before the preset registers
  (D1), and `mcp-client` waits (bounded) for the header provider when
  `requireDynamicHeaders` is set.
- Jarvis-owned capabilities use the existing preset scope: `mcp-client` rows
  for `mcpServers`, scoped `skill-filesystem`/`tool-skill`, scoped
  `tools.register` (memory tools and `tools.dir` manifest), and a scoped
  `jarvis_skill_write`; coding sessions never see them.
- `tools.refresh` re-lists the hub client (reconnecting a dead/given-up client
  first) and answers `rejected` with the failure reason when it cannot (D2).
- `effects.readOnlyTools` includes the harness `mcp`, `memory_search` and
  `skill` tools (D3).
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
resolves). Per-role child routes are resolved for the Jarvis tree from the
owned role's validated `route` (with `subagents.roles.<role>` as the settings
override and `enpoi-orchestration.personas.<role>` still the operator's
deployment override). Per-dispatch `subagent` calls accept `tools`, `skills`
and `mcp` narrowing that can only remove from the role's surface. A global
sub-agent concurrency cap is still enforced by the harness's own limit.

`job.result` also carries the PROVISIONAL `changes[]` (what Jarvis created/
changed this job), `suggestions[]` (proposed notes/skills/tools/automations/
facts) — both behind `protocolExtensions.resultLearning` — plus optional
`trace[]` (bounded redacted tool-call trace, `protocolExtensions.resultTrace`)
and extended `usage` buckets (`protocolExtensions.resultUsageDetail`, with
`usage.tokens`/`usage.cost` always present). Notes injection calls the hub's
`notes_for` MCP tool on tool-observable context (`notes.extractors`) and
injects reference-only logged notes; it silently disables when the hub lacks
the tool. See `/home/adam/dsh-migration/113-jarvis-self-admin-reply.md` and
`/home/adam/dsh-migration/114-harness-reply-to-113.md`.
