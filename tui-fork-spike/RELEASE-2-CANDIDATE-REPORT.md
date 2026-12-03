# RELEASE-2 CANDIDATE — merge + verification report

Date: 2026-12-03 · Operator: Adam · Branch: `enpoi/release-2` (local only)
Base: published `590087d900` (`v0.2.3-enpoi.1.137`) · No Oracle · No live home/service
was written. Model used for live agent tests: `opencode-go/deepseek-v4.1-flash`.

Raw evidence: `tui-fork-spike/RELEASE-2-EVIDENCE/` (`gates/`, `proofs/`, `PROOFS.md`).
All scratch state lived under `/tmp/opencode/r2` and was removed after the proofs; the
one kept local artifact is `dsh-harness-0.2.3-enpoi.2.1-linux-x64.tar.gz`.

## 1. Merges

`enpoi/release-2` was created at `590087d900` and the five branches were merged with
`--no-ff` (never rebased). Every branch is a direct descendant of the base.

| Merge | Branch tip | Result |
|---|---|---|
| 1 | `enpoi/update-audit` `ee1b7379a4` | clean |
| 2 | `enpoi/hotfix-1.137` `c732fdbdf5` | clean (same-file overlap resolved by ort; every added line from both sides is present, `bash -n` OK) |
| 3 | `enpoi/hotfix-sessions` `73557bc5cf` | clean |
| 4 | `enpoi/hotfix-goal` `10b2b101bf` | clean |
| 5 | `enpoi/hotfix-polish` `7f1efbfbc4` | clean |

Merged tree before fixups: `487ec73097`. Installer overlap check: every non-context
line added by `update-audit` and by `hotfix-1.137` to `scripts/install.sh` appears
verbatim in the merged file; `scripts/install.sh` parses under real bash 3.2.57.

TUI `tui-fork-spike/wt-w7`: `enpoi/wave7` was fast-forwarded to `enpoi/update-audit`
(`d939b001`) via merge commit `32e97224` (`src/i18n.ts`, `src/screens/HostUpdateScreen.tsx`).
The vendored copy `apps/enpoi-tui` already carries those two files byte-identical to
wave7; the polish lane's TUI footer change (`src/dsh-adapter/contract.ts`,
`src/screens/Chat.tsx` — `installedHarnessReleaseVersion`) is preserved. The vendored
TUI source is in sync with wave7 except for five harness-ahead files
(`session-projection.ts`, `contract.ts`, `trajectory/{guards,projection}.ts`,
`Chat.tsx`), so the re-import is a no-op on top of the harness merges.

### Fixups required by the merge (committed on `release-2`)

1. `packages/client/ui-model-selection/src/client/index.ts` — the polish picker bridge's
   `ctx.effect` returned `undefined` on the no-`window` path; return `() => {}` so the
   client compiler accepts `SyncEffect` (real typecheck failure, not caught in the fresh
   polish worktree).
2. `docs/config-catalog*`, `docs/persistence*`, `docs/tool-catalog.md`,
   `docs/subsystems/goal*`, `packages/extensions/.../{slot,api}-catalog.ts`,
   `packages/preset/.../packages.md` — regenerated (`gen-*-catalog`) after the merged
   source changes; all `verify-*-catalog --check` now pass.
3. `packages/client/ui-workspace/src/client/navigation.ts` — added the missing
   `@param excludeSessionId` JSDoc that blocked `gen-cordis-inspect-catalog`.
4. `scripts/install-profile-merge.spec.ts` — the 1.137 test asserted the old
   `VERSION="$BASE.$GITHUB_RUN_NUMBER"` workflow; updated to the polish release-count
   scheme (`PREFIX="v$BASE."`, `VERSION="$BASE.$((COUNT + 1))"`).
5. `profile/web/tests/fresh-home-boot.spec.ts` — expected role keys did not include the
   already-shipped `explorer` role; updated to the shipped five.
6. `profile/web/packages/enpoi-update-check/lib/index.js` + `.bundle-fingerprints.json`
   — rebuilt profile plugin bundle for the merged run-service change.

## 2. Gates

Node `v24.22.3` from `/data/enpoi-merge-20261127/toolchain`. `CI=true` for pnpm.

| Gate | Result | Evidence |
|---|---|---|
| Frozen install (`pnpm install --frozen-lockfile`) | PASS (2m05s) | `gates/frozen-install.log` |
| Full `pnpm run typecheck` | PASS 5/5 (141s) | `gates/typecheck3.log` |
| `pnpm run build:official` | PASS 10/10, 415 client artifacts | `gates/build-official2.log` |
| Catalogs (`verify-*catalog --check`, 13 checks) | PASS after regeneration | `gates/catalogs2.log` |
| Profile plugin build (`bash profile/web/build-plugins.sh profile/web`) | PASS | `gates/profile-build.log` |
| Mounted packages + profile template | PASS (243 names / 679 entries; clean) | `gates/verify-mounted.log`, `gates/verify-template.log` |
| Vendored TUI build (`bash scripts/build-enpoi-tui.sh`) | PASS (73M closure, 22M compiled) | `gates/tui-build.log` |
| install suites | PASS: attach-cancel, update-maintenance, update-policy, progress, self-restart, service-restart, profile-deps, two-phase; profile-merge 83/83 after the workflow-assertion fix; lefthook 41/41 (the raw first install run shows that one stale assertion before the fix) | `gates/tests-install.log`, `gates/tests-profile-merge.log`, `gates/tests-lefthook.log` |
| update-catalog / update-base / prune-release-tree | PASS | `gates/tests-update.log` |
| ui-update (7 files) | PASS 119 | `gates/tests-update.log` |
| profile `enpoi-update-check` (12 files) | PASS 232 | `gates/tests-update-check.log` |
| agent-loop + ui-model-selection (sessions lane) | PASS 79 | `gates/tests-sessions.log` |
| goal + ui-goal + schedule | PASS 1050 | `gates/tests-goal.log` |
| welcome/notice + ui-chat + ui-conversation + ui-settings (polish lane) | PASS 392 | `gates/tests-polish.log` |
| profile fresh-home-boot (polish lane) | PASS 7/7 after the role-expectation fix | `gates/tests-fresh-home2.log` |
| Bash 3.2 parse (`docker bash:3.2.57 bash -n install.sh update.sh`) | PASS | this report |
| Pruned-tree smoke (CLI version, dump-config, Web token→200) | PASS | `smoke` line: `dsh browser-open: {…"status":200…}` |

## 3. CI-style artifact (local only)

The workflow would compute `BASE = 0.2.3-enpoi.2`, and with no `v0.2.3-enpoi.2.*`
release yet, `N = 1` → **`0.2.3-enpoi.2.1`**. It is marked local: no release, draft,
tag, branch (other than `enpoi/release-2`), catalog, or stable/beta push was made.

- Artifact: `dsh-harness-0.2.3-enpoi.2.1-linux-x64.tar.gz` (442 MiB / 462,769,833 B)
- SHA-256: `396a6298acd6f20de1ef0585fb1a588a9e963040d813efed4980f4a838242807`
- Built with `DSH_CLIENT_VERSION=0.2.3-enpoi.2.1` and `DSH_CLIENT_COMMIT_HASH=<short>`,
  staged from the workspace with hardlinks, pruned by `scripts/prune-release-tree.sh`,
  smoke-booted, then tarred exactly that tree.
- The task's label `0.2.3-enpoi.2.0-rc` is represented by this local `2.1` artifact
  (the requested rc suffix is not installable as a prebuilt payload: the tree payload
  version is `0.2.3-enpoi.2`, and `release_base_version()` only strips a numeric tail).
- The local feed used for the updater proofs served
  `.../releases/download/v0.2.3-enpoi.2.{1,2,3}/…` over a loopback HTTP server with a
  bare git repo (dumb HTTP) for `git ls-remote` tag resolution.

## 4. Real-data upgrade proofs

Full command/result evidence: `tui-fork-spike/RELEASE-2-EVIDENCE/PROOFS.md`.

### A. Linux — Adam's live data (scratch copy of `~/.dsh`)

Copied live `~/.dsh` (excluding `harness/`, `.pnpm-store/`, `logs/`; logs capped at
50 MB) to a scratch prefix/home; installed the published **`v0.1.7-enpoi.2.134`**
from GitHub, then `install.sh --update` to the candidate via the local feed.

- Update exit 0; health `identity PASS`, `profile PASS`, `shim PASS`, `health PASS`
  (`service skipped` — the private install has no unit).
- Profile merge parses with **0 errors/0 warnings** (YAML core + `!!js` tag).
- **Session count: 740 → 740** top-level session dirs; API `session/list` total
  **1998** matches the live Host `127.0.0.1:3080` (1998).
- **Jarvis `session-4c2ec141…`** opened with 1139-record history and answered `PONG`
  (turn 574 completed) on a live route.
- **Retired-model rescue:** the real Mac `d87c7b11` session (retired
  `kilo/inclusionai/ling-3.2-flash:free`) healed `model/selection` to
  `kilo/particle-ai/particle-1:free` (`chain: free`) and executed its next turn.
- **Effort pill data:** `particle-1:free` advertises 6 efforts;
  `deepseek-v4.1-flash` 3.
- **No Preview notice:** stale ack `2026-08-13.1` + absent `welcomeNoticeEnabled`
  → hidden by the fork gate; shipped fresh settings write `false`.
- **Free chain / model groups:** the rescue turn used `chain: free` with live links;
  `session/modelCatalog` returned 10 provider groups.
- **`/plugin` + `/automation`:** present in the vendored TUI command registry.
- **Goal scenario:** ordinary request + two background jobs → **0 `goal/change`**,
  tools `bash,bash,job_output,job_output`, final answer with both outputs; explicit
  goal → `create active` → `complete`, 2 rounds, no idle rounds, `numbers.txt` = 1/2/3.

### B. Mac-shaped data on Linux (real fixture)

Fresh 2.134 scratch install; live overlay replaced with
`scripts/fixtures/profile-merge/mac-1.137-pre-update.yml` and the installed tree's
shipped overlay with `mac-1.137-previous-shipped.yml`; full `install.sh --update`.

- Update exit 0, health PASS; merged overlay parses **0 errors/0 warnings**.
- `tool-subagent-control/config` matches `mac-1.137-expected.yml` for all three
  presets; the added second `customSkillDirs` expression, creator `tool-schedule` and
  `role: creator` match.
- Nuance: the first `customSkillDirs` value remains the fixture's own
  `!!js "[object Object]"` (it is identical in the pre-update and previous-shipped
  fixtures); the direct merge spec (83 tests) yields the expected `cur.fixed.yml`
  semantics. This is a fixture artifact, not a merge regression — see open issues.

### C. Mac — PENDING

`macbook` (`100.97.227.64`) was offline at start and at end (tailscale “offline”, SSH
timeout). Nothing on the Mac was touched; the antigravity `NO_ADAPTER`
(6bd9f340/90fe6e1d/af4bd709) UX verification from `HOTFIX-POLISH-REPORT.md` remains
pending. Candidate `ui` bundle was not exercised there.

### D. Access checks (scratch candidate Host)

- 127.0.0.1 token → `303` + cookie; cookie `/` → `200` (`Enpoi Harness`).
- `localhost` token → `303` + cookie; `/` → `200`.
- WS `/api/remote.mux`: no auth `401`, cookie `101`, foreign Origin `403`,
  same-origin `101`.
- Tailnet: private `tailscale serve --https=8447` → MagicDNS HTTPS `200`; tailnet IP
  path with MagicDNS SNI `200`; token→cookie→`200`; route removed afterwards.

### E. Update UX

Fresh scratch home (so `home/harness` is the real prefix), candidate Host attached on
`127.0.0.1:34140`, then a **CLI** `dsh update` to a local later tag.

- One run id (`1796336458-2744586`); uploader observed `preparing` steps 2→6→7 then
  `applying` step 8 (switch) → 9, with live `lastLine`/`logTail` progress at each poll.
- The record carries the service-restart line; the Web/TUI restarting notice is driven
  by the `applying` phase. No service unit existed, so no process restart happened.
- Reconnect after switching `current` and restarting the Host: HTTP `200`,
  `session/list` OK, status version `0.2.3-enpoi.2.3`.
- TUI attach was **not** exercised (no safe scratch attach path here); the Web surface
  was attached. Service-managed restart/reconnect was not exercised (`--no-service`).

## 5. Open issues / residual risks

1. **F3 (carried):** applying an update from a plain terminal or a detached Web/TUI run
   while an agent turn is running in the service still interrupts that turn; the
   surfaces now warn, but there is no automatic deferral for the outside path. Do not
   start an update during an active turn on the live server.
2. **F6/F7 (carried, low):** pointless reload-watch polling after a terminal success;
   macOS system `curl < 7.71` does not understand `--retry-all-errors` (modern macOS is
   fine).
3. **Proof B fixture artifact:** the Mac fixtures carry `!!js "[object Object]"` for
   the first `customSkillDirs`; the full installer preserves it as an operator value,
   while the direct merge spec produces the expected expression. The shipped candidate
   profile is correct; re-capture the Mac pre-update fixture from the real Mac if a
   byte-perfect full-path assertion is wanted.
4. **Proof E scope:** TUI attach and the systemd/launchd restart/health path were not
   exercised (private `--no-service` install); manual Host boot + HTTP probes were used
   instead. Re-run E on a scratch unit (or the supervised live switch) before relying
   on the restart-notice UX.
5. **Update-check prefix resolution:** the plugin resolves the install prefix from
   `<DSH_HOME>/harness/install-state.json`, i.e. it assumes `DSH_HOME == prefix` (the
   shipped layout). With a split `--prefix`/`--dsh-home` scratch install it reports
   `version: ""` and cannot see the run marker; the proof used the shipped layout.
6. **Proof C pending** until the Mac returns.
7. Live service `127.0.0.1:3080` was only read for the session-count comparison; it was
   not updated or restarted.

## 6. Publish steps (not executed)

1. On `enpoi/release-2`, confirm `git status` clean and the gates above still green.
2. Push the release branch: `git push enpoi enpoi/release-2`.
3. Fast-forward `stable` and `beta` to `enpoi/release-2` (both point at the same commit;
   the workflow triggers on `stable` only) and push both. **Do not force.**
4. The release workflow computes `v0.2.3-enpoi.2.1` (first release of base
   `0.2.3-enpoi.2`), builds linux-x64 + darwin-arm64 + darwin-x64, assembles
   `SHA256SUMS`, publishes, and updates the `catalog` branch + release catalogs.
5. Push the TUI: `git -C tui-fork-spike/wt-w7 push enpoi-tui enpoi/wave7` (fast-forward
   `main` only after the harness release is verified).
6. Re-run the production install/update smoke and the Mac (proof C) against the
   published tag; then update the live server in an idle window per
   `LIVE-SWITCH-RUNBOOK.md`.
