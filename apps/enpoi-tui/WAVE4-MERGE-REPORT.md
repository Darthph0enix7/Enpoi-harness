# WAVE 4 — merge and post-merge fixes

Branch `enpoi/wave4` · worktree `wt-w4` · base `enpoi/wave3` (`34bb6b73`).
Merged lanes: `enpoi/4r` (`4d52cbca`), `enpoi/4p` (`5f802ca1`) and
`enpoi/4s` (`2c9e168c`). Host source unchanged
(`implementation-20261129/host-tui-src`); no `host-tui-src.patch` regeneration
needed.

## Merge result

- **4R** fast-forwarded (based on the wave3 tip): MinSizeGate stays mounted,
  resize/reveal keyspace, `/mouse off` alternate scroll, click/Ctrl+O parity,
  per-message model/preset metadata, feedback UI removed, explicit
  rewind/search/preset keys, session-manager archived hints.
- **4P** merged with one conflict in `src/i18n.ts`: kept 4P's new save-dialog
  hints and dropped 4R's already-retired `feedback-no-message` key. No other
  conflict.
- **4S** merged cleanly: panel verdict dispatcher, child journal-backed
  Output/Tools/Transcript, MCP per-server/per-tool settings, roles/Oracle/
  council toggles, demo workspace + mock LLM/MCP fixtures, WEB-URL handoff.

No feature was dropped. `typecheck`/`compile:src` are green after the merge.

## Post-merge fixes

1. **Size gate blocks the hidden session.** `MinSizeGate` still keeps the
   subtree mounted, but now renders an input blocker before `{children}`.
   While the notice is up every key is swallowed except `Ctrl+C`/`Ctrl+D`
   (quit); resize keeps working. Verified in PTY: draft survived
   `120×40 → 30×10` and `XYZ`+Enter, then `30×10 → 120×40` restored the same
   session with the draft intact.
2. **Finished subagents no longer stay `running`.** The Host digest reports
   `idle` after a child turn ends and `inactive` after eviction; only
   `running` is live. `applyDigest` now ends a child on either terminal
   status, starts a new epoch when it resumes (`idle → running`), and creates
   historical children already completed. The agents panel shows
   `completed` for the fixture child.
3. **Group picks are stored in Recents.** A flat/backend picker now persists
   an explicit `chain:<id>` selection (`backends/enpoi/model-recents.json`),
   while provider-tab catalogs keep the full recents list. Verified: selecting
   Free wrote `{"provider":"chain:free","id":"mock-1"}`.
4. **Provider display-name edit selects the prefill.** The editor marks the
   prefilled value `selectAll`; the first typed character (or Backspace)
   replaces it instead of appending. The footer renders the selection inverse
   and the hint says "typing replaces". Verified on the mock `mocksrv` row:
   typing `X` saved `X`, not `Lane MockX`.
5. **Launchers target `wt-w4` and its own fixtures.** Both `try-it` scripts
   default `WT=…/wt-w4`, use `$WT/try-it/host-*.mjs` / `demo-workspace` and
   the branch's `enpoi-real.patch.yml`; they print `Web UI: …` and write
   `WEB-URL.txt` (0600).

## Panel/keyboard audit (4S verdict dispatcher)

`usePanelInput` now returns the handler verdict, so a panel that consumes a
key suppresses the host's `←/→`, `[`/`]`, Esc and zoom fallbacks. Audited
every `usePanelInput` handler:

- Fleet roles (4P): consumes only `↑/↓`, `r`, Enter/`o`; returns `false` for
  Esc, arrows, `[`/`]`, Tab and letters, so panel switching and Esc-to-chat
  still work. Enter/o opens `/settings fleet`.
- Files: `←` collapses one directory level only when a parent exists; Esc in
  preview returns; otherwise keys fall through.
- Agents/Jobs/Trajectory/Plugins/Workspace/Info/Todo/Companion/Capabilities/
  Watchtower/Debug: arrows/Page keys/Enter are consumed only for their own
  surface; Esc is consumed only when a nested level exists; Ctrl/Meta chords
  fall through (Chat keeps interrupt/exit/redraw/paste).
- Trajectory and Capabilities consume Tab only for inner pages/scope; `[`/`]`
  still cycle panels.
- Subagent detail (4S) keeps `←/→`/Tab for its own pages and leaves `[`/`]`
  for the host; Esc walks detail → dashboard → chat. Verified in PTY.

The known `verify-side-panel-keys` failure (left wraps to `debug`, test
expects `plugins`) remains the 4S/baseline failure; no new panel handler
regressed.

## Verification

Gates after the merge and fixes:

Green: `tsc -p tsconfig.typecheck.json`, `npm run compile:src`,
`verify-model-picker-groups`, `verify-model-picker-ui`, `verify-theme-contrast`,
`verify-themes`, `verify-save-location`, `verify-enpoi-fleet`, `verify-i18n`,
`verify-adapter-boundary`, `verify-patch-surface`, `verify-enpoi-t2`,
`verify-agent-capabilities`, `verify-provider-wizard`, `verify-settings-pages`,
`verify-settings-definitions`, `verify-settings-namespace`,
`verify-terminal-size-source`, `verify-wheel-selection`,
`verify-pointer-events`, `verify-chat-overlay`, `verify-history-search`,
`verify-thinking-preview`, `verify-composer-draft-handoff`,
`verify-session-reset`, `verify-rewind-edit`, `verify-side-panel-layout`,
`verify-todo-side-panel`.

Documented baseline (same as the lane worktrees):
- `verify-agents-side-panel`: 1 failure (headless click/SGR geometry; 4S had 2,
  base had 18).
- `verify-side-panel-keys`: 7 (aborts on the pre-existing left-wrap/plugins
  assertion).
- `verify-jobs-side-panel`: 1.
- `verify-session-supervisor`: 5 (the 4R/4S baseline set).
No touched gate regressed.

### PTY script (Adam's report)

Runs used the branch launchers with isolated `HOME=/tmp/w4-home*`, tmux PTYs
at 120×40 / 80×24 / 40×12, and `TERM_PROGRAM=Apple_Terminal` for the
resize/reattach pass. Artifacts in `captures/wave4/` and
`captures/wave4-real/`.

| Check | Result |
|---|---|
| Size gate `30×10` | notice blocks `XYZ`/Enter; draft `drafttext` survives; restore keeps session |
| Resize mid-stream → restore | same session/transcript; no launchpad; reply completes |
| Apple_Terminal resize mid-turn → restore | same; `--resume` paints the full transcript immediately |
| `/mouse off` | toggle accepted; no alt-buffer churn/broken state; `/mouse on` restores |
| Ctrl+O / click parity | Ctrl+O shows metadata row (`03:26 AM · mock-1`); pointer/overlay gates green (raw SGR click from `tmux send-keys` was not delivered by this tmux build) |
| No thumbs | removed; no `Alt+G/H` row |
| Esc ×5 | composer usable, `OK` typed normally, no rewind |
| `/` after Ctrl+O | slash commands open; `Ctrl+F` + Esc closes search |
| Sessions | live footer `Ctrl+A archive · Ctrl+D delete · Ctrl+F fork · …` |
| Presets | `Alt+P` Orchestrator→Sysadmin and `Ctrl+Shift+P` →Creator with draft `keepme` preserved; old rows keep Orchestrator metadata |
| Model metadata | real route: old row `particle-ai/particle-1:free`, new row `reflection/beam-free` |
| Model search/groups | real Kilo catalogue (462); `nemotron` filters; Free collapsed; select writes `chain:free`; expand+member writes a bare route |
| Providers | mock: protocol preset, base URL, blank key, discovery listed Alpha/Beta, save, `n` select-all replace, protocol edit, `t` probe (193 models on a catalog route), `d` remove |
| Save dialog | surface bg 17 / text 231·153·146 (no cyan); ↓↓ highlight, Enter accepts into Folder, Esc×2 cancels; 40×12 keeps Save row |
| Subagent detail | child journal Output/Tools/Transcript; `←/→` inner pages, `[`/`]` panel switch, Esc levels; row `completed` |
| MCP | `/settings mcp` servers+status+3/2 tools; per-tool Enter on/off; per-server `x` off→not mounted, on→mounted (3); `/settings capabilities` roles/Oracle/Keeper/councils |
| Files | demo workspace README/data/package/src/tests listed and previewable |
| WEB-URL | printed and written for mock and real launchers |

### Boundaries
No live `~/.dsh`/system change; all runs used `/tmp/w4-*` homes. No Host
source change, no `integrated-src` write. All test Hosts/TUI/tmux sessions and
the loopback discovery server were stopped; no test processes remain.

## Observations

- The mock fixture's subagent completion notification starts a second parent
  turn, so the final text appears twice in that demo. It is fixture behaviour
  (the script replies to any request that already has an assistant message),
  not a transcript replay.
- `tmux send-keys -l` did not deliver raw SGR mouse clicks to the app in this
  environment, so click/Ctrl+O parity is covered by `verify-pointer-events`,
  `verify-chat-overlay` and 4R's prior PTY evidence rather than a fresh raw
  click capture.
- A kept (`ENPOI_TUI_KEEP=1`) mock home can show `0 tools` on the MCP page for
  a few seconds while the new fixture ports re-discover; a later reload shows
  the 3/2 tools. Fresh-home runs show them immediately.
- Group recents are stored as `chain:<id>`; the flat Enpoi picker has no
  Recents tab to display them yet, but the ref is resolvable if a provider-tab
  surface lists it.
