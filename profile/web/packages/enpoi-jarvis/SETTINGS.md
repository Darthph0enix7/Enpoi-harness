# Jarvis plugin settings

Namespace: the plugin's profile entry id (for example `enpoi-jarvis`). The
normal harness settings form still renders every field (Web and TUI), and while
the plugin is enabled it additionally contributes a dedicated **Jarvis** tab in
Web Settings (through the `settings.section` slot seam) and a Jarvis page/section
in the TUI settings screen (through `tuiSettingsSections`). Both disappear when
the plugin is disabled. The Web tab shows the read-only status overview
(orchestrator state, queue, open asks, `lastError`, hub connection), every
setting below, and CRUD lists for MCP servers, skills, assistant tools and
memory. Every action is backed by the `enpoiJarvis.*` Remote namespace
(`status`, `describe`, `mutate`, `resetPrompt`, `mcpServersList/Save/Remove/
SetEnabled`, `skillsList/Read/Create/Delete`, `toolsList/Read/Create/Remove`,
`memoryStatus/Search/Rescind`, `credentialRefs`) so agents and the CLI can do
the same; settings writes are revision-fenced and optimistic. MCP server
deletions clean up only the `capabilities.mcp` keys the plugin itself created
(an explicit operator `true`/`false` always wins).
Every value is a setting; no provider, model, path or limit is hard-coded in
the implementation. Every field is volatile/live: routes, jobs.maxConcurrent,
limits, debug, asks, guard, effects and the hub credential take effect on the
next use; `prompt`, `roles`, `hub.url`/`hub.mcpUrl` and `browser.url`
re-register the preset and roles in place (each job gets a fresh session, so no
long-lived orchestrator session is recycled); `enabled`, `workdir`,
`listen.port` and visibility reload only this plugin's Cordis fiber (never the
harness).

Jobs run in parallel: every job gets its own fresh session in the Jarvis
workspace created with the `jarvis` preset (shared memory, skills, tools and
MCP), so budgets, cancel, steering, asks and crash handling are per job. The
hub may send `context.serialKey`; jobs sharing a key run one after another.
There is no long-lived orchestrator session; `status.orchestrator` aggregates
the live job sessions for wire compatibility and `status.running[]` carries each
running job's `sessionId`.

| Key | Type | Default | Meaning |
|---|---|---|---|
| `enabled` | bool | `true` | Master switch; `false` composes nothing |
| `workdir` | path | `~/jarvis-work` | Jarvis workspace cwd; created on enable |
| `hub.url` | url | `http://127.0.0.1:7700` | Hub base URL (loopback only) |
| `hub.credential` | credential ref | empty | Reference holding the hub bearer; never the token text. Empty falls back to `DSH_JARVIS_HUB_BEARER` |
| `hub.mcpUrl` | url | `http://127.0.0.1:7700/v1/worker-tools` | Hub MCP endpoint (canonical `/v1/worker-tools`); empty derives `<hub.url>/v1/worker-tools` |
| `listen.port` | int | `3291` | Loopback protocol port; `0` asks the OS |
| `mcpServers` | list | empty | Jarvis-owned extra MCP servers: `name`, `url` (streamable HTTP) or `command`+`args` (stdio, cwd=`workdir`), `headers` as header→credential-ref (resolved per call), `enabled`. Mounted only in the `jarvis` preset scope (Jarvis sessions and their sub-agents); coding sessions never see the server or its tools. Live edits re-register the preset. Mount failures surface in `status.get` (`mcp.servers[].state`/`lastError`) and `lastError`. |
| `skills.dir` | path | empty → `<workdir>/.jarvis/skills` (`~/jarvis-work/.jarvis/skills`) | Jarvis-owned skills directory loaded only into Jarvis sessions (harness `skill-filesystem` provider scoped to the preset, survives harness/plugin updates). Assistant-written skills appear in the next job/step without restart; `jarvis_skill_write` writes `<name>/SKILL.md` and invalidates the catalog. |
| `skills.include` | list | empty | Coding-harness skill names explicitly allowed into Jarvis sessions; every other coding skill is excluded from the Jarvis `skill` catalog/tool |
| `tools.dir` | path | empty → `<workdir>/.jarvis/tools` (`~/jarvis-work/.jarvis/tools`) | Jarvis-owned assistant-authored script tools: `manifest.json` (`[{ id, name?, description, command, args?, params?, timeoutMs? }]`) is loaded into the Jarvis preset scope, hot-reloaded on file change / `fs/observed`, executed through the harness shell service, and listed in the settings status artifact |
| `browser.url` | url | `http://127.0.0.1:17746/mcp` | Browser gateway MCP endpoint |
| `orchestrator.route` | route | `opencode-go/deepseek-v4.1-flash` | Orchestrator route, or `default` to follow the harness |
| `subagents.route` | route | `inherit` | Sub-agent route, or `inherit` |
| `subagents.roles.<role>` | route | inherit | Per-role route override applied to the Jarvis-owned role descriptor at registration (hot re-registered; validated as provider/model when set). `enpoi-orchestration.personas.<role>` stays the operator override ahead of it |
| `hubRouteOverride` | bool | `true` | Let the hub request a route per job within `allowedRoutes` |
| `allowedRoutes` | list | empty | Routes the hub may request; empty means every harness-visible route |
| `prompt` | text | shipped prompt | `jarvis` preset prompt; editable and resettable by restoring the shipped text |
| `visibility.hideSessions` | bool | `true` | Hide the Jarvis workspace's per-job sessions from the main session lists (they stay grouped under the Jarvis workspace); set `false` to show them |
| `jobs.maxConcurrent` | int | `3` | Maximum Jarvis jobs running at once (1..64); each job has its own session, extra jobs queue. `1` = one job at a time (old serial behaviour). Live |
| `debug` | bool | `true` now, `false` at release | D8; when off no `job.activity` events are emitted |
| `memory.path` | path | empty | Jarvis memory database path; empty uses `$DSH_HOME/jarvis/memory.db` (separate from coding memory) |
| `memory.searchOtherStores` | bool | `false` | D9: let Jarvis `memory_search` include read-only matches from the coding memory store (labelled `coding:<origin>`); the reverse is never allowed |
| `memory.keepOnRemove` | bool | `true` | Keep the memory store when the plugin is disabled/removed |
| `limits.defaultTokens` | int | `0` | Operator default token ceiling (0 = none) |
| `limits.defaultWallMs` | int | `0` | Operator default wall-time ceiling |
| `limits.defaultToolCalls` | int | `0` | Operator default tool-call ceiling |
| `limits.maxTokens` | int | `0` | Ceiling on any per-job token limit (0 = none) |
| `limits.maxWallMs` | int | `0` | Ceiling on wall time |
| `limits.maxToolCalls` | int | `0` | Ceiling on tool calls |
| `limits.maxConcurrentSubagents` | int | `4` | D6/§5; documented limit (no per-preset concurrency seam yet — the harness limit comes from `enpoi-orchestration.parameters.subagents.maxActive`) |
| `asks.timeoutMs` | int | `1800000` | Deadline for forwarded approvals/questions; then deny / no answer |
| `fullAccess` | bool | `true` | Full-access Jarvis preset: new job sessions are seeded `danger-full-access` + approval `never`, so own tools/shell/files/internal probes raise no local asks; hub-side approvals stay hub decisions and forwarding still works if an ask arises |
| `roles[]` | list | shipped `errand` + `organizer` | Jarvis-owned subagent roles: `{id, label, persona, route, tools, mcp, skills, groups, spawnable}`. Shipped defaults are editable/removable; `route` is `inherit` or a provider/model validated against `allowedRoutes`/model catalog; `mcp` entries must be Jarvis-owned server ids; empty `tools`/`mcp`/`skills` means the normal role floor / all mounted Jarvis servers / normal skill catalog. Registered through `ctx.subagentRoles.register` with source `jarvis`, re-registered live |
| `effects.readOnlyTools` | list | shipped read-only patterns | Exact or `*` wildcard tool-name patterns treated as side-effect free; shipped defaults include `mcp`, `memory_search`, `skill`, read tools, web, MCP resource probes and the hub read-only roster; any other call reports `effects: unknown` |
| `guard.shellTimeoutMs` | int | `120000` | Shell call deadline in Jarvis sessions; expiry aborts the signal (the shell kills the process) |
| `guard.maxShellCallsPerJob` | int | `16` | Shell calls per job before the stuck guard denies further shell calls (`0` = no cap) |
| `resume.afterRestart` | bool | `false` | `false`: a plugin/harness restart ends an in-flight job `interrupted` (hub resubmits fence+1). `true`: the job is re-queued instead, for a harness that resumes turns in place after restart |

Effective per-job budget: the hub request wins when non-zero, otherwise the
operator default; `limits.max*` clamps both. Tokens are cumulative across a job's session and all its sub-agents and include cache reads/writes.

## Jarvis-owned capabilities

- **MCP**: `mcpServers` entries are mounted as `mcp-client` rows inside the `jarvis` preset scope; headers use `${credential:REF}` templates resolved per call (never stored literals). A failed mount shows in `status.get` and `lastError`. The hub protocol `status` carries an optional additive `mcp` extension (`servers` with live state/toolCount, `sessions[]` with visible `mcp__*` tools and per-server tools) because the vendored v1 status schema has no such field.
- **Skills**: the Jarvis skills directory is registered through the harness `skill-filesystem` provider (`includeDefaultRoots:false`, watch on) in the preset scope; the `skill` tool is shadowed in that scope with `excludedSkills` listing coding skills unless selected in `skills.include`.
- **Tools**: `manifest.json` script tools are registered through `ctx.tools.register` in the preset scope, so they are first-class removable tools visible only to Jarvis; the file is watched and `jarvis_skill_write` / normal `write`/`edit` mutations invalidate skills.
- **Memory**: Jarvis sessions use scoped `memory_save/search/confirm/rescind` tools backed by the Jarvis SQLite store (`memory.path` or `$DSH_HOME/jarvis/memory.db`). Coding sessions keep the global `enpoi-memory` tools over `$DSH_HOME/memory.db`; neither store writes the other. `memory.searchOtherStores` (default `false`) optionally adds read-only coding-store hits, labelled `coding:<origin>`. Hub `memory.add/confirm/rescind` write only the Jarvis store.
- **Settings visibility**: all settings render in the Web/TUI form via the normal settings descriptors. The plugin also publishes a read-only `jarvis.status` settings artifact (`mcp`, `skills`, `tools`, `toolManifestErrors`, `memory` path/size/facts, `skillsDir`, `toolsDir`) refreshed on tool changes and every 5s, exposed by the settings Remote `describeArtifact` and included in the host status row.
- **Self-administration (`jarvis-admin` group, Jarvis seat only, static)**: model-facing `jarvis_settings_get/set` (Jarvis settings namespace path allowlist; the hub credential path is never exposed), `jarvis_mcp_list/save/enable/remove`, `jarvis_skill_list/read/write/delete`, `jarvis_tool_list/read/create/remove`, `jarvis_role_list/save/remove`, `jarvis_seat_groups_get/set` and `jarvis_learning_suggest`. Reads and in-scope creates/changes need no approval; every mutation appends a change entry returned in `job.result changes[]` and the `jarvis.status` settings artifact. Delete tools (`jarvis_mcp_remove`, `jarvis_skill_delete`, `jarvis_tool_remove`, `jarvis_role_remove`) refuse unless the call passes `operatorRequested: true` (the hub sets it only from explicit operator intent) and tell the model to ask the operator otherwise.
- **Learning suggestions (PROVISIONAL, doc 113)**: `jarvis_learning_suggest` records a proposed note/skill/tool/automation/memory with its evidence; `job.result` carries the optional `suggestions[]` and `changes[]` arrays added to the vendored v1 schema.
- **Child controls**: Jarvis `subagent` calls accept optional `tools`, `skills` and `mcp` narrowing arguments that must be subsets of the selected role's surface — narrowing never widens. Children of an owned role receive its personality, tool allowlist, model route, Jarvis-owned MCP server subset and skill list (local skill catalog/loader filter).
- **Shipped skill**: the Jarvis skills dir is seeded with `harness-authoring` (only when absent), pointing to `docs/creator/00-index.md`, the topical deep docs, `21-jarvis-worker-plugin.md`, `docs/subsystems/` and the admin-tools source — not a copy of the docs.
- **Still open (98)**: `limits.maxConcurrentSubagents` is not enforceable per Jarvis tree yet — use the harness `enpoi-orchestration.parameters.subagents.maxActive` limit.

Reset: every field is a normal settings value; clearing a route back to
`default`/`inherit` and restoring the prompt text returns the shipped
behaviour without reinstalling the plugin.
