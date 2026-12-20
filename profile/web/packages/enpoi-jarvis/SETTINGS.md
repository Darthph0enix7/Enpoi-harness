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
| `tools.dir` | path | empty → `<workdir>/.jarvis/tools` (`~/jarvis-work/.jarvis/tools`) | Jarvis-owned assistant-authored script tools: `manifest.json` (`[{ id, name?, description, command, args?, params?, timeoutMs?, readOnly? }]`; absent `readOnly` means write-class for effects) is loaded into the Jarvis preset scope, hot-reloaded on file change / `fs/observed`, executed through the harness shell service, and listed in the settings status artifact |
| `browser.url` | url | `http://127.0.0.1:17746/mcp` | Browser gateway MCP endpoint |
| `orchestrator.route` | route | `opencode-go/deepseek-v4.1-flash` | Orchestrator route (`provider/model` or a model-group/chain id resolved like a session selection), or `default` to follow the harness |
| `subagents.route` | route | `inherit` | Sub-agent route (`provider/model` or chain id), or `inherit` |
| `subagents.roles.<role>` | route | inherit | Per-role route override applied to the Jarvis-owned role descriptor at registration (hot re-registered; `provider/model` or chain id; a chain id resolves to its first ready member and carries the chain). A stale route falls through to inheritance with a diagnostics row. `enpoi-orchestration.personas.<role>` stays the operator override ahead of it |
| `hubRouteOverride` | bool | `true` | Let the hub request a route per job within `allowedRoutes` |
| `allowedRoutes` | list | empty | Route patterns (exact or `*` wildcard) the hub may request per job; empty means every harness-visible route. Entries match a chain id, the chain's resolved member route, or a `provider/model` route |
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
| `limits.goalMaxChars` | int | `32768` | Maximum `job.submit.goal` characters (1..1,000,000); a longer goal is refused with HTTP 400 body `{code:"invalid_request", field:"goal", reason:"too long", limit}` |
| `limits.maxConcurrentSubagents` | int | `4` | D6/§5; documented limit (no per-preset concurrency seam yet — the harness limit comes from `enpoi-orchestration.parameters.subagents.maxActive`) |
| `asks.timeoutMs` | int | `1800000` | Deadline for forwarded approvals/questions; then deny / no answer |
| `fullAccess` | bool | `true` | Full-access Jarvis preset: new job sessions are seeded `danger-full-access` + approval `never`, so own tools/shell/files/internal probes raise no local asks; hub-side approvals stay hub decisions and forwarding still works if an ask arises |
| `peer.allowedDevices` | list | empty = `self` + every paired device | Peer target aliases/device names the Jarvis seat may use without an ask (doc 120 C1). An empty list resolves to `self` plus every caller-role pairing alias; any other target asks. `self`/`local`/`127.0.0.1` address the local host. |
| `peer.allowedWorkspaces` | list | `["~"]` | Workspace roots (absolute paths or `~`; `*` allows every path) the Jarvis peer tools may target without an ask; checked against `cwd`/`path` arguments on `peer_create`, `peer_exec`, `peer_fs_*` and `peer_dispatch`. |
| `peer.allowDestructive` | bool | `false` | Allow destructive peer-admin tools (`peer_exec`, `peer_fs_write`, `peer_settings_set`, `peer_update`, `peer_restart`) without an ask. Default `false`: they ask unless this is enabled or an explicit operator permission row allows the tool. The Jarvis peer allow-lists also bound Full access: an out-of-list or destructive call is denied in Full access instead of auto-allowed. |
| `roles[]` | list | shipped `errand` + `organizer` | Jarvis-owned subagent roles: `{id, label, persona, route, tools, mcp, skills, groups, spawnable}`. Shipped defaults are editable/removable; `route` is `inherit` or a provider/model validated against `allowedRoutes`/model catalog; `mcp` entries must be Jarvis-owned server ids; empty `tools`/`mcp`/`skills` means the normal role floor / all mounted Jarvis servers / normal skill catalog. Registered through `ctx.subagentRoles.register` with source `jarvis`, re-registered live |
| `effects.readOnlyTools` | list | shipped read-only patterns | Exact or `*` wildcard tool-name patterns treated as side-effect free; shipped defaults include `mcp`, `memory_search`, `skill`, read tools, web, MCP resource probes, the hub read-only roster and the peer read tools (`peer_status`, `peer_sessions`, `peer_find`, `peer_asks`, `peer_result`, `peer_device_info`, `peer_models`, `peer_providers`, `peer_settings_get`, `peer_debug`, `peer_fs_read/list/stat/grep`, `peer_sysinfo`). A tool declaring `readOnlyHint: true` (MCP annotation or script-tool `readOnly`) is also read-only; unknown tools and write-class tools report `effects: unknown` |
| `effects.hubReadOnlyTools` | list | shipped hub read-only names (`notes_for`, `notes_search`, `devices_status`, `knowledge_search`, `knowledge_facts`, `calendar_*`, `tasks_list`, `unical_*`, `operator_rules_list`, `automation_*`, `approval_status`, `report_progress`, `collection_*`, `index_list`, `playbook_get`, `learning_suggestions_list`, `fast_tool_list`, `memory_search/list/get`, `revoked`) | Hub MCP tools (`mcp__jarvis-hub__<name>` or bare/raw names; `*` patterns accepted) classified read-only even without a `readOnlyHint` annotation. MCP annotations still win for tools not in this list |
| `effects.readOnlyCommands` | list | shipped read-only command basenames (`ls`, `du`, `df`, `cat`, `head`, `tail`, `sort`, `uniq`, `wc`, `cut`, `tr`, `awk`, `jq`, `find`, `grep`, `rg`, `stat`, `file`, `which`, `tree`, `env`, `printenv`, `realpath`, `basename`, `dirname`, `xargs`, `echo`, `pwd`, `date`, `git`, `ps`, `free`, `uptime`, `sed`) | Shell command names the effects parser accepts as read-only; pipelines, `&&`/`||`/`;` chains are read-only only when every segment is. `N>/dev/null`, `&>/dev/null`, `2>&1` and `>&2` redirects are non-writing; any other redirect, `tee`, `sed -i`, `awk -i`/`system()`/redirect, `find -delete/-exec`, `sort -o`, `uniq in out`, `tree -o`, `xargs`/`env` with non-read-only children, `git` outside status/log/diff/show, `date -s` and unknown commands stay mutating |
| `guard.shellTimeoutMs` | int | `120000` | Shell call deadline in Jarvis sessions; expiry aborts the signal (the shell kills the process) |
| `guard.maxShellCallsPerJob` | int | `16` | Shell calls per job before the stuck guard denies further shell calls (`0` = no cap) |
| `resume.afterRestart` | bool | `false` | `false`: a plugin/harness restart ends an in-flight job `interrupted` (hub resubmits fence+1). `true`: the job is re-queued instead, for a harness that resumes turns in place after restart |
| `notes.enabled` | bool | `true` | Call hub `notes_for` on tool-observable context in Jarvis sessions and inject reference-only notes for the next model step; silently disabled when the hub tool list lacks `notes_for` (`status.mcp.notes` / `jarvis.status.notes` shows `available\|unavailable\|disabled`) |
| `notes.tokenBudget` | int | `600` | Approximate token budget (chars/4) for one injected notes block |
| `notes.maxNotes` | int | `8` | Maximum notes rendered per injection (1..32) |
| `notes.timeoutMs` | int | `300` | Hub `notes_for` timeout in ms (25..300 hard ceiling); failures/timeouts fail open |
| `notes.extractors` | list | browser / computer-use / fs table | Data-driven context extractor table per tool family: `[{family, tools:[pattern…], fields:[{kind, from: arguments\|result\|both, keys?, value: raw\|url\|domain\|path\|dirname\|basename\|git_root\|regex, pattern?, scan?, max?}]}]`; unknown tools still send `tool` and `mcp_server`; edits take effect live |
| `trace.maxEntries` | int | `200` | Bounded `job.result.trace[]` entries (newest kept; 1..200); emitted only when `protocolExtensions.resultTrace` is on |
| `usage.prices` | map | `{}` | Optional per-route USD per 1M tokens `{"provider/model": {input, output, cacheRead?, cacheWrite?}}`; `job.result.usage.cost` is computed only when every contributing route is priced |
| `protocolExtensions.resultLearning` | bool | `false` | Include PROVISIONAL `changes[]`/`suggestions[]` in `job.result` (hub must accept them) |
| `protocolExtensions.resultSuggestionDetail` | bool | `false` | Emit PROVISIONAL extended suggestion item shape (`kind: fact` + `title`/`body`/`trigger`/`confidence`). Off downgrades `fact` to `memory` and folds those fields into `payload.learning` so a strict hub still decodes `suggestions[]` when `resultLearning` is on |
| `protocolExtensions.resultTrace` | bool | `false` | Include PROVISIONAL bounded `trace[]` (`tool`, `context`, `outcome`, `durationMs`) in `job.result` |
| `protocolExtensions.resultUsageDetail` | bool | `false` | Include PROVISIONAL `input`/`output`/`cacheRead`/`cacheWrite`/`reasoning`/`provider`/`model` in `job.result.usage` (`tokens` and `cost` are always present) |
| `protocolExtensions.statusNotes` | bool | `false` | Include PROVISIONAL top-level `status.notes`; `status.mcp.notes` is always sent inside the additive `mcp` block |
| `protocolExtensions.resultEffectsDetail` | bool | `false` | Include PROVISIONAL `job.result.effectUnknownReason` naming the command/tool that kept effects unknown (doc 120 A1) |
| `protocolExtensions.resultOutcome` | bool | `false` | Include PROVISIONAL `job.result.outcome`/`reason` (`incomplete`/`wall_budget`, `provider_unavailable` + chain/pool failure summary; doc 120 D1/D2). `stopReason` carries `wall_budget` / `provider_unavailable` even when off |
| `protocolExtensions.sessionChanged` | bool | `false` | Emit PROVISIONAL `session.changed` stream events when a peer-created Session finishes, waits for the user, or fails (doc 120 C1) |
| `protocolExtensions.statusCapabilities` | bool | `false` | Include PROVISIONAL `status.capabilities` (depth 1 effective manifest), `status.limits` (`{goalMaxChars, unit:"characters"}`) and flat `status.protocolExtensions` in status snapshots (lane w116). Off for strict hubs; `capabilities.get` (`{type,requestId,depth?}`) always answers the same manifest on demand |
| `protocolExtensions.resultTraceCompleteness` | bool | `false` | Include PROVISIONAL `job.result.traceCompleteness` (`totalSeen`, `dropped`, `pending`, `returned`, `complete`, `coverage`; a trace with dropped or pending calls is not complete; lane w116). Off for strict hubs |

Effective per-job budget: the hub request wins when non-zero, otherwise the
operator default; `limits.max*` clamps both. Tokens are cumulative across a job's session and all its sub-agents and include cache reads/writes.

PROVISIONAL per-job output cap: `job.submit.limits.maxOutputTokens` (doc 115 §5) caps each model step's `maxTokens` for that job session only (the smaller of the route/default and the cap); absent leaves the route default. It is ignored when absent.

## Jarvis-owned capabilities

- **MCP**: `mcpServers` entries are mounted as `mcp-client` rows inside the `jarvis` preset scope; headers use `${credential:REF}` templates resolved per call (never stored literals). A failed mount shows in `status.get` and `lastError`. The hub protocol `status` carries an optional additive `mcp` extension (`servers` with live state/toolCount, `sessions[]` with visible `mcp__*` tools and per-server tools) because the vendored v1 status schema has no such field.
- **Skills**: the Jarvis skills directory is registered through the harness `skill-filesystem` provider (`includeDefaultRoots:false`, watch on) in the preset scope; the `skill` tool is shadowed in that scope with `excludedSkills` listing coding skills unless selected in `skills.include`.
- **Tools**: `manifest.json` script tools are registered through `ctx.tools.register` in the preset scope, so they are first-class removable tools visible only to Jarvis; every self-built script tool is canonically named `jarvis_user_<id>` (an older `jarvis_<id>` manifest row and `jarvis_tool_create` both normalize through the same rule, so the tool stays a member of the Jarvis `jarvis` group and is callable from `tools.list`/`tool.call`); the file is watched and `jarvis_skill_write` / normal `write`/`edit` mutations invalidate skills.
- **Memory**: Jarvis sessions use scoped `memory_save/search/confirm/rescind` tools backed by the Jarvis SQLite store (`memory.path` or `$DSH_HOME/jarvis/memory.db`). Coding sessions keep the global `enpoi-memory` tools over `$DSH_HOME/memory.db`; neither store writes the other. `memory.searchOtherStores` (default `false`) optionally adds read-only coding-store hits, labelled `coding:<origin>`. Hub `memory.add/confirm/rescind` write only the Jarvis store.
- **Settings visibility**: all settings render in the Web/TUI form via the normal settings descriptors. The plugin also publishes a read-only `jarvis.status` settings artifact (`mcp` including `notes` availability, `notes`, `skills`, `tools`, `toolManifestErrors`, `memory` path/size/facts, `skillsDir`, `toolsDir`) refreshed on tool changes and every 5s, exposed by the settings Remote `describeArtifact` and included in the host status row.
- **Self-administration (`jarvis-admin` group, Jarvis seat only, static)**: model-facing `jarvis_settings_get/set` (Jarvis settings namespace path allowlist; the hub credential path is never exposed), `jarvis_mcp_list/save/enable/remove`, `jarvis_skill_list/read/write/delete`, `jarvis_tool_list/read/create/remove`, `jarvis_role_list/save/remove`, `jarvis_seat_groups_get/set` and `jarvis_learning_suggest`. Reads and in-scope creates/changes need no approval; every mutation appends a change entry returned in `job.result changes[]` and the `jarvis.status` settings artifact. Delete tools (`jarvis_mcp_remove`, `jarvis_skill_delete`, `jarvis_tool_remove`, `jarvis_role_remove`) refuse unless the call passes `operatorRequested: true` (the hub sets it only from explicit operator intent) and tell the model to ask the operator otherwise.
- **Learning suggestions (PROVISIONAL, doc 113)**: `jarvis_learning_suggest` records a proposed note/skill/tool/automation/fact with `title`, `body`, optional `trigger` and `confidence` alongside `summary`/`evidence`; the Jarvis prompt asks the worker to record reusable learnings. `memory_save` keeps writing the local Jarvis memory cache and also records a `fact` learning suggestion (the hub has no plugin→hub memory write event/tool yet; hub memory stays canonical once suggestions[] land). `job.result` carries the optional `suggestions[]` and `changes[]` arrays added to the vendored v1 schema, behind `protocolExtensions.resultLearning`.
- **Notes injection (PROVISIONAL, doc 113 §3)**: `tools/pre-execute`/`post-execute` extract context per `notes.extractors`, call `mcp__jarvis-hub__notes_for` through the session's mounted hub MCP client (per-call job headers apply), dedupe per job+trigger and inject short labelled notes via `agent.inject(createUserMessage(...))` (logged `user/message`, source `enpoi-jarvis-notes`, form `recall`) for the next model step. Budget/count are bounded; errors/timeouts fail open. The hub response shape `{notes:[{id,title,item,tokens,matched}], text, tokens, …}` is parsed (`item` is the note text, `title` its label) and covered by `jarvis-worker.e2e.ts`. The vendored `mcp.notes` (and optional top-level `notes` behind `protocolExtensions.statusNotes`) reports availability.
- **Effects classification (doc 115 §2, doc 120 A1/C1)**: a job reports `effects: none` only when no write-class tool ran: no fs mutation (`edit`/`write`/`apply_patch`/`mkdir`/`rm`…), no jarvis-admin or memory-store mutation, no script tool without `readOnly`, no MCP tool without `readOnlyHint: true` (MCP annotations are preserved on the tool definition) or a known hub read-only name in `effects.hubReadOnlyTools`, and no shell command outside the conservative read-only parser (`effects.readOnlyCommands`). Peer read tools (`peer_status`, `peer_sessions`, `peer_find`, `peer_asks`, `peer_result`, `peer_device_info`, fs reads and sysinfo) are read-only; `peer_exec`/`peer_fs_write` stay write-class. A model's explicit `effects: ...` declaration is honored only when the classifier found no write-class call.
- **Peer access (doc 120 C1)**: the Jarvis seat pre-attaches the `peer` session family (single-turn worker jobs can call `peer_status`/`peer_sessions`/`peer_find`/`peer_create`/`peer_ask`/… immediately; `peer-host`/`peer-admin` stay on-demand), and a capability-policy seam resolves `peer_*` on the Jarvis seat as `allow` inside `peer.allowedDevices`/`peer.allowedWorkspaces` and `ask` outside; destructive peer-admin stays `ask` unless `peer.allowDestructive` or an operator permission row opts in.
- **Routes (doc 115 §1–§2)**: a per-job `route`, configured default, role/child route and chain member may be a `provider/model` or a model-group/chain id resolved through the same `modelChains` machinery session selection uses. A chain resolves to its first ready member (skipping cooling/stale/deprecated links) and carries the chain id on the session selection for runtime failover. A refused hub-requested route is reported in `job.activity` (`kind: route.refused`) and `job.result.stopReason`/`summary`; a stale configured/role/default/keeper/summariser route falls through to the next ready chain member or session default and records a `model-routes/*` diagnostics row naming the stale reference.
- **HTTP aliases (doc 114 §2/direct tool calls)**: `POST /v1/tool.call` (hub `HarnessRequest` body `{requestId, tool, arguments, timeoutMs?, automationId, runId?}`; numeric `runId` accepted) and `GET` or `POST /v1/tools.list` (`?requestId=` optional on GET) map to the same bearer-authenticated tool gateway as the protocol `tool.call`/`tools.list` requests. Every `tools.list` entry carries an explicit `readOnly` boolean (and `readOnlyHint` when declared by MCP annotations or a script manifest), derived from annotations, script declarations, the built-in classification table, and explicit `false` for unknown tools. `tool.call.timeoutMs` is honoured up to the 10-minute cap.
- **Usage and trace (PROVISIONAL, doc 113 §5–§6)**: `job.result.usage` is always present with `tokens` (and `cost` when priced); extended buckets/provider/model and the bounded redacted `trace[]` sit behind `protocolExtensions.resultUsageDetail` and `protocolExtensions.resultTrace` so the strict live hub keeps working with switches off.
- **Child controls**: Jarvis `subagent` calls accept optional `tools`, `skills` and `mcp` narrowing arguments that must be subsets of the selected role's surface — narrowing never widens. Children of an owned role receive its personality, tool allowlist, model route, Jarvis-owned MCP server subset and skill list (local skill catalog/loader filter).
- **Shipped skill**: the Jarvis skills dir is seeded with `harness-authoring` (only when absent), pointing to `docs/creator/00-index.md`, the topical deep docs, `21-jarvis-worker-plugin.md`, `docs/subsystems/` and the admin-tools source — not a copy of the docs.
- **Embedding diagnostics (doc 120 A4)**: the embedder supervisor keeps `lastCrashReason` separate from the circuit message, warns on every sidecar exit/kill reason (code/signal/watchdog), exposes `lastCrashReason`/`crashCount`/`circuitOpenUntil` in `embed.status` and `status.get`, ref-counts `setIndexing` around batch embedding, and makes the circuit half-open after its cooldown.
- **Context targets (doc 120 A3)**: `job.submit.context.targets: ["harness"]` is accepted; the Jarvis prompt allows harness-source edits only when declared and the job brief adds the targets line. H4 automation-run headers and the H5 `mcp__jarvis-hub__notes_for` probe path are unchanged and covered by the e2e suite.
- **MCP runtime mounting (doc 120 C4)**: the `mcp` tool is in the `mcp` tool group (visible to the Jarvis seat); a Jarvis job/runner can list configured-but-unmounted catalog servers, mount/unmount one for its session, and mounted tools appear in `tools.list`/`tool.call` after the session surface refreshes.
- **Still open (98)**: `limits.maxConcurrentSubagents` is not enforceable per Jarvis tree yet — use the harness `enpoi-orchestration.parameters.subagents.maxActive` limit.

Reset: every field is a normal settings value; clearing a route back to
`default`/`inherit` and restoring the prompt text returns the shipped
behaviour without reinstalling the plugin.

## Protocol extensions and context settings (lane w120)

`protocolExtensions.resultOutcome` now also classifies a refused hub-requested
route as `outcome: "refused"`, `reason: "route_unavailable"`.
`protocolExtensions.resultSuggestionContext` (default false) adds the
first-class `suggestions[].context[]` mirror of `payload.observedContext`.
`notes.tlds` (shipped default common + reserved TLD labels) is the known-TLD
list for domain scanning; dotted file names such as `foo.txt` are never
reported as domains.
