# FOLLOWUP-REPORT — mouse, scrolling, real providers, /resume

Date: 2026-11-30 · Branch: `enpoi/main` · Worktree:
`/data/enpoi-merge-20261127/work/tui-fork-spike/wt-main`

## 1. Mouse capture ON by default

- `src/mousePrefs.ts`: `defaultMouseEnabled()` is now `true` everywhere,
  including `SSH_TTY`/`SSH_CONNECTION`. `/mouse on|off` still persists
  `~/.dsh-tui/mouse.json`.
- The first launch shows a one-time status hint
  `Mouse capture on · Shift+drag selects natively · /mouse off releases it`
  and records `hintShown: true` in the same file, so it does not repeat.
- The help menu says `Shift+drag native select · /mouse off releases capture`;
  `/mouse on` repeats the Shift+drag note.
- Verified over a PTY with `SSH_TTY`/`SSH_CONNECTION`: the TUI emits
  `?1000h ?1002h ?1003h ?1004h ?1006h`; `/mouse off` emits the matching `l`
  sequences and writes `{"enabled":false}`; `/mouse on` restores it.
- Wheel scrolls the transcript (3 lines), never prompt history: with mouse
  capture on, SGR wheel-up moved the view from the reply tail to an earlier
  turn; wheel-down returned.

## 2. Keyboard scrolling

Already bound upstream and kept:

| Key | Action |
|---|---|
| `PgUp` / `PgDn` | page the transcript one viewport (fullscreen) |
| `Home` | jump to the top (added; only when scrolled, so the composer keeps Home at the top) |
| `End` | jump to the bottom (existing) |
| wheel | 3-line scroll |
| `↑` / `↓` | prompt history while the composer is focused |
| `Shift+↑` | transcript selection mode (not scroll) |

`Ctrl+U`/`Ctrl+D` remain composer keys (line clear / exit) and are not used for
transcript scrolling; `Ctrl+A`/`Ctrl+E` remain cursor-to-line-start/end. In
inline mode the terminal's own scrollback owns `PgUp/PgDn/Home/End`.

`/help` now has `PgUp/PgDn page · Home/End transcript top/bottom · wheel
scrolls`, and `TRY-IT.md` documents the exact keys.

Verified in a tmux PTY with a multi-turn transcript: PgUp reached the top,
Home reached the top, End returned to the composer, PgDn returned to the
bottom, and `↑` loaded the previous prompt into the composer without moving
the transcript.

## 3. `try-it/real-up.sh` — real providers, keyless Free group

Same one-command flow as `merged-up.sh`, state under
`~/tui-spike-home-real`, but **no mock provider override**:

- copies the shipped `profile/web` and the seed-once `fresh-settings.yaml`
  (no `llm-pi-ai` write), so the Host's first-run seed writes the keyless
  **Kilo Gateway** route and the dynamic `free` group;
- uses `try-it/enpoi-real.patch.yml`, which disables web search/fetch, peer,
  update, schedule, feedback and telemetry but leaves `first-run`,
  `enpoi-provider-sync` and `enpoi-cascade` enabled;
- never reads or copies a live `~/.dsh`; the only network paths are the Kilo
  catalogue read and the model call.

Verified:

- boot: TUI footer showed `Baidu: ERNIE-5.5-Flash-Preview (free)`;
- `/model` listed the real Free group members:
  `Particle AI: Particle-1 (free)`, `Reflection: Beam 1.0 (Free)`,
  `Baidu: ERNIE-5.5-Flash-Preview (free)`, `NVIDIA: Nemotron 3 Ultra (free)`,
  `NVIDIA: Nemotron 3.5 Lightning (free)`, `NVIDIA: Nemotron 3.5 Super VL (free)`,
  `LiquidAI: LFM3-1.7B (free)`, `Recursive: Flint (free)`, `Auto Free`;
- one real prompt (`Reply with the single word OK.`) answered **`OK`** through
  the Baidu free route. No 429/unavailable in this run.

## 4. `/resume` — any previous session, all workspaces

The screen reads `catalog.list({ cwd })` first (instant local group), then
`catalog.list({ allProjects: true })` and renders the complete global list
grouped by cwd/workspace. It is **not** limited to the latest session.

Verified with two sessions in different cwds (`runtime/workspace` and
`runtime/home`): the rail showed both workspace groups (`History 2`), the list
showed each session, and Enter opened the non-current one (`Session resumed`,
mount ledger switched to that id). Blank logs and fork ancestors are hidden;
the current session stays listed and marked.

Exact usage (also in `TRY-IT.md`): `↑/↓` move, `←/→` rail↔list, `Enter` open,
type to filter, `Ctrl+R` rename, `Ctrl+D` delete/archive, `Esc` back,
`+ New session` creates in the selected workspace.

## Gates

- `tsc -p tsconfig.typecheck.json` → 0; `npm run compile:src` → 0.
- `verify:i18n` → OK (2248 entries; new keys used, no dead keys).
- `verify:pointer-events` → OK.
- `verify:terminal-size-source` → OK.
- `verify-launchpad.tsx` → 350/350; `verify-launchpad-onboarding-chat.tsx` → 250/250.

## Cleanup

All mock/real Hosts, the mock provider and tmux servers were stopped; no
`host-merged`/`host-real`/`dsh-tui`/`host-entry` process remains. State is under
`lane-b/` and `~/tui-spike-home{,-real}` only; no `integrated-src` writes and no
live `~/.dsh` changes.
