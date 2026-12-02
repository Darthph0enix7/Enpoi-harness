# T1 — Enpoi TUI composer/input/session-browser parity (phase 1+2)

Branch: `enpoi/t1` (worktree `wt-t1`, based on `enpoi/main` @ `4030b4a1`).

## What landed

### Phase 1 — agent/preset cycle
- Plain **Tab on an empty, idle composer** cycles the session's agent preset
  (Orchestrator → Sysadmin → Creator → user presets, roster order). Completion
  (Tab with `/` or `@`), queue-Tab while working, fullscreen-editor indent and
  Shift+Tab's upstream mode cycle are untouched.
- Dedicated remappable **`presetCycle`** shortcut (default `alt+p`).
- The cycle calls the same Host Remote the Web's `AgentSelect` calls
  (`agentPresets/select` with `{ agentId, agentPreset }`), so a running/started
  session is refused by the Host exactly as in the Web; the refusal reaches the
  user as the channel's existing capability-refusal toast.
- A visible **preset chip** in the composer footer (blue, clickable → `/preset`).
  It reads the Host's `agentPreset` projection (including another surface's
  switch) and the roster display name.

### Phase 2 — composer chips
| Chip / control | Key | Behavior |
|---|---|---|
| Model picker | `alt+m` | Opens the existing `/model` picker (provider/model + chain rows). |
| Effort pill | `alt+e` | Opens the existing `/effort` slider; current level remains in the footer next to the model. |
| Plan mode | `alt+l` (and `/plan`) | Toggles the typed `plan` capability; footer shows `plan`/`plan…`. `/plan` is a typed hidden command so it never shadows DSH's registry `/plan`. |
| Attachments | `alt+a`, `/attach <path>` | Reads the local file, uploads it through the Host `fileUploads/upload` Remote, and sends the receipt as a `file` prompt block (the Web composer path). `/attach` lists staged files, `/attach clear` empties the tray. Footer shows `files N`. |
| Queue vs steer | `alt+q` | Toggles what Enter does while a turn runs: `steer` (inject at next step) or `queue` (after the turn). Tab keeps meaning queue. The footer shows the active placement while working (and while set to queue). |

- Chips yield the footer below 60 columns so 40×12 stays readable; the keys
  still work.
- Plan mode is a new typed session capability (`plan.active/pending/set`)
  backed by `commands/execute` (`/plan`, `/plan off`) and the `plan` projection.
  It is not conflated with backend permission modes, so Shift+Tab keeps its
  upstream meaning.
- Attachments are a new typed session capability (`attachments.stage/list/remove`)
  backed by `fileUploads/upload`; staged receipts ride the next
  `session/prompt` as ordered file blocks and are cleared only after admission.

### Workspaces / session browser
- The session browser (`/resume`, `/home`, `🏠`) keeps its workspace → sessions
  layout and new-session-in-workspace flow.
- It now consumes the **Host workspace ledger** through the existing
  `workspace/follow` Remote baseline (`src/backends/enpoi/workspaces.ts`), so
  workspace ids/titles/order/membership come from the Host rather than only from
  synthesised cwds. When the Host has no ledger (empty) or the read fails, the
  browser falls back to the pre-existing cwd grouping unchanged.
- Added a cross-workspace **Recent** rail row (newest-first sessions across all
  workspaces). Starting a new session from Recent is refused with a prompt to
  pick a workspace first.
- `HOST-API-ADDITIONS.md` was not present at implementation time (checked during
  the lane). The reader is isolated behind `readWorkspaceEntries()` with a
  `TODO(HOST-API-ADDITIONS)` to swap the one-frame stream read for a unary
  endpoint when the Host lane ships one.

## Host calls used (all owner Remote, same as the Web)
- `agentPresets/list`, `agentPresets/select`
- `session/modelCatalog`, `session/selectModel`, `session/modelSelection` projection
- `commands/execute` (`/plan`, `/plan off`)
- `fileUploads/upload`; `session/prompt` with `file` receipt blocks
- `session/prompt` (`mode: queue|steer`)
- `workspace/follow` baseline
- existing `session/list/create`, projections/follow unchanged

## Test evidence

TUI: `wt-t1` compiled with `npm run compile:src`, Node 22.22.2.
Private Host: `~/tui-spike-t1` (loopback mock from `try-it/merged-up.sh` pattern),
no external network, no live `~/.dsh`, no writes to `/data`.

Screens (tmux 3.4):
- `captures/t1/120x40-chat-chips.txt` — model · preset · plan · queue · files · workspace
- `captures/t1/80x24-chat-chips.txt` — all chips fit
- `captures/t1/40x12-chat-chips.txt` — chips yield, app renders at the 40×12 gate
- `captures/t1/120x40-workspaces.txt` — Host workspace title + sessions + Recent
- `captures/t1/120x40-chat.txt`, `80x24-chat.txt`, `40x12-chat.txt`,
  `40x12-workspaces.txt` — earlier captures (layout/rail collapse)
- `captures/t1/journal-evidence.txt` — durable Host journal excerpts

Durable journal checks (real Host session log):
- `agent-preset/selected { agentPreset: "sysadmin" }` from a mid-session Tab cycle.
- `command/run { name: "plan" }` followed by `plan/mode { active: true }`.
- `model/selection { provider: "mocksrv", model: "mock-1", reasoningEffort: "medium" }`
  after the effort pill.
- `user/message` content `[text, file: { name: "t1-attach.txt", bytes: 17 }]`
  after `/attach /tmp/t1-attach.txt` — the Host stored the upload and admitted
  the receipt.

Manual PTY checks: preset Tab/Alt+P, model Alt+M, effort Alt+E, plan Alt+L,
queue Alt+Q, `/attach <path>`, `/home` workspace → sessions → new session,
and 120×40 → 80×24 → 40×12 resize without crash.

## Gates
Run in `wt-t1` after the final compile:

| Gate | Result |
|---|---|
| `tsc -p tsconfig.typecheck.json --noEmit` | pass |
| `npm run compile:src` | pass |
| `verify:channel-ui` | pass |
| `verify:agent-capabilities` | pass (67 checks) |
| `verify:settings` | pass (85 settings) |
| `verify:i18n` | pass (2260 entries) |
| `verify:boundary` | pass (883 files) |
| `verify:adapter-channel` | pass |
| `verify:adapter-effect-class` | pass |
| `verify:model-mode-workspace-extraction` | pass |

`verify:shift-tab-mode.mjs` is not runnable in this fork: it imports
`lib/types/backends/claude/controls.js`, and this fork has no `claude` backend
(the same script fails on unmodified `wt-main`). Pre-existing, unrelated to T1.

## Commits
```
2cf295f0 feat(tui): workspace browser uses Host ledger and adds cross-workspace Recent
34e94bc1 feat(tui): composer preset cycle, plan/model/effort/attach/queue chips
a1b62d9f feat(enpoi): typed plan, attachments and workspace capabilities
```

## Notes / follow-ups
- Host-API-ADDITIONS: replace `workspace/follow` baseline with the lane's unary
  workspace list when it lands; no other wiring changes.
- Image paste/drag is not wired; `/attach path` covers file uploads now. An
  image-specific path would use `uploadImage`/`image` prompt parts.
- Preset refusal text is the Host's own (via `capability-failed`); a dedicated
  localized “session locked” notice would be a small polish item.
- Recent rail row is hidden when the rail itself collapses below its 84-column
  threshold, matching the existing responsive behavior.
