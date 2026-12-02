# WAVE12 — Launchpad logo ladder + side-panel drawer removal

Adam's two defects on `enpoi/wave7` @ `d8589c18` (worktree `wt-w7`).

## 1. Launchpad logo at narrow sizes

**Before:** the only block-title tier was the 5-row, two-line wordmark. When its
painted width (42–77 cols depending on the day's face) no longer fit, the header
dropped straight to one small plain-text line.

**After:** the block wordmark scales in steps before any plain fallback:

| tier | glyph height | word line | approx. width |
|------|--------------|-----------|---------------|
| `full` | 5 rows | `ENPOI` + `HARNESS` | 42–77 |
| `compact` | 3 rows (65% width) | `ENPOI` + `HARNESS` | ~30–56 |
| `single` | 5 rows | `ENPOI` only | 30–55 |
| `single-compact` | 3 rows (65%) | `ENPOI` only | ~20–40 |
| `single-mini` | 2 rows (50%) | `ENPOI` only | ~15–30 |
| `plain` | 1 text row | brand name | — |

Plain text now appears only at truly tiny sizes (<40 cols or <14 rows). All nine
faces (`bold/square/bevel/wide/dot/stencil/classic/slab/shadow`) are scaled by
pixel-centre sampling; the derived face keeps the same id, palette and kerning
rules. `resolveSplashTitle` / `scaledSplashFont` live in
`components/splashLayout.ts` + `components/splashFonts.ts`, shared by
`LogoV2` and `resolveLaunchpadLayout` so render and row budget cannot drift.
`renderBigText` now uses the font's own row count (5 / 3 / 2).

Real-PTY captures (real launcher, SSH-shaped env, tmux):

- `captures/wave12/launchpad-200x50.txt` — full
- `captures/wave12/launchpad-134x42.txt` — full
- `captures/wave12/launchpad-120x40.txt` — full
- `captures/wave12/launchpad-100x30.txt` — full
- `captures/wave12/launchpad-90x28.txt` — full
- `captures/wave12/launchpad-80x24.txt` — compact two-line
- `captures/wave12/launchpad-70x24.txt` — compact two-line
- `captures/wave12/launchpad-60x20.txt` — compact two-line
- `captures/wave12/launchpad-40x12.txt` — plain (tiny floor)

## 2. Side panel below the split threshold

The wave 6A/10 right-edge drawer is gone:

- `resolveSidePanelOverlay` / `OVERLAY_MAX_COLUMNS` removed; below
  `canSplit()` the controller reports `geometry=null` and `SidePanelLayout`
  renders the chat full-width with no absolute overlay.
- Ctrl+B and the footer tab now keep the key alive with a brief notice:
  **“Widen the terminal to show the side panel.”** No state move.
- Open state still lives in the live store, so widening restores the same split
  (tab, scroll, focus state preserved). `open` is only presented when
  `splitAvailable`.
- Removed the `overlay` plumbing from `useSidePanel`, `SidePanelLayout`,
  `Chat`, and the `sidePanelRef` shim. No other surface painted the blue
  `surface` token as a full-height background (the drawer was its only misuse).

Real-PTY resize sequence (real launcher, SSH-shaped env):

- `captures/wave12/chat-134x42-panel-open.txt` — split open at 134
- `captures/wave12/chat-70x24-narrow.txt` — 70 cols: no panel/drawer
- `captures/wave12/chat-134x42-restored.txt` — widened back: same split
  (divider at column 96, `◂ Ctrl+B` / `Ctrl+B focus panel` hints restored)

## Gates run

- `npm run typecheck` — pass
- `npm run compile:src` — pass
- `verify-cold-start-input-pty` (ports 3196/8448) — pass
- `verify-ssh-input-pty` (ports 3196/8448, `SSH_TTY=/dev/pts/9`) — pass
- `verify-side-panel-geometry.mjs` — 21 checks pass
- `verify-side-panel-layout.tsx` — pass (incl. new 120→70→120 restore check)
- `verify-side-panel-keys.tsx` — pass (incl. new 70-col widen-notice check)
- `verify-key-hints.ts` — pass
- `verify-wave5a.tsx` — pass
- `verify-splash-layout.ts` — pass (ladder updated for the new tiers)
- `verify-launchpad.tsx` — 350 checks pass
- `npm run verify:build` — 87/101 pass; the 14 failures
  (`verify:cli`, `verify:oauth`, plugin feed/grants/lifecycle, theme-hotswap,
  image-preview, composer-image-tokens, approval-visibility, channel-ui,
  migrate-sessions, fixed-window, btw) are pre-existing baseline failures
  unrelated to these files (fixture/version/env drift).

No processes left running; the try-it Host and tmux server were stopped.
