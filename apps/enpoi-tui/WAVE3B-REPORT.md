# WAVE3B-REPORT — TUI wave 3, lane B

Date: 2026-11-30 · Branch `enpoi/3b` · Worktree `/data/enpoi-merge-20261127/work/tui-fork-spike/wt-3b`
Base: `enpoi/integrated` @ `12715e1d` · Host under test:
`/data/enpoi-merge-20261127/work/implementation-20261129/host-tui-src` (unchanged)

## 1. Scope delivered

### Model fleet (per-role routing)
- New Host-backed fleet snapshot: `src/adapter/enpoi-fleet.ts`.
  It reads the same documents the Web Agent Models tab reads:
  `enpoi-orchestration.roles` + `enpoiRoles/list` for the effective roles,
  `enpoiCouncil/list` for council seats/arbiters, `enpoi-orchestration.personas`
  for routes, `enpoi-orchestration.chains` + `modelChains.resolved` for model
  groups, and `uiPreferences.favorites` / `hiddenModels` for picker preferences.
- `buildFleetCategories` mirrors the Web grouping: supervision, specialists,
  one group per live council, the shared arbiter group, custom roles, ungrouped
  persona-only seats, and the always-present compaction seat.
- Each row shows the explicit `provider/model` (and effort) or the seat's
  inherit/built-in default. Enter opens the route picker; `x` clears the
  assignment; `s` shows/hides the registry seat; `e` edits persona prose;
  `R` retires/restores the role; `p` favorites and `h` hides the assigned route.
- Role writes preserve the effective label/group/persona instead of creating a
  bare settings entry, so toggling a built-in seat no longer moves Oracle into
  "custom".

### Model picker / groups
- `src/config` additions: `LlmModelInfo.group/groupLabel`; the Enpoi model list
  now marks chain rows, so the picker gets a **Model groups** tab before the
  provider tabs (`src/modelGroups.ts`, `src/screens/chat/useModelPicker.ts`).
- Providers remain collapsed-by-default provider tabs (Kilo's large catalogue
  is never expanded at once).
- Type-to-filter searches every provider and group; backspace edits the query,
  Esc clears it first and cancels on the second press.
- Favorites are loaded from `enpoi-orchestration.uiPreferences.favorites` on
  each open and marked `★`; hidden models are removed unless favorited.
  `Ctrl+F` restricts to favorites.
- `src/components/ModelPicker.tsx` shows the query, provider-qualified search
  hits, the model-group tab label, and an empty-search message.

### Model groups editing
- New **Model groups** Host page lists saved and built-in groups, their explicit
  members, and selector-resolved members (read-only).
- `a` creates a group (id → pick the first member), `l` appends an explicit
  member, `e` edits the label, `d` disables, `x` deletes a group or explicit
  member. Adding the first member to a built-in starts from the built-in's
  resolved declaration, so the Free group's selector survives the first edit.
- All writes go through `settings/mutate` with the revision fence.

### Providers and credentials
- New `src/adapter/enpoi-providers.ts` joins the Web Models owner:
  `llm/listProviders`, `llm/listConfigurableProviders`, `settings/describe`,
  and one bounded `credentials/describe` batch.
- **Providers** Host page: configured/active state, model count, key state,
  endpoint, and diagnostics. Keys are entered through a masked editor and
  written only with `credentials/set`; the typed value is never rendered,
  logged, or put on argv. `u` removes a stored reference.
- `a` adds a custom `llm-pi-ai` route (id, display name, base URL, protocol,
  first model, optional key); `b` edits base URL; `m` adds a model id;
  `d` removes a route and its page-owned key.
- `t` probes the route with `llm/discoverModels` (the Web "fetch available
  models" path). Base URL/protocol are sent for hand-declared routes, so a
  custom route reaches its endpoint instead of failing on the installed
  catalogue lookup.

### Permission mode
- `src/adapter/enpoi-permission.ts` uses the exact Web pair:
  `permissionPresets/catalog` + the Session `permissions` projection for the
  current mode, `permissionPresets/set` for **this Session**, and
  `permission.defaultPreset` in the `permission` settings namespace for **new
  Sessions**.
- **Permission mode** Host page separates the two scopes explicitly:
  "This session" and "Default for new sessions · the current session is
  unchanged". Full access and Auto review keep a risk confirmation.
- Composer: an `Alt+O` shortcut (rebindable via Settings → Shortcuts) opens the
  page; the status-line mode chip shows the live Host mode and opens the same
  page. The chip is polled from the Session projection every 2.5 s, so a Web
  change appears without restarting the TUI.
- `/permission` on Enpoi now opens the Host page (bare) or switches the live
  Session with the typed preset (`/permission read-only`), and `/permission
  status` reports the current Host mode.

### Settings parity
- New `src/screens/HostAdvanced.tsx` with tabs: General, Fleet, Providers,
  Model groups, Presets, Orchestration, Permission mode.
- **General**: current Session mode, default mode, Host theme preference,
  explicit Skin Center note (Web skins/wallpapers are browser assets; the TUI
  maps the Host preference to `/theme`), fleet/provider/group shortcuts, and a
  scope line.
- **Presets**: the Web authoring roster (built-in/user, persona size, current);
  Enter selects for this Session; `a` clones a built-in into a user preset;
  `e` edits name/description/persona suffix of a user preset; `d` deletes a
  user preset; `x` reads the declared composition. This is the Web's own
  authoring writer (`/sidebar/presets/*` trusted loopback route), not a second
  implementation.
- **Orchestration**: all Web parameter groups (council, keeper, compaction,
  memory, oracle) with the same defaults/ranges and a per-group reset. Numeric
  edits open an empty draft so typing does not append to the current value.
- **Plugins / Permissions / capabilities / tool groups / skills / MCP / theme /
  update** remain in `HostSettings` and are reachable with `/settings <page>`;
  disabling a Host plugin bundle still asks for confirmation.
- Existing page tabs in `HostSettings` are unchanged; advanced pages are a
  separate screen, so lane 3A/3C work in the old settings surface is untouched.

## 2. Scope semantics (defaults vs session)

| Setting | Scope | Where shown |
|---|---|---|
| Fleet persona routes, model groups, favorites/hidden | global (all Sessions, existing and new) | General scope line, Fleet/Model groups pages |
| Provider profiles and API keys | global Host configuration | Providers page |
| Permission mode | **this Session only** via `permissionPresets/set` | Permission mode page, composer chip, `/permission <preset>` |
| Default permission mode | **new Sessions only** via `permission.defaultPreset` | Permission mode page + General, labelled "the current session is unchanged" |
| Capability toggles | global toggles vs per-Session overrides | existing Permissions/Capabilities pages |
| Theme | Host `ui-theme.preference`; TUI palette remains local | General/Theme pages |
| Agent preset selection | this Session (`agentPresets/select`); Host refuses a started/locked Session | Presets page |

The TUI never presents a global write as a Session write. The two permission
rows are deliberately separate, and the default row says the current Session is
not rewritten.

## 3. Live sync

- The advanced Host screen re-reads its backend data every 5 s without a
  loading frame, so an external Web/operator settings edit converges while the
  screen is open (fleet, groups, orchestration, preset roster, permission
  defaults).
- The composer permission chip polls the Session projection every 2.5 s.
- The model picker reloads favorites/hidden and the model catalogue on each
  open.
- Proven by evidence `live-fleet-after.txt` (external `personas.designer` write
  appeared in the open Fleet page) and `live-mode-after.txt` (external
  `permission.defaultPreset = read-only` appeared in the open Permission mode
  page).

## 4. Evidence

All under `/data/enpoi-merge-20261127/work/tui-fork-spike/lane-b/evidence/`.
TUI text is a plain `tmux capture-pane` at 120×40; Web is headless Chromium
(`chrome-headless-shell`, CDP probe at `lane-b/scripts/webprobe.mjs`) against
the same Host and a private lane home. The live `~/.dsh` was never read.

| Check | Evidence |
|---|---|
| Fleet page: grouped roles, council seats, current Oracle route | `tui-fleet.txt`, `tui-fleet-picker.txt` |
| Fleet route picker: model groups first, providers collapsed, Free member | `tui-fleet-picker.txt` |
| Model groups: built-in Free + selector member read-only | `tui-model-groups.txt` |
| Providers list, masked key, endpoint, configured/active | `tui-providers.txt`; Web `web-models.txt` shows TUI-added `lane-test` |
| Permission mode: this Session vs new-Session default | `tui-mode.txt`, `tui-mode-switched.txt` |
| General scope/theme/Skin Center note | `tui-general.txt`; Web `web-general.txt` shows the same Host default |
| Orchestration groups | `tui-orchestration.txt`; Web `web-orchestration.txt` |
| Authoring roster + TUI-created user preset | `tui-presets-authoring.txt`, `tui-presets-created.txt`; Web `web-presets.txt` shows `lane-preset` |
| Web sections reproduced | `web-general.png`, `web-models.png`, `web-presets.png`, `web-orchestration.png`, `web-permissions.png`, `web-dynamic.png`, `web-skins.png` (plus `.txt`) |
| External write → open TUI | `live-fleet-before/after.txt`, `live-mode-before/after.txt` |
| Provider key write-only | Host API `credentials/describe` returned only `masked: "••••"`; the value is absent from `host-*.log` |
| Provider probe reaches endpoint | `llm/discoverModels` returned `could not reach http://127.0.0.1:41883/v1/models` (protocol/base URL sent), not a catalogue-lookup refusal |
| Web default permission | Web General text: `Read Only`; TUI mode text: `Default for new sessions (Read Only)` |

The Web Agent Models **visual** panel could not be opened in the headless
session because the new lane home had no visible Workspace/session yet (the Web
rail reported "No sessions yet"); the same fleet document was verified through
the Host API and the TUI fleet page. The Web Settings sections (General, Models,
Agent presets, Orchestration, Permissions, Dynamic, Skin Center) did render and
are captured.

## 5. Gates

Run in `wt-3b` with staged Node 22 / pnpm state:

| Gate | Result |
|---|---|
| `tsc -p tsconfig.typecheck.json` | 0 |
| `npm run compile:src` | 0 |
| `npm run verify:enpoi-fleet` (new) | pass |
| `verify:enpoi-t2` | pass |
| `verify:agent-capabilities` | pass (67 checks) |
| `verify:settings-definitions` | pass (60 definitions, settings.json 86) |
| `verify:adapter-boundary` | pass |
| `verify:adapter-channel` | pass |
| `verify:i18n` | pass (2260 entries) |
| `verify:source-hygiene` | pass |
| `verify:manifest-deps` | pass |
| `verify:permission-roster` | pass |
| `verify:permission-prefs` | pass |
| `verify:model-picker-ui` | pass |
| `verify:model-picker-groups` | pass |
| `verify:permission-modes` | **22 failures, identical on the untouched `wt-int` baseline** — pre-existing, not introduced by this lane |

No integrated-src writes, no live service/system changes, no live credentials,
no processes left. `host-tui-src` was not modified; no Host API additions were
needed for this lane because the owner Remotes already existed.

## 6. Known gaps / observations

1. **Preset authoring is the Web's private route**, not a Typert Remote.
   `/sidebar/presets/*` is trusted-loopback fenced and owner-authenticated, and
   the TUI calls it with its owner cookie. It works, but it is not part of the
   generic attach contract; a future Host addition should promote
   list/get/create/update/delete to a Typert namespace if outside clients must
   be first-class.
2. **Model-group selector editing** is not exposed. The TUI can add/remove
   explicit members, disable/delete groups and preserve selectors when a
   built-in is customized, but it does not edit selector predicates; those stay
   a settings/Web edit.
3. **Hidden-model management** in the picker is intentionally Web-like: hidden
   models are removed from `/model`, and `h` toggles the currently assigned
   route from Fleet. There is no dedicated hidden-model list page.
4. **Skin assets** stay Web-side by design. The TUI maps the Host
   `ui-theme.preference` (light/dark/system) to its local palette; it does not
   render CSS wallpapers.
5. **Agent Models visual panel** in the headless Web needs a visible
   Workspace/session; the lane home was fresh, so that one screenshot was not
   produced (see evidence note). The document-level proof is present.
6. `verify:permission-modes` is red on the baseline worktree too; do not treat
   it as a 3B regression without fixing the shared DSH permission test fixture.
7. The status-line chip uses the existing `backendMode` slot for Enpoi; on DSH
   the native mode readout is unchanged.
