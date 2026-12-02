# T2-REPORT — Enpoi Host side panels & settings screens

Date: 2026-11-30 · Lane: **T2** · Branch: `enpoi/t2` · Worktree:
`/data/enpoi-merge-20261127/work/tui-fork-spike/wt-t2`
Base: `enpoi/main` @ `4030b4a1` (no T1/Host-lane files touched)

## Result

T2 adds the Web-side control surfaces the fork was missing, using the TUI's
existing side-panel/overlay system and the Host's existing owner Remote APIs.
Nothing was re-implemented as a local store: every mutation is the same
`settings/*`, `enpoiCapabilities/*`, `enpoiRoles/*`, `skills/list`,
`workspaceFiles/*`, `pluginManager/*` or `updateCheck/*` call the Web makes,
and every settings write is revision-fenced with `expectedRevision` + conflict
retry.

Two deliberate boundaries:

- **Fail closed.** A missing endpoint renders
  `not available from this Host: <reason>`; no synthetic prompt is sent and no
  local value is invented. Per-session tool-group attach/detach is the live
  example: the Host in this run has no `session/setToolGroups`, so the panel
  refuses and says so.
- **No API-shape guessing.** Admin calls live in
  `src/adapter/enpoi-admin.ts`; the attach/RPC carrier moved to
  `src/agent/enpoi-client.ts` (re-exported by
  `src/backends/enpoi/client.ts`) so the UI can share the exact same transport
  without importing a backend directory (the adapter-boundary gate forbids
  `src/{screens,components}/** → src/backends/**`).

## Delivered

### Side panels (existing PanelStore, narrow terminals collapse via the 93-column split gate)

| Panel | Data / mutations |
|---|---|
| `capabilities` | `enpoiCapabilities.registeredTools/mcpTools/capabilityOverrides/mcpMounts`; `space` writes a session override via `setCapabilityOverride`, `s` resets it; global tools/skills included. |
| `fleet` | `session/modelCatalog` providers/models, `modelChains.resolved` groups, `enpoi-orchestration.uiPreferences.favorites/hiddenModels`; `f` favorite, `h` hide, `d` disable a chain. Dynamic **Free** group is the artifact's own group. |
| `toolgroups` | `toolGroups` session projection + `enpoi-orchestration.toolGroups.groups`; `space` calls the first-class `session/setToolGroups` **only when the Host has it** and fails closed otherwise; `e` toggles the group definition. |
| `files` | `workspaceFiles/list` and `workspaceFiles/read`, tree navigation + read-only preview. Root uses the Host's `.` workspace path (an empty path is rejected by the Host). |
| existing `agents`, `todo`, `jobs` | Already cover agent/sub-agent tree + status/interrupt, todos, and background jobs with output; T2 leaves them unchanged. |
| existing `/tokens`, `/cost`, `/context` | Token/context parity; currency cost is still absent from the Host, as `HOST-API-GAPS.md` records. |

### Settings screen (`/settings <section>`, full-screen, 10 tabs)

`src/screens/HostSettings.tsx` + `src/adapter/enpoi-admin-pages.ts`.

| Page | What is editable |
|---|---|
| Permissions | Global + per-role subject rail; tool policy cycles `allow → ask → deny → inherit`; per-role tool **availability** (`x`); bash pattern add (`n`), policy cycle, remove (`x`); standing grant revoke (`x`); `permissions.defaults.unknownTools` cycle. Writes are leaf `settings/mutate` ops under `enpoi-orchestration.permissions`, re-read per attempt. |
| Roles | Effective roster from `enpoiRoles/list`; fleet-seat toggle, retire toggle, persona edit (`e`), persona/model route cycle (`m` → `personas.<id>`, or unset to inherit). |
| Models | Providers/models from `session/modelCatalog`; favorite (`Enter`) and hidden (`x`) through `uiPreferences.favorites/hiddenModels`; chain disable through `chains.<id>.disabled`. |
| Capabilities | Global tool/skill enable flags under `enpoi-orchestration.capabilities` plus per-session overrides through `enpoiCapabilities.setCapabilityOverride`. |
| Tool groups | Definition enable toggle under `toolGroups.groups.<id>` (session attach/detach remains the side panel's fail-closed action). |
| Skills | `skills/list` catalog (read-only; the Web's skill CRUD is a private `/sidebar/fsops` route and is correctly not exposed to attach). |
| MCP | `enpoi-orchestration.mcpServers` catalog; `space` mounts/unmounts the current session via `enpoiCapabilities.mcpMount/mcpUnmount`; `x` toggles the catalog entry. |
| Plugins | Running Host bundles from `pluginManager/listBundles`; `space` enables/disables with `pluginManager/setBundleEnabled`. This is the Host's plugin manager, not the TUI's own plugin surface. |
| Theme | Shared `ui-theme.preference` (`light/dark/system`) with the TUI mapping shown (`light→light`, `dark→dark`, `system→auto`). Skin CSS/assets stay web-side; `/theme` still switches the terminal palette locally. |
| Update | Fork-local read-only info: Host `updateCheck/status` when mounted, plus the fork's explicit `TUI update disabled`/no-registry note. It never starts/applies an update. |

Commands added: `/capabilities`, `/fleet`, `/toolgroups`, `/files`;
`/settings` now routes its first argument to a Host page while bare
`/settings` still opens the TUI settings screen.

## PTY evidence (tmux)

All under `t2-evidence/` (text pane captures):

- `120x40-capabilities.txt` — live tool registry (29 tools) + skills, `space`
  wrote `chorus → override off`.
- `120x40-fleet.txt` — real Kilo provider, 459 models, Free/auto rows; `f`
  wrote `uiPreferences.favorites` for
  `kilo/baidu/ernie-5.5-flash-preview:free`.
- `120x40-toolgroups.txt` — a test group appears; `space` reports
  `per-session tool groups are not av…` (fail-closed, no synthetic prompt).
- `120x40-files.txt` — workspace tree + read-only preview of `.env.example`.
- `120x40-settings-permissions.txt`, `-roles.txt`, `-models.txt`, `-skills.txt`,
  `-mcp.txt`, `-plugins.txt`, `-update.txt` — all ten settings pages.
- `80x24-*` — side panel collapses to full-width chat and `/capabilities`
  reports the width requirement; `/settings permissions` keeps a compact
  `page 1/10 · Tab next` tab strip.
- `host-settings-verification.txt` — an **independent Web-transport client**
  (curl with the Host cookie, `settings/describeNamespace` /
  `enpoiCapabilities/capabilityOverrides`) sees the TUI writes:
  - `permissions.defaults.unknownTools = "deny"` (settings UI cycle),
  - `uiPreferences.favorites = [{kilo, baidu/ernie-5.5-flash-preview:free}]`
    (fleet panel),
  - `roles.designer.seat = false` (roles page),
  - `toolGroups.groups.t2probe` (tool-group settings test row),
  - `ui-theme.preference = "system"` after the theme page cycled
    `dark → system`,
  - `capabilityOverrides.tools.chorus = false` on the session that ran the
    capabilities panel.

Host: private, thrown-away `HOME=/tmp/t2home`, the shipped full Enpoi profile
copied read-only from `implementation-20261129/integrated-src/profile/web`,
`real-up.sh` patch (`enpoi-real.patch.yml`), Host on loopback port 45427.
Workspace fixture: `.env.example` and `src/t2-fixture.txt`.

## Gates

`t2-evidence/gates.txt` records each run:

- `tsc -p tsconfig.typecheck.json` → 0
- `npm run compile:src` → 0
- `verify:enpoi-t2` (new: pages, attach resolution, admin helpers, command
  routing) → OK
- `verify:i18n`, `verify:boundary`, `verify:settings`,
  `verify:source-hygiene`, `verify:pointer-events`,
  `verify:terminal-size-source`, `verify:manifest-deps`,
  `verify:agent-capabilities`, `verify:permission-roster` → all 0

## Host API gaps observed (not worked around)

1. **`session/setToolGroups`** — still absent in the Host used for this run
   (`HOST-API-ADDITIONS.md` was not present in `tui-fork-spike/`). The panel
   probes it per attach and fails closed. When the Host lane lands the
   endpoint with the documented `{ request: { sessionId, attach, detach } }`
   shape, the panel starts attaching/detaching with no TUI change.
2. **Skill CRUD** — Web-only `/sidebar/fsops/skills.*`; T2 shows the Remote
   `skills/list` catalog and says the editor is not available.
3. **Provider add/edit + credentials** — the settings page exposes the
   provider/model fleet, favorites, hidden models and chains (all settings
   Remote), but not the Web's `credentials/*` + `llm-*` add-provider wizard;
   that surface was outside the bounded T2 panel work.
4. **Currency cost** — no Host cost field; `/cost` remains token-estimate only,
   as recorded in `HOST-API-GAPS.md`.
5. **Update apply** — intentionally not exposed by the fork; the page is
   informational, and the Host's `updateCheck` plugin is disabled in the
   offline/real-enpoi profile, so the status honestly reads `unknown`.

## Cleanup

The private Host (pid 4086005), mock-free launcher, and tmux server
`-L t2test` were stopped; `/tmp/t2home` is throw-away state. No live `~/.dsh`,
no `integrated-src` writes, and no `/data` writes outside this worktree.

## Files

- `src/adapter/enpoi-admin.ts` (new) — owner Remote wrappers, fenced mutate.
- `src/adapter/enpoi-admin-pages.ts` (new) — page vocabulary.
- `src/agent/enpoi-client.ts` (moved) + `src/backends/enpoi/client.ts` shim —
  shared attach/RPC carrier.
- `src/components/sidePanel/enpoiHostPanels.tsx` (new) — four panels.
- `src/screens/HostSettings.tsx` (new) — ten-page settings screen.
- `src/components/sidePanel/builtinPanels.tsx` — panel registration.
- `src/commands.ts` — commands + `any` requirements.
- `src/screens/Chat.tsx` — command routing and `/settings <section>`.
- `scripts/verify-enpoi-t2.ts`, `package.json` — T2 gate.
