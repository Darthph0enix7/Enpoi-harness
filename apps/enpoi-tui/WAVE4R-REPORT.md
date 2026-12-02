# WAVE 4R — shell, resize, transcript, input, keys, sessions

Branch `enpoi/4r` · worktree `wt-4r` · base `enpoi/wave3` (`34bb6b73`,
which contains `96d13152`) · Host `implementation-20261129/host-tui-src`
(unchanged; no Host patch needed).

All runs used the mock launcher (`try-it/merged-up.sh` shape pointed at this
worktree) or direct Node against the test Host. Nothing was run against a live
`~/.dsh`/system service; every test Host/TUI/tmux session was stopped.

## Root causes and fixes

### 1. Size gate returned to the launchpad

**Root cause:** `MinSizeGate` rendered the notice *instead of* `children`.
Crossing below 40×12 therefore unmounted the whole Chat/AlternateScreen tree.
Growing back remounted Chat with fresh local state (`launchpadOpen` starts
true), while the channel still targeted the old session — hence "launchpad but
input goes to the session".

**Fix:** the subtree now stays mounted. The notice is an `opaque`
`position="absolute"` overlay; only the notice paints over it. The wrapper only
forces a terminal-height box while the notice is up, so inline mode keeps its
content-height frame when the terminal is usable. Exact session state
(transcript/scroll/draft/focus) survives any resize cycle.

### 2. History re-animated after resize / reattach

**Root cause:** reveal cursors were keyed by a per-React-root id. The size-gate
remount created a new keyspace, so rows that still carried the live-only
`fresh` claim looked new and typewrote again. Replayed history itself was
already stamped `fresh: false` by the projector.

**Fix:** the reveal keyspace is now the **session + binding generation**
(`chat:<agentId>:bn`), not the mount. A remount of the same conversation reuses
the completed/caught-up cursors; a session switch/rebind gets a fresh keyspace
and releases the old one. History reads without `active` still paint full and
register a caught-up cursor, so only genuinely live deltas stream.

### 3. `/mouse off` leaked the wheel into terminal scrollback

**Root causes:** (a) the alt-screen component's enter/exit effect depended on
the mouse flag, so flipping capture exited and re-entered DEC 1049; (b) no
alternate-scroll mode was enabled, so a non-capturing wheel belonged to the
terminal, not the app.

**Fix:** alt-buffer ownership and mouse modes are now separate effects. The
buffer is entered once for the subtree's lifetime; `/mouse off` only swaps
`ENABLE/DISABLE_MOUSE_TRACKING` for **DECSET 1007** (`ENABLE_ALT_SCROLL`). A
live preference subscription updates the wrapper without a remount. The wheel
arrives as Up/Down; Chat routes those to the transcript while the composer is
empty or transcript scroll focus is active (`Esc` returns focus, typing takes
it back). `Ctrl+↑`/`Ctrl+↓` remain prompt history when capture is off. The
renderer's health/reassert paths and both exit funnels re-assert/disable 1007,
and 1007 is reset unconditionally on exit.

Raw-PTY evidence (`captures/wave4r/mouse-raw-summary.txt`): exactly one
`?1049h`/`?1049l` pair; `/mouse off` produces `?1007h` with no 1049 toggle;
final cleanup writes `?1007l` before returning to the shell.

### 4. Click vs Ctrl+O expanded to different levels

**Root cause:** click wrote per-row `expandedRows` while Ctrl+O wrote the global
`expanded`; assistant metadata was gated on `expanded` only, so a click expanded
the body but never the details row.

**Fix:** one expansion model: click and `Ctrl+O` both reach the same expanded
level (full text/args/result); assistant metadata is shown for either. The
hint text now reads `(click/<key>)`, and Help says `Ctrl+O expand / verbose`.
The details level is the metadata row (message time + the model that produced
that message) plus the full tool body.

### 5. Metadata showed the current model on old messages

**Root cause:** `MessageMetadata` received the session's current `model` and
the row carried no model/preset identity.

**Fix:** `ChatRow` now has `model` and `preset`, written when the assistant row
opens/settles from the durable `request.header`/`assistant.message` and
`agent-preset/selected` stream (`eventModel` is restored per request during
replay). The transcript resolves each row's own preset label/colour and its own
model; an absent record renders time only — never the current selection.
Timestamps already came from the row's event time. Verified by switching
Orchestrator→Sysadmin after a turn: the old row still says Orchestrator, and
expanded metadata shows `02:14 AM · mock-1`.

### 6. Feedback UI removed

Removed the 👍/👎 row and its optimistic Host feedback mirror from Chat,
MessageList, keymap (`Alt+G`/`Alt+H`), settings shortcut definitions, and the
now-dead i18n strings. The backend capability remains available to other
surfaces; the TUI no longer renders or binds it.

### 7. Repeated Esc entered rewind and stranded the composer

**Root cause:** `PromptInput` treated a second empty-composer Esc as a rewind
gesture (and opened the picker even when the kernel refused it).

**Fix:** Esc on an empty composer is now a no-op. Esc chain is: overlay →
scroll focus/search → stop a running turn → nothing. Rewind is explicit only:
`Ctrl+Shift+R` (new remappable action) or `/rewind`, and it still refuses
cleanly when the kernel lacks rewind. Composer focus never leaves Chat; typing
after the Esc sequence was verified.

### 8. `/` opened transcript search instead of a command

**Root cause:** the `/` branch in Chat's global handler opened search whenever
`expanded` (Ctrl+O transcript mode) was on. Ctrl+O was therefore an implicit
"transcript owns `/`" mode, which is what Adam hit after expanding.

**Fix:** bare `/` always belongs to the composer and opens slash-command
completion. Transcript search is explicit (`Ctrl+F`, remappable) and has its
own mode for n/N; its bar and the mode both close on Esc, which clears the
highlight and hands the keyboard back to the composer.

### 9. Session manager archived semantics

The archived rail/list now computes `archivedContext` and shows context-correct
footer hints: `Ctrl+A restore · Ctrl+D delete` (plus fork/copy/back), while
live rows keep `Ctrl+A archive · Ctrl+D delete`. The rail hint on Archived says
"Enter archived list". Enter on an archived row explains that Ctrl+A restores
it first. Delete is now named in the footer (it was previously undiscoverable).

### 10. Preset switching

Kept `Alt+P`; added **`Ctrl+Shift+P`** as the more familiar cycle (`Ctrl+P` is
already the loaded-context panel). Conflict checked against the fixed and
customizable combo sets. The composer chip still shows the preset name and now
renders the effective shortcut hint (`Alt+P, Ctrl+Shift+P`) at ≥78 columns.

## Verification

Environment: tmux PTYs at 120×40, 80×24 and 40×12; `TERM=xterm-256color`
(Apple_Terminal/iTerm were emulated by the same key/mouse byte paths — no
Terminal.app-only behaviour is used by the fixes). Captures under
`captures/wave4r/`.

| Scenario | Result |
|---|---|
| Session → resize 30×10 (notice) → 120×40 | Same transcript/session restored, not launchpad |
| 40×12 direct resize | Session frame preserved, composer usable |
| Resize 120→30→80→120 **mid-stream** | Stream continued, final reply complete, no remount/replay |
| Session open from `/sessions` | History painted complete within the first observed frame (100 ms poll), no typewriter |
| `--resume session-…` cold reattach | Full transcript/answer painted; no re-animation |
| `/mouse off` raw PTY | 1×1049h/1049l; 1007h after toggle; no alt-buffer churn; 1007l on exit |
| `/mouse off` keyboard | ↑ scrolls transcript, Ctrl+↑ recalls prompt history, Esc returns focus |
| Esc ×4 on empty composer | No rewind, no stranded input; typing works |
| `Ctrl+Shift+R` | Explicit rewind picker / clean "not supported" notice, draft kept |
| `/` after Ctrl+O transcript mode | Opens command completion (not search) |
| `Ctrl+F` search then Esc | Search bar closes, composer accepts text |
| Click vs Ctrl+O | Same expanded level; metadata row on either |
| Preset switch after a turn | Old assistant row keeps its preset label; metadata keeps `mock-1` |
| Session manager archive/restore/Enter | Footer says restore/delete, Enter explains, Ctrl+A restores |
| `Ctrl+Shift+P` | Cycles presets; chip shows the binding |

### Gates

- `tsc -p tsconfig.typecheck.json`: 0.
- Emitted build (`tsc -p tsconfig.json`, settings.json regeneration): 0.
- `verify:i18n`, `verify:settings`, `verify:rewind-edit`,
  `verify:terminal-size-source`, `verify:wheel-selection`,
  `verify:pointer-events`, `verify:chat-overlay`, `verify:history-search`,
  `verify:thinking-preview`, `verify:renderer-primitives`,
  `verify:composer-draft-handoff`, `verify:session-reset`: green.
- `verify:session-supervisor`: same 4 baseline failures as `enpoi/wave3`
  (registered-directory history label, removal acknowledgement, 120-col notice,
  DSH Tab hint). No new failure.
- `verify:build`: **13/101 failed**, exactly the Wave-3 baseline list:
  `cli`, `oauth`, `plugin-grants`, `plugin-feed`, `plugin-lifecycle`,
  `theme-hotswap`, `initial-prompt`, `image-preview`, `composer-image-tokens`,
  `approval-visibility`, `channel-ui`, `migrate-sessions`, `btw`.

`verify:rewind-edit` was updated to the new contract: it now asserts double-Esc
does **not** open rewind and uses `/rewind` for the explicit scenarios.

## Boundaries / observations

- No `host-tui-src` edit; `host-tui-src.patch` was not regenerated.
- No live/system changes; no test process left running.
- Catalog ids from the Host are `session-<uuid>`; `--resume` needs that full id
  (the in-app browser already passes it). Using the bare uuid looks like
  "session not found" — an easy operator mistake, not a TUI regression.
- `Ctrl+P` was not reused because it is the loaded-context panel; `Ctrl+Shift+P`
  is free in both the fixed and customizable sets.
- With capture off, ↑/↓ are arrow keys from alternate-scroll and therefore
  cannot be distinguished from the physical keys. The chosen rule keeps prompt
  history on `Ctrl+↑`/`Ctrl+↓` (and `Ctrl+R`) while the composer is empty.
