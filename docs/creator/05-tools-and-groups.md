# 05 — Tools & tool groups

The surface a model sees = the mounted tool registry **minus** whatever the tool-group presentation filter denies. Path convention: `packages/enpoi-*` is the installed profile bundle's `packages/` tree; other `packages/...` paths are the harness checkout. Two mechanisms shape the surface; know which one you are touching: groups control *visibility*, the permission policy controls *execution* (file 04).

## 1. The default tool set on install

The captured rosters in `scripts/tool-inventory/expected-<preset>.json` record what each preset advertises in the built profile. Each fixture includes an artifact receipt; the fixture check rejects stale captures. `apps/web/tests/keyless-tool-inventory.e2e.ts` boots the shipped composition with an isolated child environment, owned home and state paths, and a local fake model. It captures the tool schemas from one simulated turn per preset and compares them with the runtime wire log.

| Preset | Inventory status | Fixture |
|---|---|---|
| orchestrator | Captured; count and artifact receipt in fixture | `scripts/tool-inventory/expected-orchestrator.json` |
| sysadmin | Captured; count and artifact receipt in fixture | `scripts/tool-inventory/expected-sysadmin.json` |
| creator | Captured; harness-authoring + settings tools, pre-attached creator group, and static automation read tools | `scripts/tool-inventory/expected-creator.json` |

The exact counts live in the fixtures, not in this file: a shipped tool-surface change (for example a new group member) must recapture all three. The creator carries the `creator` group's four harness-authoring/settings tools (`cordis_inspect`, `plugin_manager`, `settings_describe`, `settings_mutate`) and the static `automation` group's two read tools (`schedule_list`, `schedule_view`); connections, connections-admin and automation-write are on-demand and detached, `peer` and `debug` are on-demand and detached unless an operator pre-attaches them, so no `peer_*`/`connections_*`/`schedule_create` name appears in a shipped fixture.

Capture requires a current host build, verified profile-bundle fingerprints, and a validated client build record. Set `DSH_KEYLESS_INVENTORY_CAPTURE=1` to run it and `DSH_TOOL_INVENTORY_WRITE=1` to update fixtures after reviewing the printed tool differences. Requests are restricted to the test server's own port; this is a test guard, not an OS sandbox. The receipt records profile source/output fingerprints, external package artifacts, selected host artifacts, and the client build record. HEAD is informational, not a freshness condition. `DSH_INVENTORY_DEV_BLOCKED=1` permits only the development assertion for explicitly stale fixtures; it is not release evidence.

The capture includes shipped compatibility exemptions, but no operator settings. A live session can additionally advertise operator-enabled `web_search`, attached groups, custom tools, or operator compatibility overrides. `scripts/preset-tool-inventory.mjs` is the separate live-wire probe and spends one model call per preset. `scripts/tool-inventory/roster-baseline.json` is its historical baseline; `scripts/tool-roster-diff.mjs` can report drift from that baseline even when the shipped-default capture is current.

The **permission** side is complete by construction: `packages/enpoi-capabilities/tests/tool-defaults-completeness.spec.ts` fails a newly advertised preset tool until it has an explicit `SHIPPED_TOOL_DEFAULTS` row or a documented `SHIPPED_TOOL_DEFAULT_EXEMPTIONS` prefix, and the Permissions page reads the generated host mirror instead of a hand-kept list (04 §1).

A delegated child sees a narrower catalog than its parent. The board plugin refuses a mutation from a session with a durable parent unless `context.board.subagentsWrite` is on, and the child catalog exposes only the read tools by default; `SHARED_CHILD_KEEP` keeps the read-only board tool, `ctx_search`/`ctx_expand`, and `compressor_retrieve` on every child surface, including an explicit operator or role allowlist. Only an explicit operator `deny` removes a keep name (`packages/subagent/tool-subagent/src/index.ts:503-563`).

The shipped group catalog is data (`profile/web/packages/enpoi-tool-groups/src/catalog.ts`). Static groups are always presented; on-demand groups must be attached:

| Group | Mode | Members |
|---|---|---|
| `core` | static | ask_user_question, bash, edit, glob, grep, read, read_image, skill, subagent, todo_write, web_fetch, web_search, write |
| `agents` | static | answer_child, escalate_to_user, list_subagent_models (conditional registration; static on every root seat and Jarvis so a parent can answer a parked child without an attach turn), switch_child_model |
| `plan` | static | exit_plan_mode (registered only while plan mode is active) |
| `councils` | static | oracle_review, request_evidence, council_list |
| `jobs` | static | job_kill, job_list, job_output |
| `board` (Board = project briefing) | static | board_read, board_write (legacy `whiteboard_*` aliases are retired) |
| `memory` | static | memory_confirm, memory_get, memory_rescind, memory_save, memory_search (main seats only; Jarvis uses `jarvis_memory_*`) |
| `recall` (merged context + recall) | static | ctx_search, ctx_expand, session_event_read, session_event_search, session_search |
| `mcp` | static | `mcp__*` — hub and Jarvis-owned MCP tools registered in the live roster |
| `jarvis` | static | coding_memory_search, jarvis_memory_*, jarvis_skill_write, jarvis_user_* (Jarvis seat only in practice; disjoint from `jarvis-admin`) |
| `jarvis-admin` | static (seat `jarvis`) | 20 explicit jarvis_* admin tools |
| `compressor` | static | compressor_retrieve — presented only where `dsh-compressor` registered it and the seat allows the group |
| `automation` | static (seat `creator`) | schedule_list, schedule_view |
| `fleet` | on-demand | send_message, list_agents, wait_agent, interrupt_agent |
| `tuning` | on-demand (seats orchestrator/sysadmin/creator) | optimize_tools |
| `scripts` | static (all seats, including children) | run_session_script |
| `goals` | on-demand | create_goal, get_goal, update_goal |
| `council-admin` | on-demand | council_register |
| `deliberation` | on-demand | roundtable, chorus |
| `ralph` | on-demand | ralph |
| `research` | on-demand (seats + preAttach librarian/explorer) | custom_research-fetch, custom_research-verify |
| `deliverables` | on-demand | present |
| `debug` | on-demand | diagnostics_report, session_debug, session_event_trace, session_trace, fast_report |
| `sessions` | on-demand (`directCall: true`) | peer_status, peer_sessions, peer_find, peer_read, peer_peek, peer_create, peer_rename, peer_archive, peer_ask, peer_asks, peer_answer, peer_cancel, peer_dispatch, peer_result, peer_models, peer_switch_model |
| `devices` | on-demand | peer_exec, peer_fs_read, peer_fs_write, peer_fs_edit, peer_fs_list, peer_fs_stat, peer_fs_grep, peer_sysinfo, peer_device_info, peer_update, peer_restart, peer_settings_get, peer_settings_set, peer_providers, peer_debug, device_list, device_pending, device_approve, device_refuse, device_revoke, device_sharing_get, device_sharing_set, device_mode_set |
| `creator` | on-demand (preAttach + seat `creator`) | cordis_inspect, plugin_manager, settings_describe, settings_mutate |
| `connections` | on-demand (seat `creator`) | connections_status, connections_pending, connections_sync_status |
| `connections-admin` | on-demand (seat `creator`) | the other 10 connections_* pairing/sync mutations |
| `automation-write` | on-demand (seat `creator`) | schedule_create, schedule_edit |
| `mcp-browser` | on-demand | `mcp__browser__*` (browser gateway; the hub MCP server stays in static `mcp`) |

Legacy group ids from pre-2.59 operator data resolve to the new ids: `whiteboard`→`board`, `context`→`recall`, `reporting`→`debug`, `peer`→`sessions`+`devices`, `peer-host`→`devices`, `peer-admin`→`devices`, `connections`→`connections`+`connections-admin`, and an old `automation` override also governs `automation-write`. `LEGACY_GROUP_ALIASES` (attached-set migration) maps `peer`→`sessions` only; `LEGACY_RENAMED_ALIASES` (stored operator overrides) maps `peer`→`sessions`+`devices` so turning the old `peer` toggle off never widens access to `devices` (`catalog.ts`). `toolGroups/change` logs carrying old attached ids migrate on fold, settings toggles/overrides/preAttach expand, and `tool_groups attach`/`detach` accepts the legacy id.

The `creator`, `connections`, `connections-admin`, `automation`, and `automation-write` groups declare `seats: ['creator']`, so orchestrator and sysadmin can neither see nor attach them; only `creator` still pre-attaches to the creator seat exactly like before. `tuning` is restricted to the three root seats and `research` to librarian/explorer. The `sessions`, `devices`, `debug`, `fleet` and other on-demand families are shared: no `seats` restriction and empty `preAttach`, so a fresh session starts detached and only an operator `seats.<seat>.preAttach` entry (or `tool_groups attach`) brings one in. `sessions` carries `directCall: true` (listed in `tools.list` and callable via `tool.call` without attaching the group); `devices` deliberately has no `directCall` so the hub's direct-call surface cannot bypass the Jarvis peer policy seam for `device_*` tools. `peer_models` is read-only discovery; `peer_switch_model` mutates the remote session's next-turn route. Anything not named by a group is never denied by the filter — it fails open. The `scripts` family is static and carries `run_session_script` so session scripts created by tool optimization stay runnable by subagent children; `optimize_tools` remains root-only in `tuning`. Automatic optimization (`enpoi-tool-optimization`) runs on the first model request after a context fold in a root session, whether a user message or a background result caused it. That request waits for one short plan from the session's main model at its lowest reasoning effort, then goes out with the new tool list; after `toolOptimization.wakeTimeoutMs` (30 s) it continues with unchanged tools. `toolOptimization.route` overrides the model (`provider/model` or `chain:<group>`), and `trigger: after-fold` restores the background run. It makes no model call when no removable tool group or MCP server would pay back the cost, or when the tool list is unchanged since the last plan. `tool_groups` itself is never a group member. `run_code` is a reserved presentation transport and cannot be filtered.

### 1a. Seat policies, `unlisted: deny`, auto-detach, and static groups

- `seats.<seat>.unlisted` (`deny` | `keep`, default `keep`) — how a seat treats roster tools that belong to no group the seat may use. Shipped `jarvis` policy is `unlisted: deny` with `core`, `agents`, `memory`, `mcp`, `mcp-browser`, `jarvis`, `jarvis-admin`, `scripts`, `sessions`, `devices` allowed: `sessions`, `devices` and `mcp-browser` are on-demand (attachable via `tool_groups`, detached by default), and `compressor_retrieve`, `mcp` lifecycle/resource tools, `settings_*`, debug, etc. are hidden by absence. Operator seats keep fail-open `keep`.
- `seats.<seat>.groups` (`Record<group id, boolean>`) — per-seat on/off toggles merged over the shipped seat policy. The Jarvis Settings tab writes `toolGroups.seats.jarvis.groups.<id>` through `enpoiJarvis.seatGroupsSet` (see 21); an operator can toggle a group that is visible to the Jarvis seat without a restart.
- `autoDetachTurns` (non-negative integer, default `20`, `0` = never) — an attached on-demand group that has no member call for N consecutive `turn/end` boundaries is detached automatically with a durable `tool-groups/change` event. Seat-declared pre-attach groups (the creator's `creator` group) are exempt; a member call resets the group's counter. Late tool registrations re-ensure every agent on `tools/change`.
- Static shared groups `mcp` (`mcp__*`), `jarvis` (`jarvis_memory_*`, `jarvis_user_*`, plus explicit names), and `compressor` (`compressor_retrieve`) resolve pattern members against the live registry roster; a tool registered only where its plugin is mounted is therefore presented only on seats whose policy allows that group (Jarvis does not allow `compressor`). `mcp-browser` (`mcp__browser__*`) is on-demand and denies its members until attached.
- The static `recall` group stays on for every seat; only an explicit operator `groups.recall.enabled: false` hides it. Attaching/detaching is presentation only — every member keeps its own permission row and capability backstop.

## 2. The `tool_groups` meta-tool

Registered by `enpoi-tool-groups` for every agent of the preset that mounts it (`index.ts:451-520`). Actions: `list`, `attach`, `detach`.

- `list` is read-only and never asks; `attach`/`detach` defer to the normal permission policy **unless** the target group is inside the calling seat's own declared pre-attach set — attaching what the seat already declares is the seat's own behaviour, not new authority (`index.ts:558-572`). The listener registers `prepend` so an allow runs before the capability policy's ask; an operator capability-disable still wins.
- A change is durable immediately but takes effect **next turn**: the tool result says "END YOUR TURN NOW" and calls to the pending group's tools return a named hint instead of `UNKNOWN_TOOL` (`index.ts:232-242`, `601-607`).
- Durable state is the `tool-groups/change` event carrying the complete post-change set (`projection.ts:18-26`, `51-57`), folded into the `toolGroups` session projection; a resumed session restores exactly its attached set (`projection.ts:3-9`). Planning reads the durable set, so two attaches in one turn compose (`index.ts:480-483`).

## 3. Seat pre-attach

A seat is a preset/agent identity. `Config.seat` defaults to `'default'` (`index.ts:44-52`). Resolution:

- Operator override: `enpoi-orchestration.toolGroups.seats.<seat>.preAttach` (string[]).
- Else the union of each group's own `preAttach` entries for that seat (`preAttachFor`, `catalog.ts`). A group that names the seat in `preAttach` is part of the seat's purpose, so an operator override ADDS to it rather than replacing it; an old override such as `creator: [debug]` can no longer strip the creator's authoring tools.
- Unknown ids are ignored and disabled groups dropped; order follows the catalog.
- Shipped group defaults: the `creator` group carries a seat pre-attach (`preAttach: ['creator']`), so the creator seat starts with its four creator tools (`cordis_inspect`, `plugin_manager`, `settings_describe`, `settings_mutate`); connections is no longer pre-attached. `SHIPPED_SEAT_PREATTACH` pre-attaches `sessions` and `devices` to the `jarvis` seat (the worker runs single-turn jobs, so its peer session family is attached from the first turn). The `research` group pre-attaches to the delegated `librarian`/`explorer` role seats (generic `Librarian: …`/`Explorer: …` descriptor labels resolve to those seats). Every other seat starts detached (`catalog.ts`). An operator `seats.<seat>.preAttach` entry adds to that set. `seats.<seat>.unlisted` (`deny`/`keep`) and `seats.<seat>.groups` toggles are resolved by seat policy (§1a); `autoDetachTurns` (default 20; 0 = never) detaches unused attached on-demand groups, exempting seat-declared pre-attach.
- An operator seat entry is unioned with the mandatory group-level names; it cannot strip a seat's own authoring surface. Read the profile document before asserting a seat's set; an operator override still adds groups and can disable a whole group with `groups.<id>.enabled: false`.
- A delegated child carries the **parent's** preset; its real seat is read from its `subagent/descriptor` label — `roundtable seat: pragmatist`, `council chair: …`, etc. (`seatOfAgent`, `index.ts:300-338`; `seatOfDescriptorLabel`, `catalog.ts:464-483`). An unrecognized label falls back to the mount seat.

## 4. Hiding vs advertising

- The filter is deny-only and membership-driven: a name is denied only when its group is disabled or is an enabled on-demand group that is not attached (`denyNames`, `catalog.ts:497-525`). It installs per agent as `tools.restrict({ deny })` in a plugin-owned scope (`index.ts:352-390`); a preset switch disposes the old filter with the old mount.
- **Fail open, never silently**: a filter that cannot install hides nothing and records a `tool-groups/inert` diagnostics incident once per session (`index.ts:374-382`); if the projection registry is missing, `attach`/`detach` refuse with "tool groups are unavailable … failing open" and the menu still renders (`index.ts:496-503`).
- Advertising under an impossible approval policy (`never`, i.e. delegated children): only tools whose resolution is a final `deny` are dropped; an `ask` **stays advertised** because it is forwarded to the nearest live root (file 04 §6). bash is judged by its tool-level row, not by the empty-command guard (`policy.ts:695-758`; caller at `index.ts:261-297`).
- Capability-disabled tools are stripped from the tool schema and their prompt guidance is pruned in the same assemble pass (`index.ts:252-311`). An operator can also disable the `tool_groups` meta-tool itself via `capabilities.tools.tool_groups === false` (`index.ts:503-511`).

## 5. The prompt menu

`tool-groups:menu` renders in the system prompt at order `2950` (after tool guidance, before MCP servers): one line per enabled on-demand group with purpose, tool count, and state — `attached`, `not attached`, or `attached — applies from the next turn` (`index.ts:423-447`; `renderMenuText`, `catalog.ts:569-600`). Static groups are omitted (there is nothing to attach). An agent with no on-demand groups gets no section.

## 6. The operator surface (Capabilities Control Center)

The operator surface is the **Capabilities Control Center** right-sidebar tab (`$REPO/packages/client/ui-brand-enpoi/src/client/CapabilitiesBody.tsx`; registration `index.ts:294-358`): it renders the effective surface for its bound session — MCP Tool Suites, Specialist Skills, Subagents, Councils, Tool Flags — as on/off toggles. On a blank/new-session page it authors the profile defaults (`enpoi-orchestration.capabilities`); in a live session it writes durable session overrides (the `capabilities/overrides` event), with a per-row `session` badge and Reset (09, 10 §Defaults vs session overrides). Tool-group overrides still have no dedicated UI: edit `enpoi-orchestration.toolGroups` through the settings document (`groups.<id>.enabled`, `seats.<seat>.preAttach`, schema at `packages/enpoi-capabilities/src/index.ts:140,184`). The plugin reads the document hot (`index.ts:277-278`), so an edit applies to the next ensure (next turn).

## 7. How groups and permissions interact

1. Groups shape what is *presented* (this file). The permission policy then resolves `allow/ask/deny` per dispatch (file 04).
2. A group never grants execution rights: attaching `debug` only makes its tools visible; their policy rows (ship: read-only introspection `allow`, `session_debug` `allow`) still decide each call (`packages/enpoi-capabilities/src/policy.ts:237-240`).
3. A capability-disable (Capabilities toggle) beats both: the call is denied before policy, and the schema is stripped so the model cannot even attempt it.

## 8. Custom command tools (operator-authored)

- Data is the `customTools` array in the `enpoi-orchestration` document: `{ id, name, description, params: [{ name, type: string|number|boolean, required, description }], command }`; ids and param names are kebab-case, max 16 params, 8192 command chars (`$PROFILE/packages/enpoi-custom-tools/src/render.ts:8-19,45-63`).
- Authored in Settings → Dynamic → Skills & tools → Tools → **+ Add tool** (params editor with per-row name/type/required/description; the command template textarea uses `{{param}}` placeholders); Edit and Delete sit on each custom row (`$REPO/packages/client/ui-brand-enpoi/src/client/dynamic/SkillsPanel.tsx:790-903,671-702`).
- Each record registers one real harness tool `custom_<id>` with the declared JSON parameter schema, hot-applied on `settings/document-updated` (`enpoi-custom-tools/src/index.ts:150-208,256`); the model sees the record's description and parameters.
- Execution renders the template: every `{{param}}` becomes a POSIX single-quoted shell word (`'…'`, embedded `'` escaped as `'\''`) — never raw interpolation — then runs through `ctx.shell` under the session's standing sandbox policy; stdout, stderr, exit code, signal, and timeout are returned honestly (`render.ts:116-118,144-162`; `index.ts:169-200`).
- The guard is the same `tools/pre-execute` listener bash uses: the plugin exposes the `customToolCommands` seam, enpoi-capabilities renders the command through it and feeds it into `resolvePolicy`, so dangerous verbs, wrappers, and interpreters ask or deny exactly as for bash — a deny wins (`enpoi-custom-tools/src/index.ts:241-250`; `packages/enpoi-capabilities/src/index.ts:1384-1394`; the same danger evaluation, `policy.ts:939-953`).
- Permission default: creating a tool writes its `permissions.tools.custom_<id>` row as `ask` in the same settings write as the record, so first use is operator-granted; the Permissions page lists the row automatically from the live registry (`$REPO/packages/client/ui-brand-enpoi/src/client/dynamic/SkillsPanel.tsx:495-498`; `$REPO/packages/client/ui-brand-enpoi/src/client/permissions-model.ts:413-448`). Delete removes the record and unsets that permission row in one write (`$REPO/packages/client/ui-brand-enpoi/src/client/dynamic/SkillsPanel.tsx:516-523`).
- Failure modes: an invalid record is skipped with its reason on stderr and keeps its last good registration (`index.ts:210-231`); a malformed placeholder or unknown parameter fails before execution (`render.ts:154-160`); without the plug-in the name alone resolves through the matrix/defaults.
- Shipped research tools (the two worked-example records; wire names `custom_research-fetch` and `custom_research-verify`, both seeded `allow` in this profile): `custom_research-fetch` renders `node $PROFILE/scripts/research-fetch.mjs --url {{url}} --dir {{dir}} --name {{name}}` — required `url` (public http(s)) and `dir` (the run's `sources/`), optional `name` slug — fetches one page, archives it as `sources/NN-slug.md` plus an `index.json` entry, and returns metadata only, so the page text never enters the conversation; `custom_research-verify` renders `node $PROFILE/scripts/research-verify.mjs --run-dir {{run-dir}}` — required `run-dir` containing `sources/` and `claims/` — mechanically anchors every claim's verbatim quote against its archived source (exact → normalized → fuzzy ≥0.85 = weak) and exits non-zero unless all claims anchor, writing `verification.json`/`verification.md`. The `research` skill consumes both end-to-end; `07` §2/§6 documents the librarian that runs it. The records themselves are ordinary `customTools` entries — copy them as the template for a new tool's params and command (`06` §7 owns the authoring surface).

## 9. Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| `unknown tool group "x"` | typo / group not shipped | the refusal lists known ids (`catalog.ts:527-538`) |
| attach refused "always on" | target is `static` | nothing to do; static groups are always presented |
| attach refused "disabled by the operator" | `toolGroups.groups.<id>.enabled: false` | re-enable in settings |
| tool call fails with "not callable yet" | attached this turn | end the turn; it is callable next turn (`index.ts:584-590`) |
| tool call fails with `UNKNOWN_TOOL` for a group tool | group never attached | call `tool_groups` attach first |
| `tool_groups` missing entirely | the preset declaration does not mount `enpoi-tool-groups` | add the row to that `preset-<id>` declaration's `config.plugins` in `$PROFILE/cordis.patch.yml`, then restart |
| attach refuses "failing open" | no `sessionProjections` service | restore the projection plugin; groups keep working only as a static base surface |
| `peer_*` answers `peer/capability-missing` | the remote host does not advertise the capability | upgrade the host: the message reads `host does not advertise <cap>; upgrade the host` |
| `peer_switch_model` answers `peer/conflict` with `reason: busy` | the remote session is running or waiting | wait for the session to go idle, then switch; a switch never interrupts a live turn |

## 10. Programmatic tool calling (run_code) & execution rules

`run_code` provides Programmatic Tool Calling (PTC) via `packages/workflow/workflow-ptc`. It allows models to write and execute a TypeScript script that orchestrates tool calls in a single round-trip without multi-turn LLM latency or transcript bloating:
- **Presentation mode**: Configured as `mode: both` across all main agents (`orchestrator`, `sysadmin`, `creator`) and subagents (`fixer`, `explorer`), giving agents both direct tools and `run_code`.
- **Permission default**: Shipped as `allow` in `SHIPPED_TOOL_DEFAULTS`, so script execution runs silently without approval pauses. Inner tool calls (e.g. `tools.bash`, file writes) still pass through the `enpoi-capabilities` pre-execute danger evaluator.
- **Three binding execution rules**:
  1. **Fresh Node process**: Each invocation executes in a separate Node subprocess. No variables, modules, or memory carry across calls. Never park intermediate state in a temporary directory.
  2. **Erasable TypeScript only**: Uses Node's type-stripping runtime. Do not use runtime TypeScript constructs like `enum` or `namespace`; use plain objects and types.
  3. **Lossless JSON arguments**: Arguments passed to tools must be strictly JSON-serializable. Do not pass `undefined` inside objects or arrays; the bridge serializer rejects them outright.

## 11. Per-tool behavior contracts

### `list_agents` paging

`list_agents` takes `status` (`running` | `inactive`) and `query` (a case-insensitive substring over the child id and label) filters, plus `limit` and `offset`. `limit` defaults to 20 and clamps to 100; `offset` clamps at 0. Both bound only the rendered text: the structured result carries every matching row, so a `run_code` program receives the full array and filters it itself, while the rendered footer reports the displayed range, the running/inactive totals, and the next offset. A `status` filter drops diagnostic rows (they carry no status); a `query` can still select one by id. `scope: 'descendants'` adds each row's `parent` and `depth` (`packages/subagent/tool-subagent-control/src/list-agents.ts`).

### `compressor_retrieve`

`dsh-compressor` mounts from the profile patch row and crushes eligible tool results in-process, replacing each with a `<<compressor:<64 hex>>` locator. `compressor_retrieve` takes that locator or the bare hash and returns the original text from `$DSH_HOME/dsh-compressor/<sha256>`; an unknown hash is an error. The store is content-addressed and not session-scoped, so a session that holds a hash can retrieve text another session produced — the hash is the only key. Compression skips a fixed tool set (`read`, `glob`, `grep`, `write`, `edit`, `web_search`, `web_fetch`, `compressor_retrieve`, `headroom_retrieve`), results under 50 estimated tokens or 500 characters, protected error output of at most 8,000 characters (an `isError` result, or two distinct error indicators), recent source code, and results already carrying a compressor locator or an official spill notice. There is no compressor-specific control: the profile mounts the row unconditionally, a `capabilities.tools.compressor_retrieve: false` entry hides the retrieval tool (it is not a Tool Flag row on a fresh home), and a missing native addon leaves content unchanged with one stderr warning. The shipped `dsh-base` composition mounts `spill-policy` with `maxInlineTokens: 12500` before the profile's compressor row, so a successfully spilled result carries the official notice and the compressor leaves it untouched; compression therefore applies to results the spill policy kept inline.

### Memory tools

- `memory_save` stores one self-contained fact per call, at most 400 characters. The secret guard runs at intake for every origin (root, keeper, compaction, worker), so a credential-shaped fact is rejected before storage: `memory_save` answers `saved: false` with `rejected: looks like a credential or secret`, and the automated origins skip the fact silently; no path throws. The same fact text and category store once. A saved fact whose tokens closely match an existing active fact is still saved; the note names the closest existing id and its Jaccard similarity without merging the two.
- `memory_search` ranks first, then applies `retrieverItemChars` (default 4,000, clamped [200, 50,000]) per fact — over-long facts carry an explicit `[truncated, expand with memory_get id=…]` marker — and `retrieverCharBudget` (default 20,000 characters, configurable under `parameters.memory`, clamped [200, 200,000]): excerpts are kept in rank order, the top-ranked hit is always included, and the render reports the omitted count so the model refines the query or expands ids with `memory_get`. `retrieverTopK` (default 20, clamped [1, 50]) caps the ranked set; `getMaxIds` (default 100, clamped [1, 500]) caps one `memory_get` batch.
- Trust follows the calling session, not the tool name. A root save lands committed with operator trust; a delegated child saves a tentative `untrusted_external` `worker:<role>` claim. `memory_confirm` and `memory_rescind` are root-only: a delegated child gets `delegated_session_denied`, and a call with no trusted session context gets `root_session_required`, both with no database write (fail closed).

### Goal tools

`create_goal` requires `objective` and optionally takes `max_goal_rounds`; `update_goal` requires `goal_id`, `revision`, and `action` (`edit`, `pause`, `resume`, `complete`, `blocked`), with `objective` and `max_goal_rounds` valid only with `edit` and `blocked_reason` only with `blocked`; `get_goal` takes no parameters. Create, edit, pause, and resume require a direct human root request; complete and blocked also accept the exact current goal round, and blocked from an automatic continuation is rejected until the configured number of goal rounds has started (`packages/goal/tool-goal/src/index.ts:196-338`).

## 11. What changed versus upstream (tool groups)

Upstream has no `enpoi-tool-groups`: a preset ships one fixed `config.plugins` list and every tool in it is advertised for the life of the session. The fork adds the catalog + filter on top:

| Concern | Upstream | Enpoi fork |
|---|---|---|
| Group catalog | none | `packages/enpoi-tool-groups/src/catalog.ts` — static and on-demand families as data |
| Visibility | the mounted composition | deny-only `tools.restrict({ deny })` per agent; static groups always presented, on-demand groups presented only while attached |
| Attach state | n/a | durable `tool-groups/change` session event + `toolGroups` projection; restored on resume |
| Meta-tool | n/a | `tool_groups` list/attach/detach (next-turn effect) |
| Seat scope | none | group `seats` + per-seat `preAttach`; the creator's authoring/automation families are invisible to other seats |
| Permissions UI | tool rows only | permission families are derived from the group catalog (`enpoi-capabilities`) |
| Scheduler tools | `standard`/`ptc`/`cordis` presets carry `@deepseek-ai/dsh-tool-schedule` (disabled in this profile) | only the creator mounts `tool-schedule`; the Web page opens a creator Session for the "create in a session" entry and recommendation tiles |
| Off switch | edit the composition | `enpoi-orchestration.toolGroups` (`enabled`, `members`, `mode`, `seats`, `preAttach`) |

Upstream facts are in `packages/bundle/web-app/presets/{standard,ptc}.patch.yml`; the fork's catalog is the source of truth for the table above. A fork/upstream sync must keep the filter fail-open, the seat restriction on the creator family, and the `automation`/`schedule_*` wiring documented in 19.

### Peer family (`peer_*` / `device_*`)

The `peer` group was split into `sessions` (chat discovery, reading, messaging, control) and `devices` (native exec/filesystem, device pairing/sharing/mode). On the orchestrator seat the whole `peer_`/`device_` family is allowed without an approval card (`SHIPPED_SEAT_TOOL_POLICY` names every member). Caller-side tools: `peer_status`, `peer_sessions`, `peer_find`, `peer_read`, `peer_peek`, `peer_create`, `peer_rename`, `peer_archive`, `peer_ask`, `peer_asks`, `peer_answer`, `peer_cancel`, `peer_dispatch`, `peer_result`, `peer_models`, `peer_switch_model`, `peer_exec`, `peer_fs_{read,write,edit,list,stat,grep}`, `peer_sysinfo`, `peer_device_info`, `peer_update`, `peer_restart`, `peer_settings_{get,set}`, `peer_providers`, `peer_debug`, `device_list`, `device_pending`, `device_approve`, `device_refuse`, `device_revoke`, `device_sharing_get`, `device_sharing_set`, `device_mode_set` (`profile/web/packages/enpoi-peer-bridge/src/index.ts`, `remote-exec-tools.ts`, `device-tools.ts`; pinned against the catalog by `tests/tool-groups.spec.ts`).

- `peer_read` returns the bounded transcript tail plus normalized status (`idle`/`running`/`waiting_for_user`/`failed`), last assistant text, and pending question; `peer_peek` asks a question ABOUT a chat via the target's `sideChat.ask` (read-only, never writes/queues/interrupts) and falls back to `peer_read` when the target has no side chat; `peer_rename` renames a chat and optionally changes its preset; `peer_archive` archives it.
- `peer_dispatch` takes `mode`: `queue` (default, adds a turn), `steer` (injects into the running step), `replace` (stops the active turn and its descendant cascade, waits bounded for it to end without dropping queued messages, then sends the task; a route change also needs true idle and is refused before cancelling when queued messages would run next; if the turn does not end in time the task is NOT sent). `peer_result` fetches a dispatch handle's recorded outcome.
- `peer_fs_edit` replaces literal text with the local `edit` semantics (unique match unless `replaceAll`), preserves mode/line endings/BOM, and is atomic (temp file + rename) when the host allows; on hosts advertising `fs.write.precondition` the host checks the expected SHA-256 after approval and immediately before the rename, and older hosts refuse Ask mode because the check cannot be made after approval (`remote-exec-tools.ts:1143-1350`).
- `peer_exec` / `peer_fs_write` / `peer_fs_edit` are the native terminal/filesystem surface (Mode A); their asks surface as the frame-wide card above when no Session is open. `peer_debug what=child childId=…` follows a descendant subagent's own stream. Connection access is governed by the pairing (`sessionAccess`: `all` / `shared` / `none`), and the debug family requires the pair's separate **Debug access** flag (default off, toggled under Connections → device → Advanced or `dsh connections debug`); control scope and transparency are independent, so a full-control pair still needs debug access before these reads are served.
- `device_*` tools manage pairing and sharing: `device_list` (paired devices + sticks), `device_pending` (join requests), `device_approve`/`device_refuse`/`device_revoke`, `device_sharing_get`/`device_sharing_set` (shared models/access), `device_mode_set` (per-device `execMode`: `allow`/`ask`/`off`). Approving/revoking a device, sharing more models, or widening access needs the user's yes first (Jarvis passes `userConfirmed: true` after asking the owner; see 21).

### Side chat (`@deepseek-ai/dsh-api-side-chat`)

A read-only side agent over one session, exposed as the Host `sideChat` Remote namespace (`ask`, `threads`, `stop`, `close`) and the Web/TUI side-chat panel. It is NOT a tool group and has no shell, writes, messaging, MCP, or approvals. Its fixed seven-tool set (`packages/api/side-chat/src/tools.ts`): `read_file`, `list_files`, `search_files` (workspace-confined, symlink-safe, sensitive-path-safe), `search_session_log`, `read_session_log`, `read_session_event`, `list_subagents`. Limits: output 16,000 chars; read 2 MiB; search file 1 MiB, 5,000 files, 20,000 entries, 64 MiB, 2 s, depth 12; list 500 entries / 5,000 examined; subagents 20. Config (`packages/api/side-chat/src/index.ts:72-83`): `maxThreadsPerSession` 8, `maxThreadsTotal` 64, `maxParallelAsks` 2, `maxTurns` 8, `maxTokens` 4096, `timeoutMs` 120000, `contextWindowTokens` 8192, `defaultRoute` `free` (volatile; the panel's model picker writes `side-chat.defaultRoute`). Standing context (session title, project briefing board, task list, last 6 owner messages, newest compaction summary, recent activity) is built in `packages/api/side-chat/src/context.ts`; see 08 §4c.
