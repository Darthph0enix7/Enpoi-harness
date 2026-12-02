# WAVE 3A — sessions, composer, transcript

Lane: **3A** · branch `enpoi/3a` · worktree `wt-3a` · base `enpoi/integrated`
(`12715e1d`) · Host under test: `implementation-20261129/host-tui-src`
(**no Host source change was needed; `integrated-src` untouched**).

## What landed

### 1. Sessions are discoverable and manageable

* `/sessions` and `/s` open the existing full-screen manager; `/resume`,
  `/home`, `/agentview` still land there. `/new` was already present.
* `Alt+X` (new `sessions` shortcut, remappable in `/settings → Shortcuts`) opens
  the same screen from any chat. Plain `Tab` still cycles presets only on an
  empty composer; `Alt+P` works with a draft and leaves the draft untouched.
* The “broken button” next to the input was the `⌸` (U+2338) glyph. At
  ≥64 columns it is now the word **Sessions**; below that it keeps the legacy
  single-cell glyph because every tested “nicer” single-cell alternative
  (`☰`) is a wide/ambiguous cell in a real terminal and shifted the draft.
* Session rows now expose the Web sidebar actions:
  `Ctrl+A` archive/restore, `Ctrl+F` fork, `Ctrl+Y` copy id, `Ctrl+E` export,
  `Ctrl+K` move, alongside `Ctrl+R` rename and `Ctrl+D` delete.
* Archived sessions get their own cross-workspace **Archived** rail group; the
  group is the only place to restore from. Moving opens a target-workspace
  picker (the durable registry only).
* Rail visibility threshold lowered from 84 to 72 columns, so an 80×24
  terminal shows workspaces **and** sessions. At 40×12 the path bar, helper
  line and extra notice rows collapse so at least one session row stays on
  screen.
* `workspace/list` fallback: older Hosts that only register
  `workspace/follow` now supply the baseline from its first frame instead of
  showing “Workspaces (0)”.

Durable Host calls reused (all already owner-authorized):
`workspace/archiveSession`, `workspace/unarchiveSession`,
`workspace/moveSession`, `session/fork`, plus the authenticated
`GET /api/session.markdown?sessionId=…` route for export (the same Markdown the
Web “copy” action produces).

### 2. Preset identity

* New `src/presetColors.ts`: deterministic 12-colour Enpoi palette from the
  preset id (user-created presets included, no Host metadata needed).
* The accent tints the footer preset chip, the composer border (when the
  session has no explicit `/color`) and the assistant speaker label.
* `Alt+P` switches even while a draft is present; verified draft preserved.

### 3. Transcript

* Assistant replies now carry a speaker label (`● Orchestrator` / preset name)
  coloured by the preset accent, so user / assistant / reasoning / tool cards
  read as distinct roles.
* Reasoning remains dimmed and foldable (`Ctrl+O` / row click); tool calls stay
  collapsible cards with grouped job cards.
* Per-message thumbs (👍/👎) on assistant rows, plus `Alt+G` / `Alt+H` for the
  newest assistant message. The Host in the shipped profile does **not** mount
  `messageFeedback/*` (404), so the TUI keeps the choice optimistically as a
  local-only mark, which the owner explicitly accepted. When a Host does mount
  it, `sessionAdmin.feedbackSet` persists it.

### 4. Attachments / export / plan review

* `/attach <path>` now passes the detected `image/*` media type, so images
  stage as image attachments instead of generic files; chips and the
  `files N` footer work (verified `tiny.png`).
* `/export` writes the Host’s own Markdown snapshot
  (`dsh-session-<id>.md`) on the Enpoi backend; the DSH projection exporter is
  unchanged for other backends.
* The plan-review approve/feedback card was already wired through the
  `plan-review` question intent and needed no change; the Enpoi translator
  already preserves `approve`/`decline`.

## Verification

Artifacts: `captures/wave3a/`.

| Check | Evidence |
|---|---|
| `/sessions`, `/s`, `Alt+X` | `120x40-sessions.txt`; manager opened from all three doors. |
| 120×40 / 80×24 / 40×12 | `120x40-sessions.txt`, `80x24-sessions.txt`, `40x12-sessions.txt`; rail visible at 80, one session row at 40, no crash. |
| Chat composer | `120x40-chat.txt` (`Sessions ❯`), `80x24-chat.txt` (`Sessions ❯`), `40x12-chat.txt` (legacy glyph, composer intact). |
| Preset switch with draft | live run `preserve me` + `Alt+P` → footer `Sysadmin`, draft unchanged, `Current preset Sysadmin` toast. |
| Preset colours | `120x40-chat-colors.ansi` (Sessions label, border, chip share the preset accent). |
| Speaker label + thumbs | `120x40-transcript.txt` / `-colors.ansi`: `● Orchestrator`, 👍/👎 rows. |
| Archive / unarchive | `workspace-archived.json` (`archivedSessionIds` contains the row) then restored to `[]`; Web `web-archived-hidden.txt` vs `web-unarchived-visible.txt`. |
| Fork | TUI showed 2 rows under `agents`; Web `web-fork.txt` shows both. |
| Rename | TUI `Ctrl+R` → `web session alpha renamed`; Web `web-rename.txt` shows the new title. |
| Move | `workspace.json` `movedSessions` records the target workspace; picker in the live run. |
| Copy id | tmux buffer contained the session id after `Ctrl+Y`. |
| Export | `dsh-session-session-cebdc457-….md` written in the session cwd. |
| Journal | `journal-events.txt`: two durable `session/title` events (`web session alpha` fallback → `web session alpha renamed` user). |
| Real free route | real launcher ran the same build against `host-tui-src`; launchpad footer `Baidu: ERNIE-5.5-Flash-Preview (free)`, `/sessions` opened (`120x40-real-launchpad-sessions.txt`). |

### Gates run green

`tsc -p tsconfig.typecheck.json`, emitted `tsc -p tsconfig.json`,
`gen-backend-index`, `gen-settings-json`, `verify:adapter-boundary`,
`verify:adapter-ports`, `verify:channel-ui`, `verify:adapter-effect-class`,
`verify:i18n`, `verify:patch-surface`, `verify:terminal-size-source`,
`verify:agent-capabilities`, `verify:enpoi-t2`, `verify:rewind-edit`,
`scripts/verify-wave3a.ts`.

`node scripts/run-verify-build.mjs` still reports 15 failures. The failures in
surfaces this lane touched were reproduced identically on `wt-int`
(`verify:approval-visibility`, `verify:btw`, `verify:composer-image-tokens`,
`verify:image-preview`, the keymap harness); they are baseline/env failures, not
regressions from this lane. The remaining named suites (`cli`, `oauth`, several
`plugin:*`, `theme-hotswap`, `migrate-sessions`) were not triaged here. The one
gate this lane did break was `verify:rewind-edit` (the new `Sessions` label broke
its `⌸`-only composer anchor); its anchor now accepts the new control and it is
green again. `pnpm compile` itself stops at `build:dsh-std` in a fresh worktree
because the `vendor/dsh-std` submodule is not checked out; the equivalent
compile steps above were run directly and emit a working `lib/types/`.

## Notes / boundaries

* No Host source, no `integrated-src`, no live `~/.dsh` state, no system
  service was modified. All experiments ran under `~/tui-spike-home*`.
* `sessionAdmin` is exposed as a Channel property with a stable projection and
  per-operation effect classes (`listArchived`/`exportMarkdown`/`feedbackList`
  read-only, the rest mutate) so passive-shadow and channel-ui gates stay valid.
* No background processes were left running; the tmux test sessions and the
  mock/real Hosts were stopped.

## Known gaps / observations

* Host profile does not mount `messageFeedback/*`; thumbs are local-only until
  a Host build includes it.
* The legacy `⌸` glyph remains below 64 columns; a single-cell replacement that
  is not wide-ambiguous in real terminals was not found.
* Archived sessions are still openable from the TUI's Archived rail (the Web
  refuses to open archived rows); restore first if strict parity is wanted.
* `workspace/list` returns an empty baseline on the shipped built profile even
  after workspaces are registered; the `workspace/follow` fallback hides that,
  but the unary endpoint should be rebuilt into the profile.
* Fork children inherit the parent title; the Web sidebar therefore shows two
  identical titles (rows are distinct by id/time).
