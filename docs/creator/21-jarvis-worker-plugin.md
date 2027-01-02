# 21 — The Jarvis worker plugin

`dsh-enpoi-jarvis` turns the operator's normal harness into Jarvis's worker.
It replaces the separate `~/.dsh-worker` composition once live acceptance
passes; the old worker stays untouched until the operator deletes it.

The binding product decisions are in
`/home/adam/dsh-migration/93-jarvis-worker-plugin-spec.md` (D1–D15). The hub
side plan is `~/Jarvis_V2/docs/design/WORKER_PLUGIN.md`, and the shared wire
contract is described in
`/home/adam/dsh-migration/95-jarvis-worker-protocol-v1.md`.

## What it is

A profile plugin, not a second harness. Inside the operator's harness it adds:

- the `Jarvis` workspace at `~/jarvis-work`;
- the `jarvis` agent preset, with a Jarvis prompt the operator can edit in
  Settings → Jarvis and reset to the shipped text; the `sessions` and `devices`
  tool groups are pre-attached from the first turn;
- the `errand` and `organizer` roles;
- the `jarvis-hub` and browser-gateway MCP mounts (hub tools get the job id and
  fence headers per call);
- a loopback protocol endpoint (`/v1/rpc`, `/v1/events`) for the hub;
- parallel per-job sessions on the `jarvis` preset (one fresh session per job; `jobs.maxConcurrent` default 3 live, `context.serialKey` serializes same-key jobs) with live job inspect;
- approval/question forwarding, per-job budgets, progress/activity/result
  projection, a Jarvis-owned memory store, Jarvis-owned MCP/skills/script
  tools, a `jarvis` tool-group seat policy (`unlisted: deny`), and the
  `enpoiJarvis` owner Remote behind the Jarvis settings tab.

Removing the plugin disposes all of it. The memory store is kept by default.

## Not enabled by default

The package ships built (`lib/index.js` plus the bundle fingerprint) but the
profile does not compose it. To enable:

```yaml
- insert:
    - id: enpoi-jarvis
      name: 'dsh-enpoi-jarvis'
```

Set `jarvis.hub.credential` to a credential reference for the hub bearer (or
export `DSH_JARVIS_HUB_BEARER` for pairing). Every setting is documented in
[`profile/web/packages/enpoi-jarvis/SETTINGS.md`](../../../profile/web/packages/enpoi-jarvis/SETTINGS.md).

## Model and role behaviour

The orchestrator follows `orchestrator.route` (default
`opencode-go/deepseek-v4.1-flash` for testing) or the harness default when set
to `default`. Sub-agents inherit by default; per-role overrides are settings.
The hub can request a per-job route only within `allowedRoutes` when
`hubRouteOverride` is on.

The orchestrator does the reasoning itself and dispatches sub-agents for
substantial or parallel work. It chooses among `errand` (browser/devices),
`organizer` (calendar, Tasks, rules, automations), `librarian` (research) and
the harness roles `fixer`, `explorer`, `designer`.

## Jarvis-owned capabilities (2.46+)

- **MCP servers**: `jarvis.mcpServers` (name, url or command+args, headers as
  credential refs, enabled) mount as `mcp-client` rows inside the `jarvis`
  preset scope, so only Jarvis sessions and their sub-agents see their tools.
  Live settings edits re-register the preset. Failures show in `status.get`
  (the additive `mcp` extension on status) and `lastError`; `tools.refresh`
  re-lists or rejects with the failure reason (D2), and the hub header provider
  is installed before the preset registers (D1).
- **Skills**: `jarvis.skills.dir` (default `<workdir>/.jarvis/skills`) is
  loaded through a preset-scoped `skill-filesystem` provider and `tool-skill`
  with coding skills excluded unless listed in `jarvis.skills.include`. The
  orchestrator can call `jarvis_skill_write` (or write the file) and the skill
  is available in the next job without a restart.
- **Tools**: `jarvis.tools.dir/manifest.json` declares script tools registered
  in the Jarvis preset scope (`jarvis_user_<id>` or explicit `name`; the old `jarvis_<id>` default prefix was renamed so the `jarvis` group no longer overlaps `jarvis-admin`), hot-reloaded
  from the manifest, persisted across restarts and listed in the settings
  artifact.
- **Settings view**: the Web/TUI settings form shows every setting; the
  `jarvis.status` settings artifact (settings `describeArtifact`) carries the
  live MCP servers/status, Jarvis skill list, tools manifest list and memory
  store path/size/fact count.

## Parallel jobs, live inspect, and the Jarvis seat (2.55+)

- **One fresh session per job.** `job.submit` starts a new `jarvis`-preset session rather than feeding one long-lived orchestrator. `status.orchestrator` aggregates live job sessions and `status.running[]` carries each `sessionId`. `jobs.maxConcurrent` defaults to `3` live jobs; `context.serialKey` makes jobs sharing a key run serially. Each job carries its own budget (steps/tool calls/wall/tokens), cancel, steer, and asks; `job.activity` emits `steer.received` on the durable user message.
- **Live inspect.** `job.inspect` returns `job.inspection` (session query, budget, depth-bounded descendants, shape-only argument summaries); a stale fence is refused and a finished job returns its final state. `job.question` is refused unsupported (no cheap-route seam). `visibility.hideSessions` defaults `true` so job sessions stay out of the operator's session list unless asked.
- **Tool-group seat.** The `jarvis` preset mounts `dsh-enpoi-tool-groups` with `seat: jarvis`. The shipped seat policy is `unlisted: deny` with `core`, `agents`, `memory`, `mcp`, `mcp-browser`, `jarvis`, `jarvis-admin`, `scripts`, `sessions`, `devices` allowed; `sessions`, `devices` and `mcp-browser` are ON DEMAND (listed by `tool_groups` and attachable), and `SHIPPED_SEAT_PREATTACH` pre-attaches `sessions` and `devices` to the `jarvis` seat so the worker's peer session family is attached from its first turn. `compressor_retrieve` (static `compressor` group), debug, tuning, settings tools and the `mcp` lifecycle/resource tools are hidden by absence. The `jarvis` preset does not mount `tool-schedule` (automation is the creator seat's family). Children/roles inherit the mount seat (`errand: …`/`organizer: …` labels fall back to `jarvis`); `errand` and `organizer` ship explicit tool allowlists (including `mcp__*`, and `peer_*` + `tool_groups` for `errand`) instead of the old broad floor.
- **Peer policy and `userConfirmed`.** `packages/enpoi-jarvis/src/peer-policy.ts` bounds the Jarvis peer tools by `allowedDevices` (default `self` + every paired device) and `allowedWorkspaces` (default `~`), and asks for destructive peer tools (`peer_update`, `peer_restart`), destructive `peer_exec` commands, and access-widening `peer_settings_set` unless `peer.allowDestructive` is on or the call carries `userConfirmed: true`. Device approval/revocation/sharing/mode tools are NOT in the destructive list: their own `userConfirmed` gate is the single confirmation, so the policy adds no second question. The Jarvis prompt tells the worker to ask the owner first and pass `userConfirmed: true` for destructive commands, approving/revoking a device, sharing more models, or widening access. The shared destructive-command parser is `packages/api/peer/src/remote-exec/shell-policy.ts`.
- **Seat group settings.** The Jarvis settings tab's seat toggles call `enpoiJarvis.seatGroups` / `seatGroupsSet`, which write `enpoi-orchestration.toolGroups.seats.jarvis.groups.<id>` through a revision-fenced `settings.mutate`; the change applies to the next ensure without a harness restart. Only groups visible to the `jarvis` seat can be toggled.
- **Owner Remote `enpoiJarvis`.** Every UI action is a Remote method on the Jarvis plugin: `status`, `describe`, `mutate`, `resetPrompt`, `seatGroups`, `seatGroupsSet`, `mcpServersList/Save/Remove/SetEnabled`, `skillsList/Read/Create/Delete`, `toolsList/Read/Create/Remove`, `memoryStatus/Search/Rescind`, `credentialRefs`. These are owner admin calls, not a model-facing `jarvis_admin` tool; inside a Jarvis session the model-facing tools are the `jarvis-admin` tool family and `jarvis_skill_write`, `jarvis_memory_*`, `coding_memory_search`, mounted MCP tools, and the human tool surface (`tool_groups`, core/agents tools).
- **Legacy prompt migration.** `migrateLegacyJarvisPrompt` strips the verbatim legacy tool-ban sentence from an operator prompt at install/boot with a revision-fenced retry; hand-edited variants get a warning and are left untouched. Shipped `DEFAULT_JARVIS_PROMPT` carries no tool-ban sentence.

## Memory

The Jarvis store is separate from coding memory (`memory.path` or
`$DSH_HOME/jarvis/memory.db`). Jarvis's own memory tools are `jarvis_memory_save`
/ `jarvis_memory_search` / `jarvis_memory_confirm` / `jarvis_memory_rescind`
(renamed from the colliding `memory_*` names, doc 117) and read/write only this
store; coding sessions keep the generic `memory_*` tools from the global
`enpoi-memory` store and never see Jarvis facts. Jarvis gets ONE read-only tool
for the coding sessions' shared memory, `coding_memory_search` (implemented in
the Jarvis plugin; never writes). `memory.searchOtherStores` is deprecated and
kept only for settings compatibility; coding memory is reached through
`coding_memory_search`. The hub adds, confirms and rescinds facts over the
protocol into the Jarvis store only; hub facts carry trust `jarvis-hub`, and a
rescinded fact is never returned. Compatibility: a live operator prompt and the
shipped harness-authoring skill are migrated on boot from `memory_*` to
`jarvis_memory_*`; older assistant-authored script tools keep their explicit
manifest `name` (default new tools register as `jarvis_user_<id>`).

## Restart and update

`job.submit` is durable before it is acknowledged. After a planned restart,
accepted-but-unstarted jobs survive and resume; a running job ends
`interrupted` and the hub re-submits with a new fence. Open asks close.

## Verification

The plugin test suite is a fake hub against the real endpoint with a scripted
executor:

```sh
cd profile/web
../../node_modules/.bin/vitest run packages/enpoi-jarvis/tests --config vitest.config.ts
```

It covers the automatable acceptance steps (§11 1, 2, 4, 5, 6, 7): registration
surfaces (protocol/core unit level), model changes on the next job, both ask
answers, two jobs with cancel, the budget terminal and restart/stale-fence
resume. Step 3 (the live RWTH feed → Google calendar task) is a live acceptance
test with the real hub and operator.

## Harness seams

The plugin consumes the generic seams lane W66 added: `ctx.subagentRoles`
(roles), `ctx.workspaceRegistry.createOwned` (owned/tagged/hidden workspace),
`ctx.mcpScopes.registerHeaders` (per-call job/fence headers and credential
references), `ctx.sessionBudgets` (hard tree budgets), `ctx.contextScopes`
(scoped v2 engine) and `ctx.hostStatus` (doctor/status row). Each has a
capability check, so the plugin also loads on an older 2.43 composition.

Two items are still not seams (98): `limits.maxConcurrentSubagents` has no
per-preset-tree concurrency seam (use the harness
`enpoi-orchestration.parameters.subagents.maxActive` limit) and per-role child
routes (`subagents.roles`) remain advisory until a per-tree role-route seam
exists (write `enpoi-orchestration.personas.<role>` today). Per-job routes
(`hubRouteOverride`/`allowedRoutes`) are enforced when a job carries a route.
