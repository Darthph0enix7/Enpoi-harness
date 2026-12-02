# Wave 7A — copy on macOS/SSH, preset chip, Free default

Branch `enpoi/7a`, worktree `wt-7a`, based on `enpoi/wave6` (`471a8edc`).
Lane scope: TUI only. `host-tui-src` (lane 7B) was not edited.

## 1. Copy does not work on the Mac

### Root causes

1. **False "Copied".** Over SSH `TERM_PROGRAM` is not forwarded, so
   `clipboardSupport()` fell through to `unknown` and every copy still
   displayed "Copied (n chars)". Apple Terminal has no OSC 52 at all, so the
   toast promised something that could not happen.
   Detection now uses, best evidence first: the **XTVERSION/DA2 probe reply**
   (travels through the pty, survives SSH), **`LC_TERMINAL`** (macOS ssh
   forwards `LC_*`; iTerm2 sets it), then `TERM_PROGRAM`/`TERM`/terminal
   markers. `unknown` no longer says "Copied": it says
   **"Sent to terminal clipboard (OSC 52) — if nothing pasted, … or use
   /select or /copy"**.
2. **Option+drag is the wrong bypass for Terminal.app.** Apple documents
   Option+drag as **rectangular block selection**; the mouse-reporting bypass
   is **Fn** (`View ▸ Allow Mouse Reporting`, `⌘R`, toggles capture entirely).
   The modifier hint is now per terminal: Terminal.app Fn, iTerm2 Option,
   Ghostty/WezTerm/kitty/VS Code Shift; unknown SSH lists all candidates.
3. **/select did not fully release the mouse.** `setMouseTracking(false)`
   wrote `?1000l ?1002l ?1003l ?1006l` but deliberately **turned alternate
   scroll ON** (`?1007h`) and never reset the urxvt `1015` extension. Any
   remaining tracking mode keeps the terminal from starting its own drag.
   A new `Ink.suspendMouseCapture()` writes exactly
   **`?1015l ?1006l ?1003l ?1002l ?1000l ?1007l`**, and SIGCONT / idle-gap /
   alt-screen re-asserts are suppressed while it is active. `Esc` calls
   `resumeMouseCapture(pref)`.
4. **Gutter in the selectable view.** The root `PageMargin` (default 2×1)
   sits above Chat, so `/select` rendered with a two-column gutter and one
   blank top row; drag-selection copied it. A new full-bleed store
   (`nativeSelectBleed`) makes PageMargin drop the inset for the select
   scene, so the message starts at column 0 and the scene reports the real
   terminal size. The hint/meta chrome now sits **below** the scroll area, and
   there is no padding or border in the text region.
5. **No OSC-52-free path.** Added **`/copy [last|code|<n>]`**, which writes
   the message to `~/.dsh-tui/copy/copy-<time>.txt` (0600) and prints a
   ready-to-run `scp user@host:<path> ~/Downloads/` line. This was chosen over
   a Host-served one-time Web page because it needs **no Host API change, no
   token, and no listener** — and the Host is lane 7B's surface.
6. **tmux** was already detected (`$TMUX`) and uses `tmux load-buffer -w` plus
   a DCS `\ePtmux;…`-wrapped OSC 52. The toasts now report the tmux buffer
   honestly; `prefix+]` pastes even when the outer terminal ignores OSC 52.

### Verification (PTY, byte level)

`scripts/verify-wave7a-pty.mjs` runs `scripts/pty-wave7a-target.tsx` under a
real pty (`script`), enables tracking, enters native select, and asserts:

- capture was enabled first (`?1000h`), then the exact release
  `?1015l ?1006l ?1003l ?1002l ?1000l ?1007l` appears after it;
- no re-enable follows (SIG/idle re-assert suppressed);
- replaying the alt-screen bytes into xterm-headless shows the message at
  **column 0** with no box-drawing border.

`tmux` pane checks (real and mock) additionally showed
`mouse_any/all/sgr_flag=0` inside `/select`, and the captured message starting
at column 0 at 120×40, 80×24 and 60×24.

## 2. PRESET chip restored

Root causes addressed:

- `FIELD_PRIORITY.preset` was `2`, so the 6C update badge and other priority-0
  fields could evict it under the refit. It is now **priority 0** (never
  dropped), still hidden only below the deliberate 60-column gate.
- The gate compared the **content** width, which PageMargin has already
  reduced by 4. A 60-column terminal reported 56 and hid the chip. StatusLine
  now adds the page inset back for the **terminal-width** gates
  (`terminalColumns`), while layout budgeting still uses the content width.
- At 60-71 columns the full update version competed with the chip; the badge
  now shortens to `↑ Upd` below 72 terminal columns (still clickable, still
  warning-coloured), and the left/right gap tightens to 1 cell there.
- Chat falls back to `channel.configuredPreset` when the live projection has
  not delivered `agentPreset` yet, so a fresh attach does not lose the chip.
- A fresh Enpoi session now seeds `agentPreset` from the Host's
  `session/create` response (it was returned and discarded before), which is
  what makes the chip appear before the first event.

`verify-wave5a.tsx` now asserts: preset chip visible at 120, 80 (beside the
update badge) and 60; intentionally absent at 40. Real tmux runs confirmed
`Orchestrator` at 120, 80 and 60 (`Lane Mock 1 · Orchestrator · …`).

## 3. Default model — Host default (`Free`), not a remembered model

- The Enpoi TUI never applies `model-recents` or `model.json` to a new
  session; recents only populate the `/model` picker. Verified by writing a
  specific `model-recents.json` **and** `model.json` into the runtime home and
  creating a new session: the footer and the request metadata stayed
  **Free → kilo/…:free**.
- On a fresh session the Host's execution-state snapshot carries
  `{provider:'kilo', model:'…:free', chain:'free'}`. The chip showed `free`
  because the model-group artefact is loaded lazily by the picker. The session
  now prefetches `modelChains.resolved` when a chain appears
  (`ensureModelGroupLabel`), fixes the "changed:false with no value" cache so
  an early empty read is not pinned for the whole TTL, and falls back to a
  humanised chain id (`free` → `Free`) before the artefact lands. The chip now
  reads **Free** on a brand-new session without opening `/model`.

## Gates (all green)

Baseline was taken before edits: `typecheck` 0, `compile:src` 0.

| Gate | Result |
|---|---|
| `npm run typecheck` | 0 |
| `npm run compile:src` | 0 |
| `scripts/verify-wave5a.tsx` | ALL PASS (added preset/chip + LC_TERMINAL/Shift checks) |
| `scripts/verify-wave7a-pty.mjs` | ALL PASS (byte stream + column 0) |
| `scripts/verify-i18n.ts` | 2400 entries, complete |
| `scripts/verify-status-fields.tsx` | 114 checks, 0 failures |
| `scripts/verify-plugin-field-order.ts` | 21 checks passed |
| `scripts/verify-model-lifecycle-fences.ts` | OK |
| `scripts/verify-session-reset.ts` | OK |

## Live try-it runs

- **Mock**: `ENPOI_TUI_WT=wt-7a`, `ENPOI_TRYIT_RT=$HOME/tui-7a-rt-mock`,
  HTTPS 8445, tmux 120×40/80×24/60×24. `/select` released all modes (pane
  flags 0, text at column 0), `/copy` wrote `0600` and printed the scp line,
  chip visible down to 60 columns.
- **Real**: `ENPOI_TUI_WT=wt-7a`, `ENPOI_TRYIT_RT=$HOME/tui-7a-rt`,
  `ENPOI_TRYIT_PORT=3192` (7B owned 3190 during this lane),
  `ENPOI_TRYIT_HTTPS_PORT=8446`. Fresh session showed **Free**; `/select` and
  `/copy` verified. Emulated SSH env: `TERM_PROGRAM` and `LC_TERMINAL` unset,
  `SSH_CONNECTION`/`SSH_TTY` set.

## Cleanup

Every launcher was ended with `/quit`; `ss` shows 3192/8446 free,
`tailscale serve` no longer lists 8446, and no `tui-7a-rt` Host/TUI processes
remain. The 7B Host on 3190/8444 was not touched.

## Observations / risks

- Emitting a group-label refresh from the session prefetch did not visibly
  reach the footer in the live run (groups loaded, footer stayed `free`);
  the humanised-id fallback is what makes the fresh chip read `Free`
  deterministically, with the real Host label replacing it after the picker
  loads. The prefetch/emit is kept for true labels but is not the guarantee.
- OSC 52 passthrough through tmux still depends on `allow-passthrough on` and
  the outer terminal's clipboard policy; the tmux buffer / `/copy` paths are
  the reliable ones.
- Terminal.app with `Allow Mouse Reporting` explicitly unchecked (⌘R) also
  works with plain drag; the docs cover both.
