# WAVE 4P — model picker, groups, fleet, providers, theming, save dialog

Branch `enpoi/4p` · worktree `wt-4p` · base `enpoi/wave3` (`34bb6b73`, the
merge tip; the brief's `96d13152` is its parent). Host source:
`implementation-20261129/host-tui-src` (no Host change; no patch regeneration
was needed). Parallel lanes 4R/4S were not touched.

Scope owned here: model picker, model groups, fleet surface, providers page,
save dialog, theming/contrast.

## Defects and fixes

### 1. Model-picker search did nothing
Root cause: `useModelPicker.modelsFor()` returned the whole catalog for a
flat/backend-owned catalog **before** it looked at the query. The Enpoi
backend is exactly that shape (`modelRoutes: 'backend'`), so typing on the
real Host (and the Mac test) never filtered.

Fix:
- Query handling now runs first for every catalog shape and searches
  provider/id/name/group label/description.
- `modelGroups.fuzzyMatch()` prefers a contiguous hit (with a word-boundary
  bonus), then an ordered subsequence; `filterModelCatalog()` ANDs whitespace
  terms and preserves catalog order (no reshuffle under the fingers).
- `matchRanges()` feeds the renderer; matched characters are bold +
  underlined on both focused and idle rows.
- Verified against the real Kilo catalogue: 462 models; `nemotron` filters to
  the Nemotron family; `free` matches the Free group plus its members.

### 2. Model groups were flattened, not collapsed/selectable
- The Enpoi backend now emits one **group head** (`provider: chain:<id>`,
  first member as the route payload, `chainHead: true`) plus member rows.
  `resolveRef()` treats only `chain:<id>` as a chain selection; a concrete
  provider/model member is a bare route (matching the Web's group head vs
  member distinction).
- `collapseModelRows()` hides members until their group is expanded.
  `→`/`Space` expands a closed group (`←` closes it); `Enter` on the head
  selects the chain itself, exactly like the Web one-button picker.
- Current-row highlight follows `chain:<id>/<first member>` after a switch
  (`currentRef()` reports the synthetic chain provider), so reopening the
  picker keeps the group row selected. The core switch now syncs
  `state.provider/model` from the backend's `models.current()`; the previous
  stale backend label (`enpoi`) made the picker compare against a route no
  row owned. Reopening on a bare group member also opens that member's group
  so the live route is visible (and ticked) instead of parking focus on the
  head as if the chain were selected.
- Verified against Host journals: group pick writes
  `{"provider":"kilo","model":"particle-ai/particle-1:free","chain":"free"}`;
  a member pick writes `{"provider":"kilo","model":"reflection/beam-free"}`
  with no `chain` field.
- Fixed a group-cache bug found while testing: `settings/describeArtifact`
  answers `changed:false` with no `value` after the revision is known;
  parsing that undefined payload wiped the chain list on the first 30 s TTL
  expiry. `ensureGroups()` now keeps the cached groups when `changed:false`.

### 3. Side-panel "Model fleet" listed providers
**Decision: replace, not remove.** The panel is now **Fleet roles**: one
compact row per role/seat showing its effective assignment (`inherit`,
`group <label> · provider/model`, or a bare route), grouped like the Web
fleet. `Enter`/`o` opens the full-screen `/settings fleet` page; `r` reloads.
The old provider/model browser was duplicate surface area and is gone.

### 4. Adding a provider was not really possible
The sequential editor now mirrors the Web custom-provider card:
- route id (validated) → display name → base URL (http/https validated) →
  **wire-protocol preset picker** (`openai-completions`, `openai-responses`,
  `anthropic-messages`, `google-generative-ai`) → masked API key →
  `llm/discoverModels` test with the one-shot key → choose a discovered model
  (or enter one manually) → save.
- `a` is reachable on an empty provider list.
- Edit: `n` display name, `p` protocol (same preset picker), `b` base URL,
  `m` add model, `k` key, `u` unset key. `d` removes the profile and its
  stored key. `t` probes an existing provider.
- The provider detail line now shows protocol + base URL.
- Verified on the mock Host with a local `/v1/models` server: test listed
  `Alpha One`/`Beta Two`, saving created the route; name/protocol edits and
  removal committed; `llm/listConfigurableProviders` exposes the new route to
  the same Host the Web reads.
- Also guarded host-settings page shortcuts from Ctrl/Meta chords (Ctrl+B was
  opening the base-URL editor instead of the side panel).

### 5. Cyan overlay background / unreadable menus
Root cause: `Theme.background` is a **badge fill** (cyan), but the save dialog
painted a full-screen backdrop with it. Added a real `Theme.surface` token
(opaque overlay/menu surface) and used it for the save dialog backdrop and
card; paths/values now use `text`, labels/hints `inactive`.

The palette was audited, not patched per component:
- `surface` added to all 10 built-in palettes (dark near-black, light white,
  brand pairs matched to their own panel families, ANSI black).
- Badge fill retuned so `inverseText` stays readable: dark `#45C2CF`, light
  `#1B6570`, pink-day `#B23A63`, claude-paper `#A84E30`, codex-paper `#5F53B8`.
- Light `warning` deepened to `#9A6A12` for white surfaces.
- New gate `scripts/verify-theme-contrast.ts`
  (`npm run verify:theme-contrast`) checks text/secondary/status/badge pairs
  on `surface`, tool cards, action rows, hover/selection rows for every
  built-in palette. All pairs pass.

### 6. Save-location suggestions unusable
The dialog now distinguishes **field focus** from **suggestion highlight**:
- `↑/↓` move only the highlight (wrapping); the folder field is untouched.
- `Tab`/`→` accept the highlighted suggestion into Folder (trailing separator,
  so deeper completions keep working).
- `Enter` on a highlighted suggestion accepts it into the field and does
  **not** save; `Enter` with nothing highlighted (or on the explicit Save
  button) saves. `Tab` cycles Folder → File → Save; switching fields clears
  the highlight, so an intentional `Tab`+`Enter` commits.
- `Esc` dismisses the suggestion list first; a second `Esc` cancels.
- Actionable hints were rewritten in both languages, and the compact layout
  reserves a row for Save (a 40×12 squeeze previously collapsed it to zero
  height).

## Verification

### Gates (final build `compile:src`)
Green: `typecheck` (tsc 0), `verify:model-picker-groups`,
`verify:model-picker-ui`, `verify:theme-contrast`, `verify-themes`,
`verify-save-location`, `verify-enpoi-fleet`, `verify-i18n` (2295 entries),
`verify-adapter-boundary`, `verify-patch-surface`, `verify-enpoi-t2`,
`verify-agent-capabilities`, `verify-provider-wizard`.

Baseline: the known Wave-3 unrelated `run-verify-build` failures and
`permission-modes` baseline were not re-run; no touched gate failed.

### PTY (tmux, mock + real launchers)
Artifacts in `captures/4p/`.

| Evidence | Result |
|---|---|
| `120x40-model-groups-collapsed.txt` | one `▸ Free` head, members hidden |
| `120x40-model-search.txt` | query `mock` filters head + member + provider |
| `120x40-model-groups-expanded.txt` | `→` reveals the member |
| `120x40-save-dialog.txt` / `.colors.txt` | new dialog; bg 17 (surface), text 231/153/146, no cyan backdrop |
| `120x40-save-highlight.txt` | `↓↓` moves highlight to Documents without editing Folder |
| `40x12-save-dialog.txt` / `.colors.txt` | Folder/File/Save/Target/hint all visible; Save row no longer squeezed |
| `40x12-model-picker.txt`, `80x24-model-picker.txt` | compact/medium pickers render the collapsed group and hints |
| `80x24-providers.txt` / `.colors.txt` | provider page at 80×24, readable selection |

Mock run: search, group select (`chain:free` journal), member select (bare
route), provider add via protocol picker + discovery + manual fallback,
name/protocol edit, remove, side-panel Fleet roles, `o` → full-screen fleet,
fleet group assignment (`chain:free` persona), save-dialog arrow/Tab/Enter/Esc
flows, create-folder/overwrite confirms, cancel wrote nothing.

Real free route: Kilo catalogue 462 models; search/filter, collapsed Free
group, group select writes `chain:free`, member select writes a bare route.
Light theme save dialog captured (white surface, dark text) and the contrast
pair gate covers both light and dark.

### Boundaries
No live `~/.dsh` or system state was written; all runs used
`~/tui-spike-home-4p` / `~/tui-spike-home-real-4p`. No `integrated-src` write.
All test Hosts/TUI sessions were stopped; no test processes or tmux sessions
remain.

## Observations / follow-ups
- The real free group is selector-driven; on a cold Host boot it can be empty
  for a few seconds while the Kilo catalogue lands. The picker refreshes on
  the next open; the seeded route stays selectable meanwhile.
- Chain selection on a resumed session relies on the Host's model-selection
  projection; the picker's current-row highlight uses the synthetic
  `chain:<id>` provider in the live channel state. If a future Host version
  stops echoing the chain in `model.changed`, the display would fall back to
  a bare member row even though requests still route through the chain.
- Group selections record the synthetic `chain:<id>` provider in the recents
  store, which `recentCatalogModels()` then drops because no catalog row owns
  that provider. The group pick still works; it simply does not appear under
  Recents. Recording the first member instead would need the backend to expose
  the resolved route to the picker callback.
- `Theme.surface` is a required palette key; user theme files inherit it from
  their base palette, so no custom-theme migration is needed.
