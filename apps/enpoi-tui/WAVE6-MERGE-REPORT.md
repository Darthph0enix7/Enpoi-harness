# WAVE 6 MERGE — providers, launchers, multi-terminal approvals

Branch `enpoi/wave6` · worktree `wt-w6` · base `enpoi/wave5` (`69ea761d`).
Merged (all `--no-ff`): `enpoi/6a` (`4a883361`), `enpoi/6b`
(`c305de2b`), `enpoi/6c` (`40ed4419`, `c8aeecfe`, `fa5ada30`), `enpoi/6d`
(`99d3bb5e`, `c706e14e`).

## 1. Merge shape and semantic conflicts

Git auto-merged every branch without textual conflicts. The work was in the
shared seams the branches all touch:

- **`Chat.tsx`** — 6A's compact drawer/provider picker, 6C's feedback/update
  screens and 6D's shared session mounts now share the same overlay and
  side-panel dispatch. 6A's panel availability (`available`, `overlay`) was
  kept everywhere 6C/6D add a consumer.
- **`StatusLine` footer** — 6A's always-visible `▸ Ctrl+B` tab and 6C's
  update badge now coexist. The update badge is `priority: 0` with the tab;
  below 50 columns its version detail is replaced by `↑ Upd`, so at 40 cols
  the row carries both controls. `verify:wave5a` asserts this exact case.
- **`commands.ts` / `i18n`** — added `/providers` and made `/provider`,
  `/providers` and `/setup` backend-neutral (`any`), because the provider
  page and the guide are Host-backed on Enpoi. Kept 6C's `/feedback`,
  6A's picker hints and 6B's onboarding strings.
- **`atomic-file.ts`** — 6D moved per-backend recents under
  `backends/<id>/model-recents.json` but `writeFileAtomic` only created the
  top directory. It now creates the target's parent; this fixed the merged
  `verify-model-picker-groups` per-backend recents check.
- `host-tui-src.patch` regenerated; it is byte-identical to the Wave-5 patch
  (the Host source stayed unchanged).

## 2. Provider entry points

- `/provider` **and** `/providers` open `HostAdvanced` page `providers` with
  the Add-provider dialog opened for that request (`providerAddRequest`
  monotonic prop). The DSH `providerWizard` path is not reached for the Enpoi
  backend; onboarding's “Add provider” does the same Host page instead.
- `/model` appends a final `+ Add provider…` synthetic row on every provider
  tab (including filtered searches). Enter/click closes the picker and opens
  the same Add dialog. Effort loading is skipped for that row.
- An empty Enpoi catalogue shows `No usable providers — type /provider to add
  one` in the picker instead of a bare “no models”.
- `/provider`, `/providers` and the picker row are in the command palette,
  `/help`, and the tips pool.

## 3. Launchers

- `wt-w6/try-it/{real-up,merged-up,attach}.sh` and root
  `tui-fork-spike/try-it/*.sh` now point at **wt-w6** (real 3190, mock 3191).
- 6B's first-run-analysis is enabled in `enpoi-real.patch.yml`; nothing starts
  it at boot, the guide's Start button does.
- HTTPS is per launcher: real **8444**, mock **8445**. `ENPOI_TRYIT_HTTPS_PORT`
  is exported by each launcher; `host-real.mjs`/`host-6c.mjs` refuse an
  unknown port unless the variable is explicit and never silently use 8444.
- Feedback is safe by default: `enpoi-real.patch.yml` keeps the feedback
  pipeline mounted, and `host-real.mjs` starts a loopback collector and
  appends `feedback-submit.endpoint` unless `ENPOI_TRYIT_REAL_FEEDBACK=1`.
  `host-6c.mjs` already had a loopback collector; it now honors the same gate.
  Test submissions land in `feedback-received.jsonl`, never the shipped
  collector.

## 4. Approval-once across terminals

Verified with the mock launcher, a fresh session mounted in **three TUI
clients** plus the served Web client, permission `workspace-write` / approval
policy `ask`, and the first prompt `run a background job` (the fixture's
`danger-full-access` sandbox request):

| Surface | Result |
|---|---|
| owner TUI, attach #2, attach #3 | same `Awaiting approval · bash` card, same option list |
| answer `1` in attach #2 | card disappears in all three; one `approval/decided {allowed-once}` |
| Host journal/API | `approval/asked 1`, `approval/decided 1`, `tool/call 1`, `tool/result 1`, `job/registered 1`, `job/settled 1` |
| job | same id `bash-8a840c60597449f5`, one `bg-fixture.txt`, one settle event |

No “Held by” appeared in any client (6D shared-session mounts). Web: the
served client includes `@deepseek-ai/dsh-client-ui-approval` (chunk contains
Allow once/always + Reject); this environment has no Chromium/Playwright, so
the Web-side proof is the served client chunk plus the Host event/state API
(`state.running=false`, one asked/decided, one tool call).

## 5. Adam's root-command verification

`bash /data/enpoi-merge-20261127/work/tui-fork-spike/try-it/real-up.sh`
(owner, default RT/port) + root `attach.sh real` second window:

- footer/`/version`: `enpoi/wave6 b21b81dd`, root path `wt-w6`.
- second window resumed the same session; no `Held by`.
- 200×50 / 120×40: split with compact panel; 80×24: drawer over the
  transcript; footer keeps `▸/◂ Ctrl+B`.
- iTerm (`TERM_PROGRAM=iTerm.app`, 120×40) and Apple Terminal
  (`TERM_PROGRAM=Apple_Terminal`, 80×24) attach clients render the same
  session and footer.
- `/model`: 448 hidden Kilo routes filtered; search `GPT-6.2 Sol` empty until
  `Alt+H`; `←/→` changed effort while `Free` stayed collapsed; `Space`
  expanded the group; `Enter` selected `Free`.
- metadata quiet: collapsed reply shows only
  `Free → kilo/particle-ai/particle-1:free`; `Ctrl+O` added the timestamp.
- `/provider` opens Providers with the Add dialog; `/model` Add row does too.
- `/setup` opens; step 5 shows **Analyse this machine** on the real Host
  (first-run-analysis enabled).
- `/feedback` posted to the loopback collector (`fb-1`,
  `feedback-received.jsonl`).
- tokenless `https://serverlocal.pike-acrux.ts.net:8444/` served the app
  (47 KB) and `POST /api/session.list` answered `ok:true` via
  `curl --resolve …:8444:100.122.163.25`.
- Web feedback dialog present in the served client chunk
  (`sessionFeedback`, `Submit feedback`).
- Mock launcher footer showed the loopback feed badge
  `Update 0.1.7-enpoi.2.199`; at 40 cols it shortened to `↑ Upd` beside
  `▸ Ctrl+B`.

Evidence is under `captures/wave6/`.

## 6. Gates

Green on `wt-w6`: `compile:src`, typecheck, `verify:wave5a`,
`verify:i18n`, `verify:boundary`, `verify:enpoi-t2`, `verify:enpoi-fleet`,
`verify:agent-capabilities`, `verify:terminal-size-source`,
`verify-side-panel-geometry`, `verify-side-panel-layout`,
`verify-status-footer-narrow`, `verify-status-fields`,
`verify-model-picker-groups` (per-backend recents fixed),
`verify-model-picker-ui`, `verify-composer-draft-model-switch`,
`verify-session-mounts`, `verify-onboarding-wizard`,
`verify-onboarding-provider-plan`.

Baseline failures (not introduced by the merge):
- `verify-launchpad-onboarding-chat` — same 3 failures on `enpoi/6b`
  (B6 command-table submit, V1/V3 help overlay).
- `verify-update.mjs` / `verify-update-host.mjs` — 6D's fixture mirror already
  failed on `enpoi/6d`; the merge additionally mirrors
  `backends/shared/atomic-file.js` and then reaches the same pre-existing
  fixture/export mismatch.
- `verify-side-panel-resize` (real-Chat stub lacks `channel.capabilities`),
  `verify-copy-on-select` (final Chat-Escape `setAltScreenActive`),
  `verify-narrow-footer-anchor`, `verify-side-panel-keys`,
  `verify-agents-side-panel` — same documented WAVE5 baseline.

## 7. Cleanup

All wt-w6/mock/real Hosts and TUI clients were stopped; no 3190/3191 listener
and no `wt-w6/try-it` process remains. `tailscale serve --https=8444/8445 off`
was run; no tailnet 8444/8445 route remains (the unrelated local
`docker-proxy` on 127.0.0.1:8444 is a live service and was left untouched).
