# WAVE 10 — one model picker, real Host update page, ENPOI Harness branding

Lane: `enpoi/10` · worktree `wt-10` (from `enpoi/wave7` @ `cee32e1e`)
Host source (read-only unless noted): `/data/enpoi-merge-20261127/work/implementation-20261129/host-tui-src`
Toolchain: Node `v24.22.3` (`toolchain/node-v24.22.3-linux-x64`), private runtime `$HOME/tui-10-rt`, ports 3196/8448.
No live service, profile, credential or systemd unit was changed. PID-based kills only.

## 1. Model picker — ONE component, ONE data source

### Root cause (reproduced on a cold start)
`/model` on the launchpad immediately after boot painted a **single flat row**
(`Kilo Gateway / Baidu: ERNIE-5.5-Flash-Preview (free)`, no groups, no provider
tabs, `Reasoning effort · Unavailable`). A later open (or an effort change)
showed the Host catalog (`▸ Free · 11 models · group free`, effort levels, hidden
count). There was already one `ModelPicker` component and one
`channel.listModels()` call path; the divergence was **timing**: the Enpoi
session read the Host catalog and the `modelChains.resolved` artifact once at
boot. The first read landed before the keyless route had listed its models and
before the chain artifact resolved, and `catalogOptions()` painted that partial
snapshot. Nothing re-read until the next open.

### Fix
- `src/backends/enpoi/session.ts:79` — bounded cold-start settle budget
  (`CATALOG_SETTLE_ATTEMPTS = 10`, 250 ms apart).
- `src/backends/enpoi/session.ts:801` — `catalogSettled()`: the catalogue is
  paintable only when the recorded default chain has resolved to a group with
  members/links (or no default chain exists).
- `src/backends/enpoi/session.ts:813` — `catalogThin()`: no chain artifact and
  at most one model is the same partial snapshot even when the Host has not
  attached a default chain yet; it must be re-read, not painted.
- `src/backends/enpoi/session.ts:822` — `settleCatalog()` re-reads the catalog
  and the chain artifact (forcing after the first pass) until a non-thin,
  settled catalogue lands; a genuinely group-less Host stops after two
  identical reads.
- `src/backends/enpoi/session.ts:1282` — `models.list()` calls `settleCatalog()`
  before listing, so the **first** open after a cold boot shows the real Host
  catalog/groups; a warm cache returns on the first pass with no delay.
- `src/screens/Chat.tsx:5642` — the same picker action chords (`Alt+M`,
  `Alt+E`, `Alt+O`, preset cycle) now pass the launchpad keyboard gate, so the
  keyboard route into the one picker works on the launchpad exactly as in a
  session (previously `Alt+M` was a silent no-op on the launchpad; the chip and
  `/model` already opened the same component).

The launchpad and the session now feed the same `useModelPicker` →
`ModelPicker` from the same `channel.listModels()` (`backends/enpoi/session.ts`
`catalogOptions`: chain groups first, Free collapsed and selectable, provider
rows, `catalogRules.resolved` hidden filtering, `+ Add provider…`, effort ←/→).
No second picker or flat-catalog path is reachable for an Enpoi Host.

Evidence (ANSI + PNG in `captures/wave10/`):
- `before-model-launchpad.{ansi,png}` — the flat partial row (pre-fix build, wt-w7).
- `after-model-launchpad.{ansi,png}` — first open after cold start: Free group.
- `after-model-session.{ansi,png}` — same rows in session (`▸ Free ✓`).
- `after-model-launchpad` and `after-model-session` list the same group/models;
  the only differences are the live selection check and the session's hidden count.

## 2. Host settings › Update — wired to the real adapter/screen

### Root cause
`HostSettings.tsx` still read a legacy `data.update` shape and rendered
`Host version unknown · Update check unknown · TUI update disabled in this fork ·
Apply not exposed`, even though Wave 6C had added
`src/adapter/enpoi-updates.ts` and `src/screens/HostUpdateScreen.tsx`.

### Fix
- `src/screens/HostSettings.tsx:62` — imports the `enpoi-updates` adapter
  (`readHostUpdateStatus`, `readHostUpdateRun`, `checkHostUpdate`,
  `startHostUpdate`, `applyHostUpdate`, `dismissHostUpdate`,
  `clearStaleHostUpdate`, `cancelHostUpdate`) instead of the duplicate
  `enpoi-admin` read.
- `src/screens/HostSettings.tsx:192` — the loader now also reads the current
  run (`updateRun`).
- `src/screens/HostSettings.tsx:813` — the Update page renders the real Host
  version + channel + commit, check state + last check + error, latest release
  + date + notes count, **Check now**, **Update now** (prepare), **Restart to
  apply** (apply, with a confirm), **Skip this version**, **Cancel run**,
  **Retry / recover**, the live run phase/step/result/last line, the release
  notes and **Open full update screen**. The obsolete “disabled in this fork” /
  “Apply not exposed” rows are gone.
- `src/screens/HostSettings.tsx:288` — 3 s refresh while the Update page is
  open (same cadence as `/update`), so prepare→prepared and apply→success
  grow the Apply/Retry rows without a manual reload.
- `src/screens/Chat.tsx` HostSettings mount — `onOpenUpdate` closes Settings and
  opens `HostUpdateScreen`, the same adapter-driven screen `/update` uses.

### Try-it: real CHECK, sandboxed APPLY
- `try-it/enpoi-real.patch.yml` — `enpoi-update-check` is **enabled** (the
  read-only check and the TUI page work); `ui-update` stays disabled (the Web
  dialog is not part of this lane; the TUI reads the Remote directly).
- `try-it/host-real.mjs` — writes a private
  `$DSH_HOME/harness/install-state.json` (`prefix=$RT/prefix`,
  `binDir=$RT/bin`) and a loopback `dsh` shim in `$RT/bin`. The shim only
  simulates the two-phase engine **inside the private prefix**
  (`$RT/prefix/harness/.staged-apply.json` + `mock-next` tree). It never
  touches `~/.dsh`, the live install, or the live service.
- `ENPOI_TRYIT_UPDATE_MOCK=1` adds a loopback release feed
  (`catalogBaseUrl=http://127.0.0.1:<port>`) and serves a deterministic
  `0.1.7-enpoi.2.199` with three notes. Without it the check reads the published
  catalog, read-only.

Verified:
- Real catalog: Settings showed `Host version 0.1.7-enpoi.2.80 · stable ·
  cee32e1e`, `Update check available · checked …`, `Latest 0.1.7-enpoi.2.134 ·
  … · 117 notes` (`captures/wave10/after-settings-update` is the mock-feed run).
- Mock feed + private prefix: Check now → `available 0.1.7-enpoi.2.199`;
  Update now → `[7/9] … Update prepared` and `staged: true`; `/update` →
  `a restart to apply` → `Updated to 0.1.7-enpoi.2.199`; `run.json` phase
  `success`, `run.log` `[8/9] … [9/9] … Update applied`, staged record
  invalidated (apply removes it), all inside `$HOME/tui-10-rt/prefix`.

### What a packaged, non-sandbox install does (file:line evidence)
- **Catalog URL:** `profile/web/packages/enpoi-update-check/src/catalog.ts:27`
  `CATALOG_RAW_BASE_URL = https://raw.githubusercontent.com/Darthph0enix7/Enpoi-harness/catalog`;
  `catalogUrl()` (`catalog.ts:55`) reads `<base>/<channel>.json`
  (`stable.json` / `beta.json`), so production checks the published catalog for
  the install channel from `install-state.json`.
- **Apply target:** `run-service.ts:159` `resolvePrefix()` reads
  `$DSH_HOME/harness/install-state.json.prefix` (falls back to `$DSH_HOME`);
  `run-service.ts:171` `resolveShimPath()` uses `install-state.json.binDir/dsh`,
  then `~/.local/bin/dsh`. In a packaged install that is the real prefix and the
  real `dsh` shim — this is exactly what the try-it overrides to stay private.
- **Engine invocation:** `launcher.ts:365` `wrapperArgs()` runs
  `dsh update --channel <c> --prepare` and `dsh update --apply`;
  `launcher.ts:403` prefers `systemd-run --user --wait` on Linux, then
  `setsid`, then `spawn` (`launcher.ts:34`). A packaged install therefore
  stages a tree, then applies it via `[8/9] switch, service and backfill` and
  restarts the service (`run.ts:13-14`); the try-it shim reproduces the same
  prepare/apply contract without a download or a service restart.

## 3. Branding + summer-liquid-glass theme

- Renamed every user-visible “Enpoi TUI” to **ENPOI Harness**:
  `src/branding.ts:75` (splash words `ENPOI` / `HARNESS`, plain `ENPOI Harness`),
  `src/screens/Launchpad.tsx:837` and `src/screens/Chat.tsx:4158` (`/version`),
  `src/components/LogoV2.tsx:688` (wordmark uses the active brand's plain name),
  `src/components/ChatTitle.tsx` (window-title OSC now `✦ 🐋 ENPOI Harness · <session>`),
  `src/i18n.ts` onboarding + notification titles, and the launcher/README
  strings (`try-it/real-up.sh`, `try-it/merged-up.sh`, `bin/dsh-tui.js`,
  `TRY-IT.md`). The icon/avatar art is unchanged.
- Theme palettes are aligned to the Web **Summer Liquid Glass** skin
  (`profile/web/skins/summer-liquid-glass/skin.css`: ice `#67DCE7`, rose
  `#DD8FAC`, amber `#F3B75F`, lime `#CBE77D`, ink `#F8F3F5`, navy `#071321`,
  glass surfaces). The dark palette is the skin directly; the light palette is
  its light-terminal adaptation with the same accent roles.
  `npm run verify:theme-contrast` → **All theme contrast pairs passed**.
- Glassiness in the terminal (no blur available): the model picker now paints
  the opaque themed `surface` under its panel (`src/components/ModelPicker.tsx`),
  so the splash/transcript does not bleed through its rows; drawers already use
  `surface`, split panels keep the same layered surface, and the wordmark keeps
  the accent→ice gradient sweep. Heat/pane accent usage stays on the skin's
  ice/rose/amber tokens.

## 4. Known leftovers

- **Side panel state across split ↔ drawer** —
  `src/components/sidePanel/SidePanelLayout.tsx:201`: the panel subtree now
  renders at ONE stable tree position; split and drawer differ only in wrapper
  props, so crossing the width threshold resizes in place instead of unmounting
  the panel (active tab, scroll offset, expanded tree nodes survive).
  `verify-side-panel-layout` passes.
- **Compact Host settings tabs** — `src/adapter/enpoi-admin-pages.ts:77`
  `compactTabStrip()` keeps the active page and its neighbours visible and
  marks hidden pages with `‹`/`›`; used by `HostAdvanced.tsx:1171` (Terminal is
  the last entry, no longer hidden at <100 columns) and `HostSettings.tsx:1041`.
  Captures: `after-settings-update-88.png`, `after-settings-general-88.png`
  (88×30; Terminal is on screen).
- **`?` overlay i18n** — `src/components/keyHints.tsx` now localizes the
  overlay title, close line, “N more” and the shared hint labels
  (`hint-label-*`, `keys-overlay-*` in `src/i18n.ts`); `verify:i18n` → 2429
  entries, no dead keys; `verify-key-hints` 11/11.

## Gates
- `npm run typecheck` — clean.
- `npm run compile:src` — clean.
- `node scripts/run-verify-build.mjs --jobs 4` — **88/101 pass**, same 13
  pre-existing environment failures as the baseline (`cli`, `oauth`,
  `plugin-grants`, `plugin-feed`, `plugin-lifecycle`, `theme-hotswap`,
  `initial-prompt`, `image-preview`, `composer-image-tokens`,
  `approval-visibility`, `channel-ui`, `migrate-sessions`, `btw`).
- `verify:theme-contrast`, `verify:i18n`, `verify:boundary`,
  `verify:key-hints`, `verify:side-panel-layout` — pass.

## Captures (`captures/wave10/`)
- `before-model-launchpad.{ansi,png}` — pre-fix partial picker.
- `after-launchpad.{ansi,png}` — cold-start launchpad, ENPOI Harness wordmark.
- `after-model-launchpad.{ansi,png}` — first `/model` on the launchpad.
- `after-chat.{ansi,png}` — session transcript.
- `after-model-session.{ansi,png}` — `/model`/Alt+M in the session.
- `after-settings-update.{ansi,png}` — Settings › Update (mock feed, available).
- `after-settings-update-88.{ansi,png}` and
  `after-settings-general-88.{ansi,png}` — compact tab strip with Terminal.
- `ansi2html.py`, `render-png.mjs` — reproducible ANSI→HTML→PNG (headless
  Chromium from `toolchain/pw-browsers`).

## Environment at end
- Try-it TUI/Host/socat for 3196 processed stopped by PID; runtime
  `$HOME/tui-10-rt` left for inspection (no live writes). The pre-existing
  try-it Host on 3190 (Adam's) was never touched.
- Temporary build/typecheck logs live under `/tmp`; no `/data` scratch left by
  this lane beyond the worktree and captures.
