# WAVE 5A — clipboard/selection, footer layout, model-group attribution, live settings

Branch `enpoi/5a` · worktree `wt-5a` · base `enpoi/wave4` (`4ef5626e`) ·
Host source `implementation-20261129/host-tui-src` (**unchanged**; no Host
patch was needed).

## 1. Copy — root causes and the full integration

Adam's report ("Shift+drag, copy, nothing") was not one bug:

1. **Shift+drag is the wrong modifier outside xterm.** iTerm2 uses Shift to
   *extend* a selection and reserves **Option/⌥** to temporarily disable mouse
   reporting. Apple Terminal uses **Fn** (or View → Allow Mouse Reporting,
   ⌘R). The old hint/help/TRY-IT all said Shift+drag, so the documented gesture
   did nothing in iTerm2.
2. **Apple Terminal has no OSC 52 at all**, so a clipboard write was silently
   dropped there. iTerm2 also needs Settings → General → Selection →
   “Applications in terminal may access clipboard”.
3. A few direct `setClipboard()` call sites discarded the returned escape
   sequence, so the copy never reached stdout (the Chat file-action “copy
   path” was one).

### (a) In-app drag selection
Already present in the fork (selection model + highlight + copy-on-release);
verified end-to-end in a real PTY, not just headless (see §7). No regression
change needed beyond honest transport reporting.

### (b) Keyboard copy
New remappable actions (`/settings → Shortcuts`):

| Binding | Action |
|---|---|
| `Alt+Y` | **copy last reply** (`copyLastReply`) |
| `Shift+↑` then `c` | copy the selected message |
| `Shift+↑` then `b` | copy that message's fenced code blocks |
| `Shift+↑` then `s` | enter plain-text native-select mode for it |
| `Alt+N` | native-select the last reply (`nativeSelect`) |

The selection-mode footer says `↑/↓ select · c copy · b code · s plain · esc
back`; `/help` gained the copy rows. Fenced blocks are extracted from the
message markdown, so the copied bytes match the rendered code cards.

### (c) Clipboard transport + honest result
`src/ink/termio/osc.ts` now exposes `clipboardSupport(env)` and
`nativeSelectModifier(env)`:

- Apple Terminal → `unsupported` (no OSC 52); toast explains the tmux buffer or
  `/select`.
- iTerm2 / WezTerm / kitty / Ghostty / VS Code / Windows Terminal → `supported`.
- everything else → `unknown` (no false promise).

Toasts:
- `Copied (N chars)` with ` · tmux buffer (prefix+] to paste)` inside tmux;
- Apple Terminal + tmux: `Copied to the tmux buffer… This terminal cannot set
  the system clipboard (no OSC 52) — hold Fn…, or use /select`;
- Apple Terminal without a multiplexer: `This terminal does not support OSC 52.
  hold Fn and drag, or use /select`;
- SSH + raw OSC 52 keeps the existing first-use hint, now with the correct
  modifier.

### (d) Native select mode (`/select`)
`/select [last|code|<n>]` and `Alt+N` open `NativeSelectScene`:
mouse capture is released (`setMouseTracking(false)`), the chosen message is
shown as plain, unformatted text with its timestamp/model/chain, and `Esc`
returns and restores the persisted mouse preference. Verified in the PTY
(Apple and iTerm environments).

### Exact modifiers (documented in TRY-IT.md + `/help`)
- **iTerm2 / WezTerm / kitty / Ghostty / most terminals: Option (⌥) + drag.**
- **Apple Terminal: Fn + drag** (or ⌘R / View → Allow Mouse Reporting).
- Shift+drag is only “extend selection” in iTerm2 and is no longer documented
  as the bypass.

## 2. Sidebar affordance
A right-edge tab in the footer shows `▸ Ctrl+B` when the layout can split and
`◂ Ctrl+B` while it is open; clicking it runs the same smart three-state toggle
as Ctrl+B. Chat passes the prop only when `sidePanel.splitAvailable` is true, so
it is absent below the `canSplit` threshold (93 columns) and in the minimal UI.
Verified by click in a 120×40 PTY (panel opened, label flipped, second click
closed it) and hidden at 80/40 columns.

## 3. Footer layout
`StatusLine` no longer lets flex squeeze the separators:

- each ` · ` separator is a non-shrinking Box, so two fields can never glue
  together;
- fields carry a **drop priority**; a width budget (`columns - 2`) removes
  decoration before essentials: build stamp → session id → title/cost/tps →
  cache/tokens/effort → preset/plan/git → goal/ctx/jobs → model/mode/cwd/tab
  (never dropped);
- the context readout is part of the same fit in compact mode, and the side
  panel tab is part of the right group.

Checked at **every width 40…200**: no `\S·` / `·\S`, no `… …`, no double-space
before a separator, no wrapped footer row (`verify:wave5a`).

## 4. Model groups

### Chip shows the group
`backends/enpoi/session.ts` now returns the group label from `models.display()`
when the durable selection carries `chain`, instead of the serving member's
name. The real Host run shows `Free` in the launchpad chip, the composer/footer
chip and after resume (`Free · Orchestrator · …`).

### Per-message provenance (Web parity)
The Web derives its badge from the durable `request/header`/provenance record:
group id + the model that answered (`chain-attribution.ts`). The TUI now:

- translates `request/header.config.chain` and `.provider` into the event
  stream;
- stores them on the assistant row (replayed per request, so a later `/model`
  switch never rewrites history);
- renders `HH:MM · Free → provider/model` next to the assistant reply.

Real-Host evidence in the durable journal
(`sessions/…/session.v5.jsonl.zstd`):

```
model/selection {"provider":"kilo","model":"particle-ai/particle-1:free","chain":"free"}
request/header  {"provider":"kilo","model":"particle-ai/particle-1:free","chain":"free"}
```

and the transcript row rendered exactly:

```
12:26 PM · Free → kilo/particle-ai/particle-1:free
```

### Hidden models
The picker already read `enpoi-orchestration.uiPreferences.hiddenModels`
(the Web’s map) and filtered hidden entries unless favorited. Added the
optional reveal: `Alt+H` toggles this picker session (hint shows the count);
the stored preference is not rewritten. Verified against the real Host by
hiding `kilo-auto/free`: absent from search, present as `Auto Free (hidden)`
after Alt+H.

## 5. Live settings / permission sync
- `EnpoiSession`’s `$events` stream now maps `settings/document-updated` (and
  `permission-presets/catalog-changed`) to a `settings.changed` agent event.
  The permission Session projection does the same.
- `ChannelUi.settingsRevision` bumps on that event; it is part of the channel
  version, so screens re-render immediately.
- The permission chip reads on every revision; the old 2.5 s poll is now a
  30 s fallback. `HostAdvanced` (`/settings` pages) refreshes on the revision
  and keeps a 30 s fallback instead of its 5 s poll.

Real-Host verification:
- `permissionPresets/set read-only` changed the composer chip to `Read Only`
  in **<1 s** (and back to `Workspace Write`);
- a `settings/mutate` produced `settings/document-updated ["permission",1]` on
  the same `$events` stream the TUI opens.

## 6. New gate
`scripts/verify-wave5a.tsx` (`npm run verify:wave5a`) asserts clipboard
classification, terminal-specific modifiers, footer separator integrity across
40…200 columns, the split threshold, and right-edge tab visibility.

## 7. PTY verification (tmux, real TUI)

Mock Host (`wt-w4/try-it/merged-up.sh`, `ENPOI_TUI_WT=wt-5a`), 120×40 / 80×24 /
40×12, `TERM_PROGRAM=iTerm.app` and `Apple_Terminal`:

| Check | Result |
|---|---|
| drag-select a reply | `tmux show-buffer` = `Hi! How can I help you`; toast `Copied (22 chars) · tmux buffer` |
| `Alt+Y` copy last reply | buffer = full reply; toast `Copied reply (193 chars) · tmux buffer` |
| Apple Terminal `Alt+Y` | warning `Copied to the tmux buffer… cannot set the system clipboard (no OSC 52) — hold Fn…` |
| `/select` | header `Native selection · reply`, mouse-capture-off hint; `Esc` returns; fixed Chat’s global Esc consumer |
| footer 120/80/40 | separators always ` · `; sidebar tab at 120 only |
| sidebar tab click | opens panel, label `◂ Ctrl+B`; second click closes |
| `/model` hidden | hidden model absent; `Alt+H` reveals `(hidden)` |
| real Host | chip `Free`; journal `chain:"free"` + `particle-ai/particle-1:free`; metadata `Free → kilo/particle-ai/particle-1:free` |
| live settings | chip flips `Read Only`/`Workspace Write` in <1 s from a Host RPC |

## 8. Gates

Green on `wt-5a`:
`compile:src`, `tsc -p tsconfig.typecheck.json`, `verify:wave5a`,
`verify:i18n`, `verify:boundary`, `verify:enpoi-t2`, `verify:enpoi-fleet`,
`verify:agent-capabilities`, `verify:terminal-size-source`,
`verify-status-footer-narrow` (71 widths), `verify-status-fields` (114 checks),
`verify-model-picker-groups`, `verify-model-picker-ui`, `verify-copy-on-select`
(all selection/copy assertions), `verify-composer-draft-model-switch`.

Baseline (present on `enpoi/wave4`, not caused here): `verify-side-panel-keys`
and `verify-agents-side-panel` still fail as reported in WAVE4S; the final
Chat-Escape assertion in `verify-copy-on-select.mjs` throws
`Cannot read properties of undefined (reading 'setAltScreenActive')` in its
headless harness.

## 9. Cleanup
No Host source changes. Test Hosts/TUI/tmux were stopped; `ss -ltn` shows no
3190/3191/3192 listener and `tailscale serve status` has no 8444/8445 entry.
