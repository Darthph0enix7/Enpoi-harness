# INTEGRATED REPORT — Enpoi TUI (main + T1 + T2 + Host API additions)

Date: 2026-11-30 · Branch: `enpoi/integrated` · Worktree:
`/data/enpoi-merge-20261127/work/tui-fork-spike/wt-int`

Base: `enpoi/main` @ `4030b4a1`, then `enpoi/t1` @ `63b420d5` and
`enpoi/t2` @ `6fee337b`. Both merges were clean; no conflict resolution was
required. The shared attach/RPC carrier remains `src/agent/enpoi-client.ts`
(from T2), re-exported by `src/backends/enpoi/client.ts`.

Host under test:
`/data/enpoi-merge-20261127/work/implementation-20261129/host-tui-src`
(the built Host described by `HOST-API-ADDITIONS.md`). `integrated-src` was
not modified.

## 1. Host API wiring

| Host API | Where it is now used | Notes |
|---|---|---|
| `workspace/list` | `src/backends/enpoi/workspaces.ts` → session browser | Replaces the T1 `workspace/follow` one-frame read and its TODO seam. Unary, no timeout. |
| `session/list` `workspaceId`/`workspaceTitle` | `WireSessionSummary`, `toSummary`, `SessionSummary` | Sessions join the Host Workspace registry by identity, not only by cwd. |
| `toolGroups/list` | Tool-groups panel + Host settings › Tool groups | Seat-filtered rows. Panel/settings show attached state live. |
| `toolGroups/set` | Tool-groups panel + Host settings › Tool groups | Attaches/detaches on a live session; the durable `tool-groups/change` event is written (verified). |
| `enpoiCapabilities/capabilityToggles` | Host settings › Capabilities | Global maps + namespace revision. |
| `enpoiCapabilities/setCapabilityToggle` | Host settings › Capabilities | Revision-fenced global enable/disable. |
| `sidebarFiles/tree` | Files panel | Always sends an explicit `path` (`.` for the root). |
| `sidebarFiles/read` | Files panel preview | Content read; no local fs fallback. |
| `sidebarFiles/stat` | `src/adapter/enpoi-admin.ts` helper | Available for change-watch consumers. |
| `enpoiWhiteboard/read` | New Whiteboard panel (`/whiteboard`) | Read-only resolved board (global → project → parent → session). |
| `session/usage` | New `/usage` command | Provider token buckets; cost line says unavailable. |
| `todos` via `session/projections` | Existing Enpoi session projection seed + `session/observeProjections` | Already folded into `todo.write`; verified with a real `todo_write` turn. |

Fail-closed posture: every new wrapper goes through `withClient` in
`src/adapter/enpoi-admin.ts`. A missing/older Host endpoint surfaces as
`not available from this Host: …` in the panel/settings; no local value is
invented and no synthetic prompt is sent.

## 2. Workspace browser

- The browser reads `workspace/list` on mount, and again when the terminal
  regains focus (`useTerminalFocus` + a reload effect in
  `SessionSupervisor.tsx`). The 2-second tick stays a cheap in-memory status
  tick; it is not a re-listing.
- `session/list` identity is preferred over cwd when bucketing a session:
  a Web-created session and a TUI-created session in the same registered
  Workspace land in the same rail row even when their recorded cwd differs
  (symlink/canonicalisation cases). A session whose cwd is not a registered
  Workspace keeps its cwd-derived fallback row.
- Cross-workspace **Recent** from T1 is unchanged.

## 3. Safety

| Action | Confirmation |
|---|---|
| Standing grant revoke | `Revoke standing grant …?` in Host settings › Permissions. |
| Host plugin bundle disable | `Disable Host plugin bundle …?` in Host settings › Plugins. Only when disabling; enabling is immediate. |
| Risky capability disable | Global or per-session disable of `bash/shell/exec/write/edit/apply_patch/task/subagent/tool_groups/computer/browser` asks first, in Host settings › Capabilities. |
| Delete session | Existing session-browser `Ctrl+D` confirmation (captured); no delete without Enter. |
| Preset-locked session | `backends/enpoi/session.ts` converts the Host refusal into a distinct message: “this session has already started, so its preset is locked (current: …); start a new session to switch”. |
| Steer/queue choice | Persisted in `~/.dsh-tui/submit-mode.json` (`src/submitModePrefs.ts`), read on launch and written on `Alt+Q`. |

## 4. Launchers

`try-it/merged-up.sh`, `try-it/real-up.sh`, `try-it/host-merged.mjs` and
`try-it/host-real.mjs` now use
`implementation-20261129/host-tui-src` (instead of `integrated-src`) and run
the TUI from `wt-int` (instead of `wt-main`).

## 5. End-to-end evidence

All captures are plain text from tmux panes at 120×40/80×24/40×12 under
`captures/integrated/`; Web evidence is a headless Chromium (Playwright) client
pointed at the same Host.

| Check | Evidence |
|---|---|
| Preset Tab cycle | `120x40-chips` family / live run: footer `Orchestrator → Sysadmin`, toast `Agent preset switched: sysadmin`. |
| Model / effort | `Alt+M` picker; `←/←` set `medium`, footer `medium`. |
| Plan / attach / steer-queue | Footer `plan`, `files 1`, `queue`; persisted `{"mode":"queue"}`. |
| Workspace grouping (Web + TUI) | TUI `120x40-workspaces.txt` lists `hello from WEB lane` and `hello from TUI lane` under one `workspace` row; Web `120x40-web-sessions.txt` shows the same two under the same Workspace group. |
| Tool-group attach reaches model | Panel attached `peer`; durable journal `tool-groups/change {attached:["peer"]}` (seq 23) in the session log. Settings page attach also flips to `attached`. |
| Capability toggle | Settings › Capabilities toggled `chorus` off (`global off`) and back; API probe shows the write; Web transport reads `unknownTools = deny` after the TUI permissions edit. |
| Files tree/read | `120x40-files-tree-read.txt`: `probe.txt`, preview `hello lane / line2`. |
| Whiteboard | `120x40-whiteboard.txt`: `global · v0 · 0/1500 tokens`, empty-board message (read succeeds). |
| Todos | `120x40-todos.txt`: a `todo_write` turn yields `● verify todo projection` / `○ capture the todo panel` in the todo panel. |
| Usage | `120x40-usage.txt`: `Uncached input 6 · output 266…`, `Total 272 tokens`, `Cost unavailable…`. |
| Permissions edit in Web | TUI set `Unknown tools = deny`; Chromium settings · Permissions shows `deny` pressed (screenshot `web-permissions.png`). |
| Approval | `120x40-approval.txt`: `Awaiting approval · bash`, allow once/always/reject. |
| Stop / Stop-all | `Esc` while a turn ran + one queued message: `Held · kept after the interrupt, not sent automatically` with the queued row retained. |
| Reattach no duplicate | `--resume <id>` paints the transcript once (one occurrence of the user prompt), footer keeps `queue`. |
| 80×24 / 40×12 | `80x24-chat.txt`, `40x12-chat.txt`; composer and status stay readable. |
| Mouse/scroll | SGR wheel sequence scrolls the transcript (screen diff changes). |
| No `p` leak | No stray `p` byte/line in the tmux captures. |
| Real keyless free route | Fresh real profile: `/model` catalog exposes `kilo/...:free`; prompt `Reply with OK only` answered `OK` by `Baidu: ERNIE-5.5-Flash-Preview (free)`. |
| Mock Host API probe | `host-api-probe.txt`: all new endpoints answer with the documented shapes. |

### Gates

Run in `wt-int`: `tsc -p tsconfig.typecheck.json` (0), `npm run compile:src`
(0), and `verify:enpoi-t2`, `verify:boundary`, `verify:i18n`,
`verify:settings`, `verify:agent-capabilities`, `verify:adapter-channel`,
`verify:adapter-effect-class`, `verify:model-mode-workspace-extraction`,
`verify:source-hygiene`, `verify:pointer-events`,
`verify:terminal-size-source`, `verify:manifest-deps`,
`verify:permission-roster` — all exit 0.

## 6. Known gaps / observations

1. `sidebarFiles/tree` rejects a missing `path` (`missing or invalid "path"`)
   even though `HOST-API-ADDITIONS.md` describes it as optional. The TUI
   therefore always sends `path: "."` for the root. The Host doc/implementation
   should be reconciled.
2. `enpoiCapabilities/setCapabilityToggle('tools','bash',false)` returned
   `ok: true` on this Host, despite the documented `PROTECTED_CAPABILITIES`
   refusal. Resolved in the follow-up below: the toggle-protected set now
   includes `bash`, while permission denial of bash stays available.
3. `toolGroups/list` only returns enabled on-demand groups visible to the
   seat; disabled/static definitions no longer appear in the settings page
   (they are still editable nowhere from this view). The settings page says so
   only by showing the live list.
4. Question waterfalls were not exercised: the loopback mock sequence emits a
   tool call (approval), not `ask_user_question`. The question path is unchanged
   from T1/main and the approval waterfall proves the pending-ask pipeline.
5. The mock demo’s first turn issues a `bash` tool call; if a previous test
   disabled the global `bash` toggle, the turn reports `CAPABILITY_DISABLED`.
   Re-enable it from Host settings › Capabilities.
6. `try-it/*-up.sh` with `ENPOI_TUI_KEEP=1` assumes `settings.yaml` still
   exists. The Host imports it to `settings.yaml.imported`; a kept-home re-run
   must restore it (or drop `KEEP`) — a launcher polish item.
7. The launchpad’s first Enter only completes/positions the draft; a second
   Enter submits. Pre-existing, unchanged by this lane.


## 7. Follow-up fixes (2026-11-30)

- **Shell toggle protection.** Root cause: `PROTECTED_CAPABILITIES` is the I15
  infrastructure set and never contained `bash`; both the Remote and the Web
  drawer consulted their own copies of that list, so the disable was accepted.
  Added `TOGGLE_PROTECTED_CAPABILITIES` (`PROTECTED_CAPABILITIES + bash`) used by
  the Remote; a protected disable now throws the typed Remote failure
  `capability/protected` with `{kind,id}`. The Web drawer’s duplicated list is
  aligned (it does not expose core tools such as `bash` as toggle rows today,
  so that path was already unreachable for this id). Permission-level denial of
  bash is untouched, so I15/B1 still hold.
- **sidebarFiles/tree optional path.** Root cause: the handler called
  `requireWorkspacePath`, so an absent path was a 400. `tree` now defaults to
  the Session workspace root and keeps the containment check. Route errors map
  by status to `fs/not-found` (404), `fs/forbidden` (403), `fs/conflict` (409),
  else `gateway/bad-request`.
- **toolGroups/list visibility.** The Remote listed only enabled on-demand
  groups. It now returns every seat-visible group with `enabled`/`mode`,
  including disabled and static rows; settings/panel render them greyed and
  refuse attach for non-attachable rows. The model-facing `tool_groups` action
  keeps its old filter.
- **try-it KEEP.** A kept home has its `settings.yaml` consumed into
  `settings.yaml.imported`; both launchers now restore it and skip the profile
  rewrite when `ENPOI_TUI_KEEP=1`. They also delete a stale `web-url.json`
  before waiting for the new Host, and `host-merged.mjs` repoints any previous
  loopback mock URL at the new mock port.
- **Launchpad Enter.** Root cause: `onSubmit`/`onNewline` read the
  render-captured `query`/`caret`, so an Enter arriving in the same input batch
  as the last character submitted the old (empty) draft and left the text
  behind. Handlers now read `queryRef`/`caretRef`; a text-then-single-Enter PTY
  run submits directly (captured).
- **ask_user_question.** A mock Host emitting a two-question
  `ask_user_question` call was driven through the integrated TUI: Question 1/2
  → Answer → Question 2/2 → Answer → the model receives `Red` / `alpha` and the
  turn completes. Captures `120x40-question-{1,2,answered}.txt`.

Host gates: `pnpm run typecheck` (5/5), affected profile unit tests (46/46),
profile bundles rebuilt with `build-plugins.sh <host-tui-src>/profile/web`.
`host-tui-src.patch` was regenerated and dry-run applies to `integrated-src`.
