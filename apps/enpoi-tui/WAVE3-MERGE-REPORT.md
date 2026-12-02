# WAVE 3 — merge and post-merge fixes

Branch `enpoi/wave3` · worktree `wt-w3` · base `enpoi/integrated` (`12715e1d`)
plus `enpoi/3a`, `enpoi/3b`, `enpoi/3c`. Host: `host-tui-src` (source copy;
`integrated-src` untouched). Launchers now target `wt-w3`.

## Merge result

`git merge --ff-only enpoi/3a`, then `enpoi/3b` and `enpoi/3c`. Only two files
conflicted (`src/utils/keymap.ts`, `src/settings/definitions.ts`) and both kept
all actions: `sessions` (`Alt+X`), `feedbackUp/Down` (`Alt+G/H`) from 3A and
`permissionMode` (`Alt+O`) from 3B. No feature was dropped; all three reports'
pages/panels/session actions are present in one build.

## Fixes

1. **`workspace/list` empty baseline — root cause and fix.**
   The Remote and owner filter were correct; the shipped fresh profile had **no
   registered Workspace**, so `list()` honestly returned `items: []` and every
   TUI-created Session became Ungrouped. `session/create` now registers a
   cwd-only Session's directory as a Workspace when none owns it (idempotent),
   then attaches the Session. Verified on a fresh home: first prompt + `/sessions`
   shows `Workspaces 1`, and a direct `workspace/list` returns the row. A path
   that cannot be a Workspace keeps the old Ungrouped behavior.
2. **Archived rows.** `openSession` now refuses an archived row with
   “This session is archived · press Ctrl+A to restore it first”, matching the
   Web, which does not open archived rows.
3. **Fork title.** `sessionAdmin.fork` and the typed `fork` capability now use
   the Web's `increaseTitle` rule (`Title`, `Title (1)`, skip taken numbers),
   implemented in the Enpoi Host wrapper. Verified `hello wave3` →
   `hello wave3 (1)` in TUI and Web.
4. **Old Roles page.** Removed from the `/settings` page strip; `/settings
   roles`/`role` now route to the 3B **Fleet** page, which writes complete role
   entries (label/group/persona/route/seat/retire).
5. **Preset authoring Remote.** `enpoi-preset-authoring` now mounts
   `agentPresetAuthoring/list|get|create|update|delete` as an owner Typert
   namespace over the same `api` handler table (same `configEditor` writer as
   `/sidebar/presets/*`). The TUI calls the Remote first and falls back to the
   loopback route. Verified create/get/delete against the live test Host.
6. **Settings polling.** `HostAdvanced.loadAdvanced(sessionId, page)` reads only
   the documents the open page renders; the 5 s silent poll and the reload both
   depend on `page`, instead of re-reading all nine sources on every page.
7. **Files download.** `d` writes to `$XDG_DOWNLOAD_DIR` or `~/Downloads`
   (created if missing) with the existing collision suffix, not the process cwd.
8. **Launcher cleanup.** `merged-up.sh` and `real-up.sh` start the Host under
   `setsid` and the trap kills the whole process group, so an early TUI exit
   cannot leave a Host behind. Verified no `host-merged`/`host-real` process
   after `/quit`.

`host-tui-src.patch` was regenerated (unified diff against `integrated-src`,
build artifacts excluded; `patch -p1 --dry-run` clean). `HOST-API-ADDITIONS.md`
documents `agentPresetAuthoring/*`, the preset-authoring Remote and the
cwd-registration behavior.

## Verification

Artifacts: `captures/wave3/` (PTY text, Web text/screens, workspace/journal
probes).

| Check | Evidence |
|---|---|
| Fresh home → Workspaces 1 after first prompt | live run; direct `workspace/list` returned the workspace row |
| `/sessions`, `Alt+X`, all row actions | live run; fork `(1)`, archive refusal, restore, move, copy, export |
| 120×40 / 80×24 / 40×12 | `120x40-sessions.txt`, `80x24-sessions.txt`, `40x12-sessions.txt`; rail at 80, one row at 40, no crash |
| Preset Alt+P with draft | `preset draft` preserved; footer switched `Orchestrator → Sysadmin` |
| 3B pages | `120x40-settings-{fleet,providers,model-groups,presets,mode,orchestration,general}.txt` |
| 3C panels | `120x40-files.txt`, `120x40-panel_{debug,watchtower,capabilities}.txt`; 80×24 shows the split notice |
| Preset authoring Remote | live `agentPresetAuthoring/list` (7 rows), create `Wave3 Probe`, get, delete |
| Web same Host | `web-sessions.txt` shows `hello wave3` + `hello wave3 (1) renamed` under one workspace; `web-settings.txt` renders Models/Agent presets/Orchestration/Permissions |
| Real free route | merged launcher: `Baidu: ERNIE-5.5-Flash-Preview (free)`; `120x40-real-fleet.txt` shows `kilo/baidu/ernie-5.5-flash-preview:free` |
| Launcher cleanup | no Host process after `/quit` |

### Gates

TUI: typecheck 0; emitted build 0; adapter-boundary, adapter-ports,
channel-ui (direct), adapter-effect-class, i18n, patch-surface,
terminal-size-source, agent-capabilities, enpoi-t2, enpoi-fleet, wave3a,
wave3c-panels, permission-roster, permission-prefs, model-picker-ui,
model-picker-groups, rewind-edit all green. `verify:permission-modes` has the
known 22 baseline failures noted by 3B.
`run-verify-build` is **88/101** (13 failures): `cli`, `oauth`,
`plugin-grants`, `plugin-feed`, `plugin-lifecycle`, `theme-hotswap`,
`initial-prompt`, `image-preview`, `composer-image-tokens`,
`approval-visibility`, `channel-ui` (passes when run alone),
`migrate-sessions`, `btw`. These are the same pre-existing/env failures reported
by 3C; `adapter-ports` is now green after the merge fix.

Host: `build:lib:host` green; `build-plugins.sh` rebuilt
`enpoi-preset-authoring` and verified the rest; `verify-cordis-catalog` and
`verify-cordis-inspect-catalog` check clean; focused session-controller tests
(14) pass. `host-tui-src.patch` dry-runs against `integrated-src`.

## Boundaries

No live `~/.dsh`/system change; all Host/TUI runs used `~/tui-spike-home*` and
the source copy. No `integrated-src` write. All test Hosts/TUI sessions were
stopped.

## Observations

- The Web and TUI still differ on archived rows only by presentation: the TUI
  shows them in an Archived rail (needed to restore); both refuse to open one.
- `channel-ui` passes standalone but fails inside the parallel `verify:build`
  runner; this is the known ordering/env issue on the base too.
- `session/create` auto-registration changes “Ungrouped” from the default to
  the exceptional case for a cwd that cannot be registered; intentional.
- Preset authoring errors fall back from the Remote to the HTTP route, which
  repeats the same validated rejection without a second write.
