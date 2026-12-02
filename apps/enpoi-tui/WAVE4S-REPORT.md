# WAVE 4S — nested panels, sub-agent detail data, settings parity, fixtures

Branch `enpoi/4s` · worktree `wt-4s` · base `enpoi/wave3` (`34bb6b73`, merge
`96d13152`) · Host source `implementation-20261129/host-tui-src` (unchanged).

## 1. Nested-panel focus model (root cause fixed)

The dispatcher dropped every panel handler's boolean verdict
(`usePanelInput` called `handlerRef.current(...)` without returning it), so
the host fallback always saw "not handled". In the agents detail that made
`←/→` switch panels instead of pages — the reported "inner tabs unreachable"
was real for **every** panel-scoped key.

Model now, applied uniformly to Files / Agents / Jobs / Debug / …:

| Level | Keys |
|---|---|
| Panel top level | `←`/`→` (or `[` / `]`) switch side panels |
| Inside a nested detail | `←`/`→` or `Tab` / `Shift+Tab` switch the detail's own pages; `Esc` goes up one level (detail → dashboard → chat); `[` / `]` still switch panels everywhere |
| Global | `Esc` at panel top level returns focus to chat; `Ctrl+B` unchanged |

`usePanelInput` now returns the handler's verdict, the dispatcher honours it,
and `SidePanelKeyFlags` carries `tab` for inner navigation. The agents panel
advertises `[ ] panels` while a detail owns the arrows instead of the stale
`←/→ panels` hint.

The tab strip was also the "inactive tab expands" defect: the per-tab
background `Box` shrank each label into a wrapped column on narrow side
panels. Inactive tabs are plain dim text, tabs are `flexShrink=0`, and a panel
narrower than 64 columns uses short labels (`Sum/Out/Trace/Tools`).

## 2. Real child output/tool calls in the detail

Enpoi sessions now expose `subagents.history(agentId, window)` by reading the
child's own durable journal through `session/events` with the subagent
address (`parentSessionId` = the bound session). The detail scene loads that
page for **Output**, **Tools** and **Transcript**; when the live lane has no
detail (an attach client only sees the digest), Output renders the child's
real assistant/tool rows and Tools renders the child's real tool cards.
Header/tab tool counts fall back to the journal count. Older pages page by an
exclusive seq cursor (`beforeSeq` added to the TUI host wrapper). No Host
source change was needed, so `host-tui-src.patch` is unchanged.

## 3. Settings parity

### MCP (Web parity, per server **and** per tool)

`/settings mcp` now lists each catalog server with its live status
(`online/down`, mounted, last mount error, URL), its registered tool count,
and one row per `mcp__<server>__<tool>`:

- `Enter` on a server = mount/unmount for this session; `x` = the Web
  drawer's per-server master switch (`capabilities.mcp.<server>`, confirmation
  on disable). The catalog on/off state stays visible in the row.
- `Enter` on a tool = global `capabilities.mcp.<tool>` toggle (confirmation on
  disable, revision-fenced); `x` = per-session override.
- The same rows appear under `/settings capabilities` (`Global MCP tools`) and
  in the `capabilities` side panel.

### Sub-agents, Oracle, councils (Web drawer parity)

`/settings capabilities` now appends, after the tool registry:

- **Sub-agents / roles**: every spawnable `enpoiRoles.list` role with
  global `capabilities.tools.<role>` and session override.
- **Supervision**: Oracle (`oracle_review`) and Keeper even when no stored
  flag names them.
- **Councils**: `enpoiCouncil.list` rows with seats, enabled state and
  per-council toggle/override.
  `enpoi-admin.ts` gained the `enpoiCouncil/list` read (existing owner
  Remote; no new Host route).

### Web → TUI checklist

| Web control | TUI location | Status |
|---|---|---|
| General / onboarding / theme preference | `/settings general` | present |
| Models, provider routes, credentials visibility | `/settings models` | present (read/toggle; credential wizard still Web-side) |
| Fleet seats, persona, model route, retire | `/settings fleet` | present |
| Model chains / groups editor | `/settings model-groups`, `/model` | present |
| Permissions master-detail, per-tool policy, role availability, bash patterns, grants | `/settings permissions` | present |
| Permission mode (session + default) | `/settings mode`, `Alt+O` | present |
| MCP catalog: each server + status + per-server switch | `/settings mcp` | **added server status/tools** |
| MCP per-tool enable/disable + session override | `/settings mcp`, `/settings capabilities` | **added** |
| MCP mount/unmount per session | `/settings mcp` `Enter` | present |
| Capabilities drawer: tools/skills/MCP toggles | `/settings capabilities`, `capabilities` panel | present |
| Sub-agents / roles enable-disable | `/settings capabilities` | **added** |
| Oracle / Keeper supervision flags | `/settings capabilities` | **added** |
| Councils + seats, enable-disable | `/settings capabilities` | **added read/toggle** |
| Council authoring (add/edit/delete, prompts) | — | missing (Web-only Dynamic editor) |
| Skills catalog / enable-disable | `/settings skills`, `/settings capabilities` | present (authoring Web-side) |
| Tool groups definitions + session attach | `/settings tool-groups` | present |
| Plugins / bundles enable-disable | `/settings plugins` | present (full manager Web-side) |
| Theme / skins | `/settings theme`, `/theme` | partial (Host preference + local palette; CSS skins Web-side) |
| Presets | `/settings presets` | present |
| Orchestration parameters | `/settings orchestration` | present |
| Update | `/settings update` | read-only (fork disables self-update) |
| Sidebar-patch side-card prefs | — | unavailable (private `/sidebar/api` route) |

## 4. Fixtures and launchers

- `try-it/demo-workspace/` — small real project (README, package.json,
  `src/greeting.mjs`, `src/summary.ts`, tests, data) copied into the runtime
  workspace so Files has content.
- `try-it/mock-llm.mjs` — scripted Messages server: prompt
  `spawn a subagent and report` → parent calls `subagent` → child really calls
  `read` → final text. It also keeps the background-job demo and a generic
  reply.
- `try-it/mock-mcp-servers.mjs` — two loopback Streamable-HTTP MCP servers
  (`demo-alpha`: echo/ping/sum; `demo-beta`: upper/reverse). The Host mounts
  MCP by URL, so these are HTTP rather than stdio; same JSON-RPC surface.
- `merged-up.sh` / `real-up.sh` now target `wt-4s` (override
  `ENPOI_TUI_WT`), copy the demo workspace, start the MCP fixtures, and add
  them to `enpoi-orchestration.mcpServers` + `capabilities.mcp`.
- Both launchers print `Web UI: http://127.0.0.1:PORT/?token=…` and write the
  same URL to `~/tui-spike-home*/WEB-URL.txt` with mode `0600`.

## 5. Verification

Live PTY in tmux, mock launcher, isolated `HOME=/tmp/wt4s-home`:

| Check | Evidence |
|---|---|
| 120×40 | parent delegates; child journal has `read` + final text; Detail Output/Tools/Transcript show it; header `1 tools` |
| `←/→` inside detail | switches Summary→Output→Transcript/Tools; no panel switch; `[`/`]` still cycles panels |
| `Tab` inside detail | cycles pages; footer shows `←/→ page · Tab page` |
| 80×24 | tab strip one line, Output data visible |
| 40×12 | short labels `Sum/Out/Trace/Tools`, no crash, page readable |
| `/settings mcp` | 2 servers, statuses `online · mounted`, 3+2 tools, per-tool rows |
| per-tool toggle | `ping` → `global off` in TUI; `enpoiCapabilities/capabilityToggles` returns `mcp__demo-alpha__ping=false` |
| `/settings capabilities` | Oracle, Keeper, 4 roles, 2 councils with seats, skills, MCP tools |
| Host API probe | `mcpTools` = 5 names; `mcpMounts` = both servers (3/2 tools) |
| Web | same Host/settings. No headless Chromium binary is installed in this environment, so Web rendering was verified through the same Host Remotes the Web uses, not screenshots. |

Gates: `npm run compile:src` 0, `tsc -p tsconfig.typecheck.json` 0,
`verify:boundary`, `verify:enpoi-t2`, `verify:enpoi-fleet`, `verify:settings`,
`verify:terminal-size-source`, `verify:channel-ui`, `verify:agent-capabilities`
all green. `verify-side-panel-keys` and `verify-agents-side-panel` already fail
on the base worktree; on `wt-4s` the latter improves from 18 failures to 1
(remaining: a headless click/SGR geometry check), and the former still has the
pre-existing "left wraps to the last registered panel (`debug`), test expects
`plugins`" assertion.

No processes are left after `/quit`; the launcher's `setsid` cleanup kills the
Host/mock group.
