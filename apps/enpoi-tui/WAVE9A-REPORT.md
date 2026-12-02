# WAVE 9A — Launchpad default model, Host settings entry point, side-panel defaults, universal key hints, polish

Date: 2026-12-01
Fork: `/data/enpoi-merge-20261127/work/tui-fork-spike`
Worktree: `wt-9a` · branch `enpoi/9a` · base `enpoi/wave7` @ `443e0223`
Host source (read-only authority): `implementation-20261129/host-tui-src`
Runtime (verification only):
`ENPOI_TUI_WT=<wt-9a> ENPOI_TRYIT_RT=$HOME/tui-9a-rt ENPOI_TRYIT_PORT=3196 ENPOI_TRYIT_HTTPS_PORT=8448 bash wt-w7/try-it/real-up.sh`
(the wt-w7 launcher was used unmodified; the runtime directory was removed and no process remains.)

Parallel lane 9B owns the Host (`host-tui-src`) skills/tools only; this lane touched the TUI worktree only.

## 1. Launchpad model chip / `/model` before any session

**Root cause.** The launchpad chip is `channel.modelDisplay ?? channel.model`. With the Enpoi backend the real session is adopted asynchronously (`deferBackendOpen`), and the initial `modelSelection` projection / catalog can name the concrete seat member (`baidu/ernie-5.5-flash-preview:free`) while the Host default names its group (`chain: free`). `ensureCatalog()` only assigned `currentModel` when it was `undefined`, so a concrete member read first (blank/resumed session) never picked up the group. The picker’s group artifact (`modelChains.resolved`) can also lag that first paint, leaving `/model` without the Free row.

**Fix (`src/backends/enpoi/session.ts`).**
- `withDefaultChain()` adopts the Host default’s `chain` when a selection names exactly the default provider+model but has no chain (blank/resumed-session path).
- `ensureCatalog()` merges that chain when the catalog arrives after the projection.
- `applyProjection('modelSelection')` uses the same merge before emitting `model.changed`, so the footer/launchpad chip repaints as the group label.
- `catalogOptions()` synthesizes the default group’s head row when `modelChains.resolved` has not resolved yet (label humanized → “Free”), and `resolveRef('chain:<id>')` falls back to the Host default for that group, so selecting it still re-binds the chain (the Host resolves the member).
- Restart with a remembered selection: a persisted concrete member that differs from the default keeps its concrete route; only the default-equivalent pair inherits the group.
- First boot: `ensureCatalog()` → `display()` already humanized a not-yet-resolved chain to “Free”; now the chain id is present so the result is stable.

**After (captured).** `captures/wave9a/120x40-launchpad.txt`:
`Free · Orchestrator` on the launchpad, before any prompt. Transcript after the first turn:
`Free → kilo/baidu/ernie-5.5-flash-preview:free`.
**Before (reported):** a bare flash member chip and a `/model` list without the Free group.

## 2. `/settings` = one Host settings entry point (Terminal inside it)

**Root cause.** `/settings` with no argument mounted the TUI-local `Settings` screen (`hostSettingsPage === undefined`). Host pages were only reachable by knowing a section argument. General did not list the pages owned by the other screen (HostSettings), and there was no Terminal entry.

**Fix.**
- `src/screens/Chat.tsx`: `/settings` now lands on Host `general` (Enpoi); `/settings terminal` opens the TUI preferences; a named Host page still mounts directly. Unknown arguments fall back to the Host root on Enpoi and to the TUI page elsewhere. A `settingsReturnPage` stack returns to General on Esc after entering a page from General; a direct `/settings <page>` still closes to chat.
- `src/screens/HostAdvanced.tsx`: General now lists **Terminal** plus every page that the other screen owns — Permissions, Models, Capabilities, Tool groups, Skills, MCP, Plugins, Theme, Update — and the advanced Presets/Orchestration pages. New props `onOpenHostPage` / `onTerminal`.
- `src/i18n.ts`: the TUI preferences screen title is now `Terminal` / `终端` (it was “Plugin settings”).
- `src/commands.ts`: the palette description names the Host root and the Terminal section.
- Esc verified: General → Providers → General; General → Terminal → General; General → Permissions → General; `/settings terminal` (direct) → chat.

**After (captured).**
- `captures/wave9a/120x40-settings-general.txt` — General lists all pages + Terminal.
- `captures/wave9a/120x40-settings-keys.txt`, `80x24-settings-general.txt`, `80x24-settings-keys.txt`.
**Before (reported):** `/settings` opened the TUI-local plugin/terminal screen and Host pages were not reachable from it.

## 3. Side panel “starts open” default = true, user values survive updates

**Root cause.** `sidePanel.open` shipped `false` in both the Config schema and the live store, and the settings formatter treated an unset value as off.

**Fix.**
- `src/dsh-adapter/index.ts`: `sidePanel.open` schema + object default `true`.
- `src/tuiDisplayPrefs.ts`: live-store default `true`.
- `src/dsh-adapter/plugin.ts`: the settings formatter’s unset fallback is now `config.sidePanel?.open !== false` (an explicit user `false` is authoritative).
- `src/settings/definitions.ts`: hint text describes the new default and the persistence contract.

**Persistence audit.** `~/.dsh-tui/settings.json` is a **sparse user layer** (`TuiSettingsDocument.values`); `createTuiSettingsService` resolves it through the schema, so defaults only fill ABSENT keys. `mutate()` re-reads the document under the writer lock and applies ops to the user layer only; re-imports merge the profile patch *beneath* the user layer.

**Regression test.** `scripts/verify-tui-settings.ts` now proves: a user `false` is stored explicitly, a later shipped default change to `true` leaves it `false`, and a fresh document without the key takes the new default. Also added to `scripts/run-ci-group.mjs`.

**After (captured).** The first chat frame after a prompt shows the side panel already open (`captures/wave9a/120x40-files-hints.txt`), and `lib/settings.json` reports `sidePanel.open: true`.
**Before:** default off.

## 4. Key hints that fit, and a reusable `?` overlay

**Root cause.** Each surface hand-rolled a string and clipped it at the terminal edge (`wrap="truncate-end"`), so only the first keys survived; Host settings pages had a `?` overlay, while panels/editor/dialogs did not share it.

**Fix — one mechanism (`src/components/keyHints.tsx`, re-exported by `src/screens/settingsKeys.tsx`).**
- `KeyHint[]` is declared once per surface.
- `fitKeyHintList()` greedily keeps the most important hints, measures **display width** (CJK-safe), and appends `… ? more` when anything is omitted. `?` can never be dropped (at 12 columns the marker itself is kept).
- `KeyHelpOverlay` lists every declared key (with optional size override for a narrow side panel).
- Host settings pages already declare their keys; they now get the `… ? more` marker automatically and keep their `?` overlay.

**Side panels.** `PanelEntry` gained `hints` and `PanelStore.setKeyHints`; `usePanelHints` declares a panel’s keys once for the footer, the panel frame and the overlay. Files (list + preview), Debug and Watchtower now use it. `SidePanelColumn` fits `←/→ panel`, the panel’s own keys and `⤢/z/?/Esc` into the column width and renders the shared overlay. `useSidePanel` owns `?` (no panel binds it) and Esc closes the overlay first; switching panel/focus closes it. `Frame` accepts either a legacy `help` string or structured `hints`.
- `?` is host-level, so a legacy panel (`btw`, `plugins`) still has a discoverable legend even though its long hint cannot fit the footer.
- Files at 80×24: frame row `Enter open · ↑/↓ move · ← up · … ? more`; column footer `←/→ panel · Enter open · … ? more`; `?` shows every Files key plus the host controls (`captures/wave9a/80x24-files-hints.txt`, `80x24-files-keys.txt`).
- 120×40 and 100×30 settings: full line when it fits, explicit marker when it does not (`captures/wave9a/120x40-settings-keys.txt`, `100x30-settings-general.txt`).
- New gate `scripts/verify-key-hints.ts` (added to `run-ci-group.mjs`) covers fitting, marker retention, CJK width and panel-store identity.

**Before (reported):** keys silently clipped with no hint that more existed; `?` only worked on Host settings.

## 5. Polish sweep

- **Add Provider rows:** a Host route not in the template catalog no longer renders the repeated `not configured · Host does not list this route`; the detection segment is now just `not configured` (`src/adapter/enpoi-providers.ts`).
- **Side-panel footer:** prioritizes panel keys before column controls, localizes the controls (`key-hint-panel/full/zoom/keys/chat`), and never clips mid-glyph (CJK-aware).
- **CJK fitting bug found during verification:** fitting by `String.length` overflowed two-column glyphs; switched to display width. This is what caused the `… ? m…` clipping seen in the first pass.
- **`?` overlay unmount bug found during verification:** opening the overlay replaces the panel body, which used to clear its hints and leave the overlay empty; `usePanelHints` now deliberately keeps the declaration on unmount (a real unregistration still deletes the entry).
- **TUI settings title:** `Plugin settings` → `Terminal`, matching the single entry point.
- Existing footer/flow gates were updated for the intentional contract changes (side panel now open by default; focused footer is priority-fitted): `verify-side-panel-layout`, `verify-settings-pages`, `verify-btw-panel`, `verify-model-picker-ui`, `verify-rewind-edit`, `repro-settings`, `verify-approval-visibility`. The new sidebar default made several transcript/picker scenarios ambiguous; those scenarios now explicitly pin the sidebar closed so they keep measuring their own surface.

Captures: `captures/wave9a/` (launchpad, Host settings General + key overlay at 120×40/100×30/80×24, Files hints + overlay at 80×24 and 120×40).

## Gates

| Gate | Result |
| --- | --- |
| `tsc -p tsconfig.typecheck.json` | pass |
| `npm run compile:src` | pass |
| `verify-key-hints` (new) | pass |
| `verify-tui-settings` | pass (incl. new user-`false`-survives-default test) |
| `verify-i18n` | pass (2403 entries, no dead keys) |
| `verify-settings-definitions` | pass |
| `verify-enpoi-providers` | pass |
| `verify-enpoi-fleet` | pass |
| `verify-adapter-boundary` | pass |
| `verify-side-panel-layout` | pass |
| `verify-model-picker-ui` | pass |
| `verify-settings-pages` | pass |
| `verify-provider-wizard` | pass |
| `npm run verify:build` | **13/101 fail — identical to the `enpoi/wave7` baseline**: `verify:cli`, `verify:oauth`, `verify:plugin-grants`, `verify:plugin-feed`, `verify:plugin-lifecycle`, `verify:theme-hotswap`, `verify:initial-prompt`, `verify:image-preview`, `verify:composer-image-tokens`, `verify:approval-visibility`, `verify:channel-ui`, `verify:migrate-sessions`, `verify:btw`. No new failure. |

Runtime checks used a private `$HOME/tui-9a-rt`; the Host/TUI were stopped, the runtime directory removed, and only this lane’s ports (3196/8448) were used. No live harness files were changed.
