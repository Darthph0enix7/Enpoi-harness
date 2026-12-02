# WAVE 6A — hidden models at the source, picker keys, compact side panel, quiet metadata

Branch `enpoi/6a` · worktree `wt-6a` · base `enpoi/wave5` (`69ea761d`) ·
Host source `implementation-20261129/host-tui-src` (read-only, unchanged).

## 1. `/model` listed every Kilo model — the wrong visibility source

### Root cause
Wave 5A filtered the picker from `enpoi-orchestration.uiPreferences.hiddenModels`
only. That is the **manual pin** map, not the map the Web picker uses. The Web
consumes `catalogRules.resolved`: the `enpoi-catalog-rules` engine unions the
manual hidden/shown pins with every `catalogRules.visibility.hide` predicate and
the provider-sync `gated` marker (`isFree: false` → "sign-in required") and
publishes the compact decision map on the settings artifact channel.

On the real Host the difference was extreme:
`session/modelCatalog` returned **461 Kilo routes** while
`catalogRules.resolved` carried **448 hidden decisions** (gated/paid, plus hide
rules). The TUI listed all 461 under the Kilo Gateway tab.

A second drop was in the shared channel mapper: `listModels()` rebuilt each row
from `ModelOption` and did not forward the new `hidden` flag, so even a marked
row arrived at the picker as visible.

### Fix — one source, every list
- New `src/backends/shared/modelVisibility.ts` (neutral seam) parses the
  canonical `catalogRules.resolved` map and exposes key/hidden helpers.
- `host.readCatalogVisibility()` reads the artifact with a **revision-aware**
  read (unchanged map = no payload) and falls back to the legacy document
  `enpoi-orchestration.catalogRules.resolved` on older Hosts.
- `createEnpoiSession` re-reads visibility on **every picker open** (cheap when
  the revision did not move), marks group members and catalog routes
  `hidden: true`, and leaves group heads visible.
- `dsh-adapter/channel/core/actions.ts` forwards `hidden` so the picker sees it.
- `enpoi-admin.readModelCatalog()` annotates the fleet/settings catalog with
  `hidden` + `hiddenReason` from the same artifact; Settings → Models shows
  `hidden (<reason>)`, and role/persona model cycling skips hidden routes.
- `useModelPicker` unions manual pins with the source `hidden` flags. Favorites
  still win; `Alt+H` still reveals hidden entries for the picker session.

### Real-Host verification
Host on `127.0.0.1:3192`, real keyless Kilo catalogue; hidden pins
`kilo/kilo-auto/free` + `kilo/scaledown/toolcall:free` added through
`settings/mutate`:

```
Kilo catalog 461 · hidden decisions 450 (448 gated/rules + 2 manual)
catalog annotation: kilo-auto/free { hidden: true, hiddenReason: "hidden manually" }
                    openai/gpt-6.2-sol { hidden: true, hiddenReason: "sign-in required" }
```

PTY (`captures/wave6a/real-hidden-filtered.txt` / `real-hidden-revealed.txt`):

```
search: Auto Free
↑/↓ model · Enter select · Esc cancel · alt+h show 450 hidden
(no Auto Free row)
```

after `Alt+H`:

```
alt+h hide hidden
kilo / Kilo Gateway / Auto Free (hidden)
```

## 2. `/model` keys — arrows were doing two jobs

- `←/→` now drive **reasoning effort only** (the Web effort pill). They no
  longer expand/collapse a chain head.
- `Space` toggles the focused chain group (expand/collapse); on a plain row it
  remains a space in the search query.
- `Enter` on a group header selects the group (unchanged, now unambiguous).
- Picker footer hints: `Space expand/collapse group` appears on a group head;
  the existing `←/→ adjust`, `Enter select`, `Esc cancel`, `Alt+H` hints are
  retained.

Real PTY: on the `Free` header `→` changed `Default → Minimal` while the group
stayed collapsed; `Space` then revealed all 11 members; `Enter` selected the
group and the footer showed `Free · Minimal · Orchestrator`.

## 3. Side panel visibility on Linux

- Split threshold lowered from 93 content columns to **85** (`CHAT_MIN_COLUMNS`
  56 + `PANEL_MIN_COLUMNS` 28 + divider 1), i.e. ~90 terminal columns with the
  default page margin.
- Default panel width is a **compact 36 content columns** (`DEFAULT_PANEL_COLUMNS`)
  until the user resizes; the stored `0.68` ratio is now treated as an
  unmodified sentinel, and a drag/nudge replaces it.
- Below the threshold, `Ctrl+B` opens the panel as a **right-edge drawer over
  the transcript** (`resolveSidePanelOverlay`, max 40 columns). The drawer stops
  two chrome rows above the bottom so the footer remains readable.
- The footer tab is always supplied (except minimal UI): `▸ Ctrl+B` closed,
  `◂ Ctrl+B` open. Panel commands (`/panel`, `/fleet`, `/files`, `/whiteboard`,
  `/jobs`, `/agents`, `/plugins`) and the btw panel now accept the drawer as a
  live presentation.
- `Ctrl+B` is never silently ignored: when the panel cannot render (setting
  off, editor open, non-fullscreen) the key is consumed and the reason is
  notified.

PTY matrix, real launcher at 200×50 / 160×45 / 120×40 / 100×30 split with a
compact ~36-column panel; 80×24 and 40×12 open the drawer. Every size shows the
tab (`captures/wave6a/real-<WxH>-closed.txt` and `-open.txt`).

## 4. Transcript metadata — one rule

`MessageMetadata` now renders:
- the used-model group badge **always** when the turn ran through a group
  (`Free → provider/model`);
- the wall-clock timestamp and full provenance only when `showTimestamp` is set
  — which `MemoRow` sets from `expanded` (Ctrl+O) or a per-row expansion.

A single-model ungrouped collapsed turn renders nothing. Thinking/tool bodies
already keep their own timing in the tooltip/fold chrome; Ctrl+O opens thinking
and reveals the timestamp row in the same gesture.

Mock PTY: collapsed reply had no timestamp; `Ctrl+O` added
`03:14 PM · mocksrv/mock-1`. Real PTY: collapsed thinking was
`⚓ Thinking · 3s (click/ctrl+o)` with no timestamp; `Ctrl+O` showed the
reasoning body plus `03:22 PM · kilo/nvidia/nemotron-3.5-lightning:free`
(`captures/wave6a/real-metadata-collapsed.txt` / `-expanded.txt`).

Gate: `verify:wave5a` now renders `MessageMetadata` directly and asserts the
badge stays, the timestamp hides, and Ctrl+O reveals both.

## 5. Gates (green on `wt-6a`)

`compile:src`, `tsc -p tsconfig.typecheck.json`, `verify:wave5a`,
`verify:i18n`, `verify:boundary`, `verify:enpoi-t2`, `verify:enpoi-fleet`,
`verify:agent-capabilities`, `verify:terminal-size-source`,
`verify-side-panel-geometry`, `verify-side-panel-layout`,
`verify-status-footer-narrow`, `verify-status-fields`,
`verify-model-picker-groups` (now includes the resolved-visibility parser),
`verify-model-picker-ui`, `verify-composer-draft-model-switch`.

Baseline failures (reproduced identically on `wt-w5`/`enpoi/wave5`, not caused
here):
- `verify-copy-on-select.mjs` — final Chat-Escape assertion throws
  `Cannot read properties of undefined (reading 'setAltScreenActive')`.
- `verify-side-panel-keys.tsx` and `verify-agents-side-panel.tsx` — the WAVE4S
  baseline failures already recorded in WAVE5A.
- `verify-side-panel-resize.tsx` — passes the full controller harness, then its
  real-Chat stub throws `channel.capabilities is not a function` on both
  branches.
- `verify-narrow-footer-anchor.tsx` — 20/20 identical failure on the base
  branch (its fixture no longer matches the current footer tree).

## 6. Cleanup
No Host source changes. Real and mock try-it Hosts/TUI clients were stopped;
`ss -ltn` shows no 3192/3193 listener, no `wt-6a/try-it` process remains, and
the pre-existing parallel lane's tailnet route (`:8444 → 127.0.0.1:3190`) was
restored after the try-it Host exited.
