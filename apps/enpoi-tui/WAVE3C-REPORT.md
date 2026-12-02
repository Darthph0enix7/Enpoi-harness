# WAVE 3C — side panels (Files, Watchtower, Debug/health, Capabilities)

Date: 2026-11-30 · Lane: 3C · Branch `enpoi/3c` · Worktree
`/data/enpoi-merge-20261127/work/tui-fork-spike/wt-3c`
Base: `enpoi/integrated` @ `12715e1d`

Host under test:
`/data/enpoi-merge-20261127/work/implementation-20261129/host-tui-src`
(one owner Remote method added; `integrated-src` was not written).

## Commits

| Commit | What |
|---|---|
| `330868a1` | `feat(sidepanel): host files explorer…` — shared kit/helpers, Files panel, `$EDITOR` round-trip, `sidebarFiles/write` wrapper + live-debug reads |
| `b40edec1` | `feat(sidepanel): grouped capability control center…` — grouped rows, session/default scopes, registration cleanup |
| `b0615e9b` | `feat(sidepanel): Watchtower … and live debug/health panels` |
| `c18d0e67` | `test(sidepanel): verify keeper prose parsing and file-panel helpers` |

## 1. Files panel — navigation, preview, edit, copy/download

### Navigation contract (chosen scheme)

A tree panel never takes `→` from the Host, and takes `←` only when it can
collapse one level:

| Key | Action |
|---|---|
| `←` / `→` | Host panel switcher. `←` is consumed by the tree only to close a preview or go to the parent directory; at the workspace root with no preview `←` returns `false` and the Host switches to the previous panel. `→` always switches to the next panel. |
| `Enter` | Open: descend into a directory, preview a file. |
| `Backspace` | Explicit “up one level” (same collapse as `←`). |
| `↑` / `↓` | Move the selection; in preview, scroll one line. |
| `PgUp` / `PgDn` | Scroll the preview one viewport. |
| `Esc` | Close the preview first; a second `Esc` returns focus to chat (Host fallback). |
| `e` | Edit through `$VISUAL`/`$EDITOR`, then save back through the Host write endpoint. |
| `c` | Copy the absolute path (OSC 52 + native clipboard). |
| `d` | Save a local copy under the TUI process cwd (never clobbers: `name (n).ext`). |
| `r` | Reload the listing / preview. |

The footer advertises exactly these keys (`panelStore.setHint('files', …)`).

### Empty list investigation

The Files list was not failing: the try-it launcher cds into a freshly
created **empty** `workspace/` directory, so `sidebarFiles/tree` correctly
returned zero entries. Verified against a non-empty workspace
(`workspace/{docs,src,empty,package.json,run.sh,greet.ts}`): the root lists
all entries, `src/` lists `greet.ts` + `blob.bin`, and previews/text renders.
The panel now distinguishes the two cases explicitly:

- empty directory → `This directory is empty.`
- failed call → `files unavailable: <host error>` (fail closed).
- binary read → `cannot preview blob.bin: sidebarFiles/…` (captured).

### Preview and actions

- Preview is full-pane: line numbers + cli-highlight runs (the same
  `SyntaxText`/`highlightLines` path as chat code blocks). Raw capture contains
  ansi256 SGR (`\x1b[38;5;110mexport…`), i.e. highlighting is active.
- `e` round-trip: read (`sha256`) → temp file named after the original →
  `$EDITOR` → `sidebarFiles/write` with `expectedSha`; a conflict is surfaced
  as “file changed on disk — reopen” and never force-overwrites. With no
  editor configured it reports `set $VISUAL or $EDITOR to edit files here`.
- `c` copies e.g. `/tmp/…/workspace/src/greet.ts`.
- `d` wrote `workspace/greet.ts` (verified on disk, exact content).

### Host addition — `sidebarFiles/write`

The Web editor writes through the fenced `/sidebar/fsops` **HTTP** route, not a
Host Remote, so the TUI had no owner write path. Added `@Remote('write')` to the
existing `enpoi-fs-ops` `SidebarFilesService`, reusing the exact `fs.write`
handler (atomic save, expected-sha conflict, force + content-addressed backup,
workspace containment). JSDoc updated; the module is no longer described as
read-only. `HOST-API-ADDITIONS.md` documents the request/response.

## 2. Watchtower panel

Reads the `livingBrief` session projection through `session/projections` — the
same value the Web Watchtower renders. Shows keeper freshness/seq/phase, the
parsed prose sections (Goal, Documentation, Decisions/Invariants, Rejected,
Blockers), durable decisions/constraints/open threads, and touched files.
Refreshes every 10s while visible and on `r`; `↑/↓`, `PgUp/PgDn`, `g/G`, `r`.
A fresh session shows “No keeper brief yet…” without inventing data. The prose
parser is unit-verified (`scripts/verify-wave3c-panels.ts`).

## 3. Live debug / health panel

One scrollable surface over four owner reads the Web Debug card uses:

| Read | Shown |
|---|---|
| `session/digest` | latch, since, descendants, model, last turn, pending asks, injection index, recent tool calls, provider failures, subagent tree |
| `session/requestSnapshot` | provider/model, tool count, message count, system chars/sha (summary only) |
| `diagnostics/systemHealth` | status, degraded subsystems, incident/pattern counts, top patterns |
| `diagnostics/list` | incident tail (severity/code/source/message) |

`g` copies a `dsh-debug`-shaped markdown report (execution state, asks,
injections, tool calls, request, health, incidents) through the clipboard. Every
section degrades independently; a missing request capture renders its own error
instead of hiding the rest. 10s refresh, `r` reload.

## 4. Capabilities — grouped, with explicit scope

Replaced the flat list with:

- groups: **Core tools, Supervision, Council, Workers, MCP tools, Skills**;
  each header shows `enabled/total` live counts;
- rows: `●/○`, label, catalog/live description, `▲` session-override marker,
  `⌁` protected marker; unknown live tools still appear under Core tools;
- two explicit scopes, matching the Web Control Center's defaults ⊕ session
  model:
  - **this session** → `enpoiCapabilities/setCapabilityOverride(sessionId,…)`; `s` resets to the profile default;
  - **defaults for new sessions** → `enpoiCapabilities/setCapabilityToggle(…, revision)` (revision-fenced);
- `t` flips scope (Chat owns `Tab` for the preset cycle), `space`/`Enter`
  toggles, `r` reloads. Protected infrastructure (I15 + shell) refuses a disable
  in both scopes; the Host would refuse it anyway.

The Web drawer still chooses session-vs-defaults implicitly by whether its tab
is bound to a live session; the TUI exposes the same two writes explicitly, so
both layers are implementable and verifiable from one panel.

## 5. Existing panels

Background Jobs, Agents, Trajectory, todo, info, btw, workspace, whiteboard,
fleet, tool-groups and plugins were kept. No layout or business rewrite; the
split divider/drag and `z` zoom still work, and `+`/`-` still change the column
width (captures `existing-panels-120x40/03-zoom`, `04-resize`). New panels use
the same `↑/↓` / `PgUp/PgDn` / `r` grammar and `Esc` returns to chat.

## Verification

All TUI captures are xterm-headless PTY snapshots from the real try-it Host
(mock provider) plus the live `host-tui-src`; workspace pointed at a small
non-empty fixture. Web is headless Chromium against the same Host.

| Check | Evidence |
|---|---|
| Files root non-empty / nav / preview | `captures/wave3c/files-120x40/{01-files-root,03-files-src,04-files-preview-greet}` |
| `←` closes preview, then goes up, then switches panel at root | `…/{08-files-preview-closed,09-files-up-root,10-files-left-panel-switch}` |
| `c` copy absolute path | `…/05-files-copied` |
| `d` local copy written | `…/06-files-downloaded` + `workspace/greet.ts` on disk |
| `e` no editor hint | `…/07-files-edit-noeditor` |
| `e` real round-trip (fake `$EDITOR`) | `captures/wave3c/files-edit-roundtrip/02-edited` (`saved run.sh (42 B)`, edited line in preview) and the Host file contained the appended line |
| Syntax highlight active | ansi256 SGR in `…/raw.bin` at the preview repaint |
| Empty dir vs failed read | `captures/wave3c/files-empty-binary/{01-empty-dir,03-binary-error}` |
| Watchtower panel | `captures/wave3c/panels-120x40/01-watchtower` |
| Debug/health + copied report | `…/panels-120x40/{02-debug,03-debug-report}` |
| Capabilities session/default + counts | `…/panels-120x40/{04-cap-session,05-cap-defaults}` |
| Session toggle → off, `s` reset, off again | `captures/wave3c/caps-toggle-120x40/{03,04,05}` |
| Global default toggle → off | `…/caps-toggle-120x40/{06,07}` |
| Host received both writes | `captures/wave3c/host-caps-probe.txt`: `overrides.tools.chorus=false`, `global.caps.tools.chorus=false` |
| `sidebarFiles/write` contract | `captures/wave3c/host-write-probe.txt`: create → update with sha → stale sha rejected (`file changed on disk`) → read stays `two` |
| Web shows the same global state | `captures/wave3c/web/web-caps-inspect.png`; DOM: `Idea Chorus` switch `aria-checked="false"`, group `Councils 1 / 2` |
| Existing jobs/agents/trajectory + zoom/resize | `captures/wave3c/existing-panels-120x40/*` |
| 80×24 and 40×12 | `captures/wave3c/size-80x24`, `size-40x12`: panel collapses below 93 cols with an explicit notice; chat stays usable, Jobs still opens full-screen at 80×24 |
| Real free launcher (wt-3c) | `captures/wave3c/real-free-120x40`: footer `Baidu: ERNIE-5.5-Flash-Preview (free)`; Files lists the fixture and Capabilities groups render over the same Host |

### Gates

TUI (`wt-3c`): `tsc -p tsconfig.typecheck.json` 0; `npm run compile:src` 0;
`verify-wave3c-panels` 0; `verify-external-editor` 0; `verify-plugin-panels` 0;
`verify-agents-side-panel` 0; `verify-info-panel` 0; `verify:source-hygiene` 0;
`verify:i18n` 0; `verify:pointer-events` 0; `verify:terminal-size-source` 0;
`verify:adapter-boundary` 0.
`verify:build` is **88/101 with the same 13 failures as the untouched `wt-int`
base** (`cli`, `oauth`, `plugin-grants`, `plugin-feed`, `theme-hotswap`,
`initial-prompt`, `image-preview`, `composer-image-tokens`,
`approval-visibility`, `adapter-ports`, `channel-ui`, `migrate-sessions`,
`btw`) — no regression. `verify-jobs-side-panel` (1) and
`verify-panel-overflow` (crash) fail identically on the base.

Host (`host-tui-src`): `pnpm run typecheck` 5/5 green; `gen-cordis-catalog
--check` and `gen-cordis-inspect-catalog --check` up to date; focused
`enpoi-fs-ops` vitest 2/2; `build-plugins.sh .` rebuilt `enpoi-fs-ops`;
`host-tui-src.patch` regenerated (40 files, unified diff, `patch -p1
--dry-run` clean against `integrated-src`).

## Notes / limits

- The real free-provider smoke used a `/tmp` copy of `try-it/real-up.sh` with
  `WT=$SPIKE/wt-3c` (the shipped launcher still targets `wt-int`; that is a
  launcher-lane concern, not this branch). No model turn was sent.
- Opening the new panels: `/panel watchtower`, `/panel debug`,
  `/panel capabilities`, `/panel files`, or the `Ctrl+B` panel picker. No slash
  command was added to `Chat.tsx` so lane 3A's composer/transcript surface stays
  untouched; the panel bar and picker already list them.
- At 80×24 and 40×12 the split cannot exist (min 64+28+1 = 93 columns); that is
  the existing contract, captured with a clear notice rather than a crash.
- The Watchtower fixture session had no keeper prose yet, so the capture shows
  the empty state; the parser/rendering is covered by the helper verify and the
  panel reads the same projection the Web uses.
- `sidebarFiles/write` is an owner Remote on the existing service; non-owners
  still need a `RemoteAccess` role exactly like the read methods.

## Observations & bugs (fixer layer)

1. **Files async state after navigation.** `open()`/`editSelected()` resolve
   after a Host round-trip; if the panel is switched away/unmounted mid-flight,
   React 18 ignores the setState, but a generation guard would be cleaner if the
   panel ever becomes `mountPolicy: 'enabled'`. Currently `active`, so unmounted.
2. **`download` targets the TUI process cwd.** For a remote Host this is the
   local machine (intended), but it can land inside the session workspace when
   the TUI runs locally; the collision suffix prevents data loss, not clutter.
3. **Debug `session/requestSnapshot` errors on a brand-new session** are
   expected (no captured request yet); the panel shows the error and keeps the
   other sections.
4. **Capabilities unknown tools** are grouped as Core tools with no description;
   a future catalog endpoint would let the panel label them without a local map.
5. **Pre-existing gate failures** (`verify:build` 13, jobs panel 1, panel
   overflow crash) reproduce on the untouched base; they are not from this
   lane.
6. **PanelBar width** grows with the two new tabs; at narrow panel widths the
   bar already scrolls icons (existing behavior), and the 40×12 path never
   renders the split.
