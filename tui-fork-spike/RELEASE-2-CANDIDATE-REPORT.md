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

- Artifact: `dsh-harness-0.2.3-enpoi.2.1-linux-x64.tar.gz` (442 MiB / 462,798,511 B
  after the Section 7 rebuild)
- SHA-256: `bbaa8725673a434338817988aef90543f30edda1e7902166a37e10bfa7387f4c`
  (the pre-fix artifact built at `2ed05a33a6` was `396a6298acd6…`; superseded by the
  `3c123588cb` rebuild described in Section 7)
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
   start an update during an active turn on the live server. Verified on the scratch
   service in Section 7.5: the warning printed and the `sleep` turn was aborted
   (`AbortError`, `turn/end` reason `aborted`/`disposed`).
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
   on the restart-notice UX. **Section 7 now exercises a real scratch systemd unit**
   (rewrite, daemon-reload, Node 24, HTTP health, rollback, Web progress/reconnect);
   only the TUI's intermediate step frames were not captured.
5. **Update-check prefix resolution:** the plugin resolves the install prefix from
   `<DSH_HOME>/harness/install-state.json`, i.e. it assumes `DSH_HOME == prefix` (the
   shipped layout). With a split `--prefix`/`--dsh-home` scratch install it reports
   `version: ""` and cannot see the run marker; the proof used the shipped layout.
   Reproduced in Section 7.3/7.7 on the split scratch install (bridged with a
   `home/harness` → `prefix/harness` link for the UI proof).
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

## 7. Service-path proof on Linux (scratch systemd unit)

Date: 2026-12-03/04 · Candidate: `enpoi/release-2` at `3c123588cb` (base `2ed05a33a6`)
· Node: `/data/enpoi-merge-20261127/toolchain/node-v24.22.3-linux-x64/bin`
· No Oracle · live `~/.dsh`, `~/.local/bin`, `dsh-web.service`,
`dsh-tailnet.service`, `~/Jarvis_V2`, `~/assistant_v2` untouched.

Raw evidence: `tui-fork-spike/RELEASE-2-EVIDENCE/service-path/`. All scratch state
lived under `/data/enpoi-merge-20261127/scratch-r2svc` and was removed afterwards.

### 7.1 Scaffold

| Piece | Value |
|---|---|
| Prefix | `/data/enpoi-merge-20261127/scratch-r2svc/prefix` |
| `DSH_HOME` | `/data/enpoi-merge-20261127/scratch-r2svc/home` |
| `bin-dir` | `/data/enpoi-merge-20261127/scratch-r2svc/bin` |
| Unit | `dsh-r2test.service` (user) |
| Port | `3187` (loopback; live `dsh-web` on 3080 untouched) |
| Feed | loopback bare git repo + `releases/download/...` assets |

`DSH_HOME` was seeded from live `~/.dsh` with `rsync -a`, excluding `harness/`,
`.pnpm-store/`, `backups/`, `cache/`, `runtime/`, `dsh-compressor/`,
`file-history/`, and `logs/` (no live byte was written; only read).

Installing 2.134 with a service cannot bind 3080 while live `dsh-web` owns it, so
the first 2.134 install ran `--no-service`; the scratch unit and two drop-ins were
then created **by hand in the exact live shape** (`ExecStart` via
`/home/adam/.local/share/nvm/v22.22.2/bin/node`, a `PATH`/`HOME`/`USER` drop-in,
`--trusted-host` entries, a lock cleanup drop-in, and a scratch-only
`30-r2port.conf` that keeps the private port 3187). A second 2.134 install with
`--service-unit dsh-r2test.service` recorded `serviceInstall: true` and health-checked
the running unit. Pre-update state: `pre-update-state.txt` (running exe = nvm Node 22,
HTTP 401).

### 7.2 Positive update — published 2.134 → candidate 2.1

`install.sh --update --service-unit dsh-r2test.service` against the local feed
(`v0.2.3-enpoi.2.1`), `DSH_WEB_PORT=3187`, `--no-tailnet`, with a tailscale shim that
only reports the real host's identity (it never mutates `tailscale serve`).

- `service: rewriting dsh-r2test.service to the managed Node runtime
  <prefix>/runtime/node/current/bin/node`; the unit file now names the managed Node 24
  binary and the install-state records the same node.
- `systemctl --user show` reports the loaded `ExecStart` with the managed runtime
  (proves `daemon-reload` ran after the rewrite); the running `MainPID` exe is
  `/data/enpoi-merge-20261127/toolchain/node-v24.22.3-linux-x64/bin/node`.
- Trusted hosts are preserved on the rewritten unit: `100.122.163.25`,
  `100.122.163.25:3080`, `serverlocal`, `serverlocal:3080`,
  `serverlocal.pike-acrux.ts.net`, `serverlocal.pike-acrux.ts.net:8443`.
- Both drop-ins and `30-r2port.conf` survived; the effective argv serves port 3187,
  `ActiveState=active`, `NRestarts=0`, HTTP `401` on `127.0.0.1:3187`
  (`post-update-managed-unit.txt`).
- Health: identity PASS, web PASS, service PASS, profile PASS, shim PASS; no rollback.

**Attach:** a second terminal ran `dsh update` while the run was live. It printed
`[8/9] switch, service and backfill (attached — 0.2.3-enpoi.2.1)` and followed the
same run to success (`attach-2.1.log`); it did not start a second update.

### 7.3 Web and TUI surfaces

- Web: `updateCheck/run` returned the live terminal-started run (runId
  `1796339553-2811880`) with `phase: preparing`→`applying`, step/step, `lastLine` and
  `logTail`; after the service restart the same RPC re-authenticated and returned
  success. A second successful update (rebuilt artifact, tag `v0.2.3-enpoi.2.2`)
  showed `SUMMARY {"sawProgress":true,"sawApplying":true,"sawRestartNotice":true,
  "reconnect":true}` (`web-poll-f3.log`, `web-poll-2.2-good.log`).
- TUI: `dsh tui --resume <session>` attached and stayed interactive; during an update
  its status line showed `Restart to update 0.2.3-enpoi.2.2` and the `/update` screen
  renders `phase`, `step/steps` from the same Remote. After the rollback a fresh
  `dsh tui --resume` connected again (`tui-f3.log`, `tui-post-reconnect.log`,
  `tui-update-screen.log`). Caveat: because the local cache made the switch land in
  ~3 s, the TUI's first frame caught the restart banner, not the intermediate
  step-progress frames; step progress was captured on the Web RPC surface.

### 7.4 Negative test — broken new tree, health FAIL, automatic rollback

A second tag (`v0.2.3-enpoi.2.2`) shipped the same tree with
`packages/host/webserver/lib/index.js` corrupted (invalid JS). CLI self-check passes
(`--version`/`--help`/`--dump-default-config`), but the Host cannot boot.

- Update switched to 2.2, rewrote the unit, restarted; identity/profile/shim PASS,
  `health: web FAIL (no HTTP answer on 127.0.0.1:3187 after 40s)`, service FAIL.
- Rollback: `rolling back to 0.2.3-enpoi.2.1`, previous unit restored, service
  restarted on 2.1; final `NRestarts=0`, HTTP `401`, `dsh --version` =
  `0.2.3-enpoi.2.1`; failed tree archived as `0.2.3-enpoi.2.2.failed-*`
  (`update-2.2-broken.log`, `update-f3-broken.log`).
- The first negative run exposed a real gap: a systemd user unit has no
  `StandardOutput` target, so `web_log_tail` printed **no** crash tail when the Host
  died before writing `$DSH_HOME/logs/web.log` (only `service FAIL`). Fixed in
  `3c123588cb` (journal fallback); the re-run shows
  `health: last 20 line(s) of journalctl --user -u dsh-r2test.service:` followed by
  the fatal load failure and systemd exit lines.

### 7.5 F3 — update during a live agent turn

Session created on the scratch Host, model selected `opencode-go/deepseek-v4.1-flash`,
prompt asked the bash tool to `sleep 180; echo LONG-TURN-DONE`. While the turn was
running, an update was started from the terminal.

- The terminal printed the warning:
  `service: restarting dsh-r2test.service now interrupts any agent turn still running
  in it; run 'dsh restart --after-turn' if a turn must finish first`.
- The turn was not deferred: the restart killed it. The session recorded
  `tool/result` with `Error: tool call aborted` (`AbortError`, code `ABORTED`) and
  `turn/end` with reason `aborted`/`disposed` (`f3-watch.log`). This is the carried F3
  behaviour (warn, do not defer) now verified on the service path.

### 7.6 Bug fixed in this pass

`scripts/install.sh` `web_log_tail` now falls back to
`journalctl --user -u "$SERVICE_UNIT" -n N --no-pager` when the web log is absent or
empty (launchd keeps its plist `StandardOutPath`). New spec in
`scripts/install-service-restart.spec.ts` (17/17 pass). Committed and pushed to
`enpoi/release-2` only as `3c123588cb`; **stable/beta were not pushed**.

Rebuilt artifact: `dsh-harness-0.2.3-enpoi.2.1-linux-x64.tar.gz`,
462,798,511 B, SHA-256
`bbaa8725673a434338817988aef90543f30edda1e7902166a37e10bfa7387f4c`
(`build:official` 10/10, pruned-tree smoke boot PASS; the new artifact's
`scripts/install.sh` carries the journal fallback). A successful update to the
rebuilt tree's sibling tag (`v0.2.3-enpoi.2.2`) re-ran the full service path:
health PASS, HTTP 401, managed Node 24, `NRestarts=0`.

### 7.7 Observations / residual risks

1. `dsh service install` hardcodes `MANAGED_PORT = 3080`; the update rewrite therefore
   changes a unit's custom `--port` back to 3080. Live uses 3080 so this did not affect
   the live shape; the scratch proof kept 3187 with a drop-in. If managed units must
   support another port, preserve the unit's port in `resolveUnit`/service install.
2. Open issue #5 is reproduced: the update-check plugin resolves the prefix only from
   `<DSH_HOME>/harness/install-state.json`. With a split `--prefix`/`--dsh-home`
   install it cannot see `.update-run.json`, so Web/TUI show the persisted record
   instead of the live run. The scratch UI proof linked `home/harness` →
   `prefix/harness`. A real fix should carry the prefix (env/state hint) instead of
   assuming `DSH_HOME == prefix`.
3. TUI per-step progress was not captured in the first 3 s (see 7.3); the TUI update
   screen and the restart banner were exercised, and the Web surface proved the live
   step stream and reconnect.
4. Linux service health failures now name the crash (journal), matching launchd's
   plist log path.
5. Live `dsh-web` was only read (`systemctl --user cat`) for the unit shape; the
   tailscale shim avoided any `tailscale serve` mutation. No live service was
   restarted, updated, or disabled.

### 7.8 Cleanup

The scratch unit was stopped, disabled, removed, and `systemctl --user daemon-reload`
was run; the scratch prefix/home/bin, feed, archives, and `/tmp` extracts were
deleted. The kept artifact is the rebuilt one in `work/release/` with the hash above.
