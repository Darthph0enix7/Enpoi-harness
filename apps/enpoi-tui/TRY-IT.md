# TRY IT — merged ENPOI Harness (offline mock, one command)

Everything runs as you, writes only under `$HOME/tui-spike-home`, and calls no
external provider. `/data` is read-only. The launchers run the Host from
`implementation-20261129/host-tui-src` and the merged Wave-6 TUI from
`tui-fork-spike/wt-w6`.

## Web UI next to the TUI

Every launcher prints and writes the loopback **and** Tailscale/MagicDNS URLs
(`http://100.122.163.25:3190/…` for real, `:3191` for mock, and
`http://serverlocal:<port>/…`) to `~/tui-spike-home*/WEB-URL.txt` (mode
`0600`). Open one from the Mac beside the terminal to confirm a toggle in one
surface shows in the other; `/web` repeats them inside the TUI.

## Fixtures (both launchers)

The workspace is a real small project (`try-it/demo-workspace`: README,
package.json, src/, tests/, data/) so `/files`, the child session and the
Files download have data. Two loopback MCP servers (`demo-alpha` with
echo/ping/sum, `demo-beta` with upper/reverse) are added to the Host catalog,
so `/settings mcp` lists each server plus each tool. Prompt
`spawn a subagent and report` delegates a child that really calls `read`;
its Output/Tools/Transcript pages come from the child's Host journal.

## One command (root wrappers run the current build)

Use the stable root paths (they `exec` the wt-w6 launchers, so a stale
worktree cannot be launched by habit):

```fish
bash /data/enpoi-merge-20261127/work/tui-fork-spike/try-it/merged-up.sh
bash /data/enpoi-merge-20261127/work/tui-fork-spike/try-it/real-up.sh
```

Both print `TUI build: <branch> <commit> (<path>)` before the TUI. The TUI also
shows the same stamp in the footer corner, `/version` prints it, and the
launcher **refuses to start** when any file under `src/` is newer than
`lib/types/index.js` — rebuild with:

```fish
cd /data/enpoi-merge-20261127/work/tui-fork-spike/wt-w6 && npm run compile:src
```

### Web over Tailscale

The Host still binds loopback, but the launchers now publish it on the tailnet
with a fixed port and Host trust:

| Launcher | Port | Tailscale URL | MagicDNS URL |
|---|---|---|---|
| `real-up.sh` | 3190 / HTTPS **8444** | `http://100.122.163.25:3190/` | `http://serverlocal:3190/` |
| `merged-up.sh` | 3191 / HTTPS **8445** | `http://100.122.163.25:3191/` | `http://serverlocal:3191/` |

`ENPOI_TRYIT_HTTPS_PORT` is per launcher (real 8444, mock 8445). Any other
`ENPOI_TRYIT_PORT` must name the HTTPS port explicitly; the Host launcher
refuses to start rather than silently taking 8444.

They start `socat TCP-LISTEN:<port>,bind=100.122.163.25,fork,reuseaddr` in the
Host launcher's process group (cleanup kills it), pass
`--trusted-host 100.122.163.25:<port> --trusted-host serverlocal:<port>` to the
Host, and write **all three** URLs (Tailscale, MagicDNS, loopback) with the
launch token to `~/tui-spike-home*/WEB-URL.txt` (0600). The same URLs are
printed in the persistent start banner and by the in-TUI `/web` command; the
banner is repeated because the alt screen hides scrollback.

The launch token is **not single-use**: each tokenized request mints a fresh
browser cookie (verified twice). If a URL is lost or the browser cookie was
cleared, reprint the token URL for the running Host:

```fish
bash /data/enpoi-merge-20261127/work/tui-fork-spike/try-it/web-url.sh real
bash /data/enpoi-merge-20261127/work/tui-fork-spike/try-it/web-url.sh mock
```

### Side panel

`Ctrl+B` opens/focuses the side panel **from the chat screen** (it is not a
launchpad surface); `/panel` works too. `←/→` or `[`/`]` switch panels, `Esc`
returns to chat, `z` zooms. Both the start banner and `/help` name the key.

```fish
bash /data/enpoi-merge-20261127/work/tui-fork-spike/wt-w6/try-it/merged-up.sh
```

It creates a fresh `0700` `~/tui-spike-home`, copies the shipped Enpoi
`profile/web` there (its `node_modules` stays a read-only link), writes a
loopback mock-provider `settings.yaml`, starts the built Enpoi Host (Node 24)
and the mock, then runs the integrated TUI — `wt-w6/bin/dsh-tui.js` on Node
22 — attached to that Host. The Host's output goes to
`~/tui-spike-home/host.log`; the TUI owns the terminal. `/quit` leaves the TUI;
`Ctrl+C` stops the Host and mock. `ENPOI_TUI_KEEP=1` keeps an existing
`~/tui-spike-home` instead of recreating it.

## Multi-terminal (owner + attach)

The **first** launcher owns the Host. Run the same command in another tmux
window/terminal and it attaches a second TUI client instead of starting a
second Host:

```fish
bash /data/enpoi-merge-20261127/work/tui-fork-spike/try-it/real-up.sh   # owner
bash /data/enpoi-merge-20261127/work/tui-fork-spike/try-it/real-up.sh   # attaches
bash /data/enpoi-merge-20261127/work/tui-fork-spike/try-it/attach.sh real
```

The owner lock is pid-stamped and self-heals a dead owner. Quitting/killing an
attached TUI leaves the Host and the other clients alone; stopping the owner
prints that it is stopping the Host and takes every attached client down with
it. `ENPOI_TRYIT_RT` isolates the runtime directory for a lane.

## Providers, feedback and updates

- `/provider` and `/providers` open Host → **Providers** and the Add-provider
  dialog directly (no DSH profile wizard). `/model` ends with
  **`+ Add provider…`**; when the catalogue is empty the picker says
  `No usable providers — type /provider to add one`.
- The try-it launchers keep `/feedback` mounted but point `feedback-submit` at
  a **loopback** collector (`~/tui-spike-home*/feedback-received.jsonl`).
  Set `ENPOI_TRYIT_REAL_FEEDBACK=1` only to exercise the shipped collector.
- The mock launcher serves a loopback update feed, so the footer shows the
  `↑ Upd` / `Update <version>` badge and `/update` opens the release screen.
  At 40 columns the badge shortens to `↑ Upd` so it fits beside `▸ Ctrl+B`.
- Approvals are Host waterfalls: several TUI clients and Web tabs on one
  session all show the same card; answering in one removes it everywhere and
  the tool executes once.

## Cheat sheet (copy, panels, pickers)

| Key | Action |
|---|---|
| `Alt+Y` | copy the last reply (OSC 52 / tmux buffer / native tool) |
| `Shift+↑` then `c` / `b` / `s` | message selection: copy message / fenced code / plain-text select |
| `/select [last\|code\|<n>]`, `Alt+N` | plain-text native-select mode; `Esc` returns (mouse capture released) |
| `Ctrl+B` | smart side panel toggle (also the clickable `▸ Ctrl+B` tab at the right edge; below the split threshold it opens the drawer) |
| `/provider`, `/providers` | Host Providers page with the Add dialog |
| `Space` / `Enter` / `←/→` | `/model`: expand-collapse group / select group / reasoning effort |
| `Alt+H` | reveal Web-hidden models in `/model` for this open |
| `Ctrl+V` / `Alt+V` | paste clipboard |
| `Ctrl+O`, `Ctrl+T`, `Ctrl+F`, `PgUp/PgDn` | verbose rows, trajectory, transcript search, scroll |

Native selection while mouse capture is on: **Option/⌥ + drag** in iTerm2,
WezTerm, kitty, Ghostty and most terminals; **Fn + drag** in Apple Terminal
(or View → Allow Mouse Reporting, ⌘R). Apple Terminal has no OSC 52, so a copy
goes to the tmux buffer and says so; `/select` is the reliable native route.

## Real providers (optional, network for the free route only)

```fish
bash /data/enpoi-merge-20261127/work/tui-fork-spike/wt-w6/try-it/real-up.sh
```

Same flow, state under `~/tui-spike-home-real`, **without** the mock override.
The Host's first-run seed writes the shipped keyless **Kilo Gateway** route and
the dynamic `free` group, so `/model` lists the real free models (Particle,
Reflection, Baidu ERNIE-5.5-Flash-Preview, NVIDIA Nemotron, LiquidAI, …).
Nothing is copied from a live `~/.dsh`; the only network paths are the Kilo
catalogue read and the model call. A short prompt replies through that route
(verified: `Baidu: ERNIE-5.5-Flash-Preview (free)` answered `OK`). If the
gateway is rate-limited/unavailable, the TUI shows the error and the free group
may be empty; the seeded model remains selectable.

## Drive the mock demo

1. Type `run a background job and report` and press **Enter**.
2. A `Bash` card appears and an approval panel asks for the sandbox:
   - `1` allow once · `2` allow always · `3` reject (or **Esc**).
3. The background job registers, the reply streams as markdown (heading, `sh`
   code block, list, table), and the job row settles.
4. `/model` — picker with the provider row and the dynamic **Free** group
   (`Free / Lane Mock 1`); the effort strip is beside it.
5. `/effort`, `/preset`, `/jobs`, `/agents`, `/context` as in the help menu.
6. **Esc** (Stop) aborts the current turn and keeps the queue; **Esc with a
   queued/steered message** is Stop-all and parks the queue.
7. `/usage` prints the Host-recorded token buckets; cost is explicitly
   unavailable (the Host exposes no pricing source).
8. `/whiteboard` opens the read-only resolved board (global → project →
   parent → session). `/files` browses `sidebarFiles/tree|read`; `/toolgroups`
   attaches/detaches an on-demand group on the running session (a durable
   `tool-groups/change` event reaches the next turn).
9. `/settings capabilities` uses the Host `capabilityToggles` endpoint;
   disabling a risky capability asks for confirmation. Grants and Host plugin
   bundles also confirm before revoke/disable. `/settings tool-groups` lists
   the seat-filtered groups and attaches them. `/home` groups Web- and
   TUI-created sessions by the Host Workspace identity and refreshes when the
   terminal regains focus.
10. The preset chip/Tab cycle reports a distinct “preset is locked” message on
    a started session; the steer/queue choice is persisted in
    `~/.dsh-tui/submit-mode.json`.

## Wave 4 test checklist (Adam's report as the script)

Run in tmux at **120×40, 80×24 and 40×12**, with both launchers and once with
`TERM_PROGRAM=Apple_Terminal`. Tick each line in a fresh `~/tui-spike-home*`.

- [ ] Resize mid-stream → restore: same session/transcript, no launchpad, no replay.
- [ ] Reopen `/model` or `--resume`: transcript already complete, no re-animation.
- [ ] Size gate (`30×10`): notice covers the app; keys do not reach the hidden
      session; draft/transcript kept; quit still works; resize back restores.
- [ ] `/mouse off`: wheel/↑ scrolls the transcript (`1007`), scrollback stays
      clean; `/mouse on` restores.
- [ ] `Ctrl+O` and a click expand a row to the same level; metadata row shows
      that message's own model/time; no 👍/👎 row, no `Alt+G/H`.
- [ ] Esc ×5 on an empty composer leaves a usable composer (no rewind).
- [ ] `/` opens slash commands after scrolling/expanding; `Ctrl+F` + Esc search
      closes cleanly.
- [ ] Session manager: archive/restore/delete hints, archived Enter explains
      restore, `Ctrl+A` restores.
- [ ] `Alt+P` and `Ctrl+Shift+P` cycle presets with the draft preserved; old
      assistant rows keep their preset and model metadata.
- [ ] `/model` search filters providers/groups/models; Free is collapsed and
      selecting it writes `chain:free` (journal); expand then pick a member
      writes a bare route.
- [ ] Add a provider with a protocol preset, base URL, masked key and discovery
      test; edit name/protocol; `t` probes; `d` removes; it appears in Web.
- [ ] Export/save dialog: readable surface (no cyan), `↑/↓` highlight,
      `Tab/→`/Enter accept, Enter without highlight saves, Esc×2 cancels.
- [ ] Subagent detail: Output/Tools/Transcript show the child's real journal;
      ←/→ or Tab page the inner tabs, `[`/`]` switch panels, Esc walks back one
      level at a time. Finished child row is `completed`, not stuck `running`.
- [ ] `/settings mcp`: both servers with status/tools; per-server `x` and
      per-tool Enter toggles; `/settings capabilities` lists roles, Oracle/
      Keeper and councils with toggles.
- [ ] `/files` lists the demo workspace and opens/previews real files.
- [ ] Root `try-it/real-up.sh` runs the wt-w6 build: footer/`/version` show
      `enpoi/wave4 <commit>`; a stale `src` refuses to launch.
- [ ] Launchers print the build and Web URLs and write Tailscale+MagicDNS+
      loopback lines to `WEB-URL.txt`; `/web` repeats them.
- [ ] From the Mac: `http://100.122.163.25:3190/?token=…` (real) and
      `http://serverlocal:3190/` load the Web; `/web-url.sh` reprints the URL.
- [ ] `Ctrl+B` opens the side panel from chat; `[`/`]` switch, `Esc` returns.
- [ ] Gates: typecheck/compile + the Wave-4 scripts green; only the documented
      baseline failures remain.

Closing the TUI only detaches — the Host keeps working.

## Mouse, copy and scrolling

Mouse capture is **on by default everywhere, SSH included**, so the wheel
scrolls the transcript and clicks/hover work. Capture takes the terminal's
native drag-select, so:

- **Drag in the transcript** uses the app's own highlight and copies on
  release (OSC 52 / tmux buffer / native utility).
- **Native selection while capture is on** uses a terminal-specific modifier:
  **Option/⌥ + drag** in iTerm2, WezTerm, kitty, Ghostty and most terminals;
  **Fn + drag** in Apple Terminal (or View → Allow Mouse Reporting, ⌘R).
  Shift+drag is *not* universal: iTerm2 uses Shift to extend a selection, not
  to bypass mouse reporting.
- **Apple Terminal has no OSC 52**: a copy lands in the tmux buffer (paste
  with `prefix+]`) and the toast says the system clipboard is unavailable.
  `/select` drops mouse capture and shows one message as plain text so the
  terminal's own copy works; Esc returns.
- Keyboard copy: `Alt+Y` copies the last reply; `Shift+↑` message selection
  (`c` copy message, `b` copy its fenced code, `s` native-select). `/select
  [last|code|<n>]` opens native-select directly.
- `/mouse off` releases capture (persisted in `~/.dsh-tui/mouse.json`) and
  switches the alternate screen to **alternate-scroll (DECSET 1007)**: the
  wheel arrives as Up/Down and scrolls the transcript, so the terminal's own
  scrollback never shows stale partial frames. It does **not** leave the
  alternate screen. With capture off, ↑/↓ scroll while the composer is empty
  (or transcript scroll focus is active); **Ctrl+↑ / Ctrl+↓** keep prompt
  history, and **Esc** returns focus to the composer. `/mouse on` restores
  capture and prompt-history arrows.

Keyboard scrolling works without a mouse (fullscreen):

| Key | Action |
|---|---|
| `PgUp` / `PgDn` | page the transcript one viewport (keeps one row of context) |
| `Home` | jump to the transcript top (when already scrolled) |
| `End` | jump to the bottom |
| wheel | scroll 3 lines |
| `↑` / `↓` | **prompt history** with capture on; with `/mouse off` they scroll the transcript (Ctrl+↑ history) |
| `Shift+↑` | enter transcript selection mode (not scroll) |
| `Ctrl+F` | search the transcript (Esc closes and returns focus to the composer) |

In inline (non-fullscreen) mode the terminal's own scrollback owns
`PgUp/PgDn/Home/End`; the app does not steal them. `/help` lists the same keys
(`PgUp/PgDn page · Home/End transcript top/bottom · wheel scrolls` and
`Option/⌥ (Fn in Terminal.app)+drag native select · /select plain text · /mouse off releases capture`).

## Session browser — `/resume`

`/resume` (also `/home`, `/agentview`) opens the session screen. It lists
**every previous session of the bound backend across all workspaces**, not just
the latest: the left rail has one row per workspace/cwd (the current one plus
others, including unregistered cwds), the right pane lists that workspace's
sessions (newest first) with title, age, model and status. The current session
is listed and marked; blank logs (no conversation yet) and a session's own fork
ancestors are hidden.

Exact usage:

- `↑/↓` move in the active pane; `←/→` switch rail ↔ list; `Enter` opens the
  highlighted session (or the `+ New session` row).
- Type to filter by title, cwd, branch or model.
- `Ctrl+A` archive / **restore** the focused row, `Ctrl+D` delete, `Ctrl+F`
  fork, `Ctrl+Y` copy id, `Ctrl+E` export, `Ctrl+K` move, `Ctrl+R` rename,
  `Esc` back. The footer says **archive** on live rows and **restore** on
  archived rows; Enter on an archived row explains that it must be restored
  first.
- Opening a row switches this terminal to that session; it does not stop the
  one you left (the Host owns both).

## Reattach (no duplicate prompt)

`/resume` and open the session, or relaunch with `--resume`:

```fish
set -gx DSH_HOME $HOME/tui-spike-home/dsh-home
set -gx HOME $HOME/tui-spike-home/home
~/.local/share/nvm/v22.22.2/bin/node \
  /data/enpoi-merge-20261127/work/tui-fork-spike/wt-w6/bin/dsh-tui.js \
  --resume <session-id>
```

The durable transcript is painted once; no prompt is re-sent. The integrated
lane’s PTY captures and API probe are in `wt-int/captures/integrated/`, with the
full write-up in `wt-int/INTEGRATED-REPORT.md`.

## Wave 3 feature tour

`wt-w6` (branch `enpoi/wave4`) merges Wave 4R/4P/4S. All launchers here point
at it; the Host is still `implementation-20261129/host-tui-src`.

### Sessions and transcripts (3A)
- `/sessions`, `/s`, `/resume`, `Alt+X`: workspace rail → sessions, Recent,
  Archived, search, status/time. Row actions: `Ctrl+A` archive/restore,
  `Ctrl+F` fork (title becomes `… (1)`), `Ctrl+Y` copy id, `Ctrl+E` export,
  `Ctrl+K` move, `Ctrl+R` rename, `Ctrl+D` delete. Archived rows refuse to
  open until restored.
- Composer: **Sessions** button, `Alt+P` / `Ctrl+Shift+P` preset cycle with a
  draft preserved, deterministic per-preset colors in chip/border/speaker
  label. `/attach <path>` (images detected), `/export`.
- Transcript: per-message preset speaker labels, collapsible thinking and tool
  cards (`Ctrl+O` and click give the same expanded level), grouped job cards.
  The Wave-4R lane removed the 👍/👎 feedback UI and `Alt+G`/`Alt+H`.

### Models, permissions, settings (3B)
- `/settings fleet`: per-seat routes; Enter route picker, `x` clear, `s`
  show/hide seat, `e` persona, `R` retire, `p` favorite, `h` hide.
- `/settings providers`: configured/active/key state; `a` adds a route with
  the Web's protocol presets, base URL, masked key and a discovery test before
  save; `n` name, `p` protocol, `b` base URL, `m` add model, `k`/`u` key,
  `t` probe, `d` remove. Typing in the name editor replaces the selected
  prefill.
- `/model`: **model groups are collapsed** to one selectable head
  (`chain:<id>`) and expand with `→`/`Space`; members are explicit picks.
  Type-to-filter searches providers, groups and models fuzzily and highlights
  matches. `Ctrl+F` favorites. `/settings model-groups`: `a/l/e/d/x` group
  editing. Provider listings are isolated per route with a 10s timeout, so one
  hung provider cannot stall the picker.
- Subagent-origin child sessions open **read-only** (the Host refuses child
  prompts); open the parent to continue work.
- `/settings mode` (also `Alt+O`, and the footer mode chip): this session vs
  new-session default; `/permission <preset>` switches the live session.
- `/settings presets`: Web-authored user presets; `a` clone, `e` edit, `d`
  delete, `x` composition. Now served by the owner
  `agentPresetAuthoring/*` Remote (loopback route remains the fallback).
- `/settings general|orchestration`: Host theme preference, Skin Center note,
  every orchestration parameter group with reset.

### Panels (3C)
- `/files`: tree, preview with syntax highlight, `e` edit via `$EDITOR` and
  Host `sidebarFiles/write`, `c` copy path, `d` save to `~/Downloads`
  (`$XDG_DOWNLOAD_DIR` honored), `r` reload.
- `/panel watchtower`: keeper brief/decisions/files; `r` refresh.
- `/panel debug`: execution/digest, request snapshot, system health, incidents;
  `g` copies a debug report.
- `/panel capabilities`: grouped tools/skills/MCP with session overrides vs
  new-session defaults (`s` reset, `t` scope, space/Enter toggle). The Fleet
  side panel is a per-role assignment summary; Enter/o opens `/settings fleet`.
- `/settings mcp`: per-server status/tools plus per-server (`x`) and per-tool
  (`Enter`) toggles. `/settings capabilities` also lists sub-agent roles,
  Oracle/Keeper supervision and councils.
- Existing jobs/agents/trajectory/resize/zoom panels remain. Below the split
  threshold (93 cols) the panel shows an explicit "needs a wider terminal"
  notice; chat stays usable.

## Client-side writes always ask where

Nothing is written to a default path. Every export/download/debug save opens the
same **Save location** dialog:

- Pre-filled with the last confirmed path for that kind of save; another kind
  reuses its folder but starts with the new file's name.
- `↑/↓` **highlight** a suggestion without editing the field; `Tab`/`→` accept
  it into Folder (trailing `/`, deeper completions continue). `Tab` cycles
  Folder → File → Save. Enter on a highlighted suggestion accepts it (does not
  save); Enter with no highlight or on Save commits. `Esc` closes suggestions,
  a second `Esc` cancels. Suggestions and live directory matches both work;
  `~`, `$VARS`/`%VARS%` and Windows drive/UNC/backslash paths work; relative
  paths resolve against HOME.
- Saving asks to create a missing folder, then to overwrite an existing file.
  The last path and 8 recent folders live in `~/.dsh-tui/save-location.json`.
- Also used by `/export`, session-list `Ctrl+E`, `/init` (AGENTS.md), Files `d`
  and Debug `s`.
- Suggestions: last used, recent folders, current session workspace (only for a
  loopback Host on this machine), Downloads (XDG/user-dirs on Linux,
  `~/Downloads` on macOS, `%USERPROFILE%\Downloads` on Windows), Desktop,
  Documents, home. Works at 40x12.

## Keybinding cheat sheet

| Key | Action |
|---|---|
| `Alt+X` | session manager |
| `Alt+P` / `Ctrl+Shift+P` | cycle agent preset (works with a draft) |
| `Alt+M` / `Alt+E` | model picker / effort slider |
| `Alt+L` / `Alt+O` / `Alt+Q` | plan mode / permission mode / steer-queue |
| `Alt+A` | attach a path (`/attach`) |
| `Ctrl+O` | expand transcript / thinking / tool details (same level as a click) |
| `Ctrl+F` | search the transcript (Esc closes, composer regains focus) |
| `Ctrl+Shift+R` | rewind picker (explicit; no repeated-Esc gesture) |
| `Ctrl+R` / `Ctrl+D` | session rename / delete (session list) |
| `Ctrl+A` / `Ctrl+D` / `Ctrl+F` / `Ctrl+Y` / `Ctrl+E` / `Ctrl+K` | archive/restore / delete / fork / copy id / export / move |
| `Ctrl+B` | side panel toggle / focus |
| `d` (Files) | download via the save-location dialog |
| `s` (Debug) | save the debug report via the save-location dialog |
| `Ctrl+E` (session list) | export via the save-location dialog |
| `Tab` / `Shift+Tab` | queue while working / cycle modes |
| `PgUp` / `PgDn` / wheel | scroll transcript |

## Copying text on a Mac over SSH (Wave 7A)

The TUI captures the mouse for wheel/click, so a plain drag is **not** a
native terminal selection. Over SSH the client terminal's `TERM_PROGRAM` is
not forwarded, so the TUI cannot always know whether OSC 52 will work. It is
deliberately honest about that:

- **"Copied"** is shown only when the terminal is known to accept OSC 52
  (iTerm2, Ghostty, WezTerm, kitty, VS Code, …).
- **"Sent to terminal clipboard (OSC 52)"** means the sequence was written but
  the terminal could not be identified — paste may be empty.
- Inside tmux the copy also goes to the tmux paste buffer (and is reported as
  such), which works even when the outer terminal drops OSC 52.

Three copy routes, best first when OSC 52 is unavailable:

1. **`/select [last|code|<n>]`** (also `Alt+N`): full-bleed plain-text view.
   It releases **every** mouse mode — `?1000l ?1002l ?1003l ?1006l ?1015l
   ?1007l` — and removes the page margin, so a terminal drag starts at column
   0 and copies clean text. `Esc` returns and restores the mouse preference.
2. **`/copy [last|code|<n>]`**: writes the message to
   `~/.dsh-tui/copy/copy-<time>.txt` (mode `0600`) and prints a ready-to-run
   `scp` line, e.g.
   `scp adam@serverlocal:/home/adam/.dsh-tui/copy/copy-123.txt ~/Downloads/`.
   No OSC 52, no Host API, no extra listener — works from Terminal.app over
   SSH.
3. **tmux buffer**: inside tmux every copy loads the buffer; paste with
   `prefix + ]`. System-clipboard propagation additionally needs
   `set -g allow-passthrough on` and an OSC-52-capable outer terminal.

### Per-terminal reference

| Terminal | Native drag-select while the TUI has the mouse | OSC 52 system clipboard | One-time setup |
|---|---|---|---|
| **Terminal.app** | **Fn** + drag (Option + drag is a *rectangular block* select, not a bypass) | **No** — never supported | Use `/select` or `/copy`; `View ▸ Allow Mouse Reporting` (`⌘R`) toggles capture off |
| **iTerm2** | **Option (⌥)** + drag | Yes, but **off by default** | Settings → General → Selection → “Applications in terminal may access clipboard”; `LC_TERMINAL=iTerm2` is forwarded by macOS ssh |
| **Ghostty** | **Shift** + drag | Yes | — |
| **WezTerm** | **Shift** + drag (`Alt` = block select) | Yes | — |
| **kitty** | **Shift** + drag | Yes | — |
| **tmux** | **Shift** + drag (terminal permitting); `prefix + [` copy mode always works | Depends on the outer terminal | `set -g allow-passthrough on`; paste with `prefix + ]`; `/select` works regardless |
| **Unknown / other over SSH** | Try **Fn**, then **Option**, then **Shift** | Unknown — the TUI says “sent”, not “copied” | Prefer `/select` or `/copy` |

The same guidance is in `/help` and in the first-run mouse hint; the hint
names the modifier for the detected terminal, and lists the candidates when
the client cannot be identified (the normal SSH case).

## Cleanup

- In the TUI: `/quit` (or Ctrl+D twice when idle).
- In the launching terminal: **Ctrl+C** stops the Host and mock.
- Wipe: `rm -rf ~/tui-spike-home` (or `~/tui-spike-home-real`).

## Notes

- The mock demo's first turn asks for a `danger-full-access` bash approval;
  approving writes `bg-fixture.txt` in `~/tui-spike-home/workspace`.
- The TUI never answers an ask on its own. A pending approval/question asked
  while no client was connected is replayed on attach and is answerable; another
  session's ask never appears.
- Self-update is disabled in this fork; the corner plate shows
  `ENPOI Harness v0.1.0-enpoi.1`.
