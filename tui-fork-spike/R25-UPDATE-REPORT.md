# R25 — Live update 2.3 → 2.4 root causes and structural fix

Date: 2026-12-05 · Branch: `enpoi/r25-update` (local only; stable/beta not pushed)
Base: `enpoi/stable` `c501aac18f` · Worktree `work/release/wt-25c`
Toolchain: Node `v24.22.3`, pnpm `11.28.5`, frozen install with
`/data/enpoi-merge-20261127/toolchain/cache/pnpm`.
No Oracle. Live `~/.dsh`, `~/.dsh-worker`, units, and `~/Jarvis_V2` were not
written. Scratch unit/home/prefix lived under `/tmp/opencode/r25` and were
removed after the proofs.

Raw evidence: `tui-fork-spike/R25-UPDATE-EVIDENCE/`
(`before-fix-old-installer-update.log`, `run1..3-*`, `timeoutnan-trace-before.log`,
`worker-adopt.log`).

## 1. Root causes of the live update

Live evidence: `/data/enpoi-merge-20261127/backups/pre-2.4-20261205-011839/update.log`
and `journalctl --user -u dsh-web` 01:24–01:27 UTC.

### 1.1 The old Host did HMR work during the switch

The installer refreshed and rewrote the **live profile** (`prepare_profile`),
ran `pnpm install`/migrations, and swapped `harness/current` while the 2.3 Host
was still running and watching that profile. HMR therefore observed the
installer's writes as editor changes and started a profile reconcile in the
middle of the switch.

The reconcile restarted plugins; those restarts ran inside
`Hmr.runExclusive`, whose `AsyncLocalStorage` flag propagates into timers the
restarted plugins create. A later `enpoi-capabilities` `probeAll` timer then
called `settings.mutate → config-editor.edit → hmr.runExclusive` from the
*inherited* transaction context:

```text
01:25:09 dsh: fatal load failure: Error: HMR transactions cannot be nested
    at Proxy.runExclusive (packages/boot/hmr/lib/index.js)
    at Proxy.edit (packages/boot/config-editor/lib/index.js)
    at Proxy.write (packages/settings/settings/lib/index.js)
    at Proxy.mutate (...)
    at probeAll (profiles/web/packages/enpoi-capabilities/lib/index.js)
```

That is the "two transactions nested": the config-editor transaction and the
leaked-context transaction created by a plugin timer. The rejection was
unhandled, so the fail-loud handler exited the Host.

### 1.2 Who held `package.json.lock`

The 2.4 boot at 01:25:41 died at 01:26:08 with:

```text
FileLockError: atomic-write: timed out waiting for the writer lock at
~/.dsh/profiles/web/package.json.lock
  at withFileLock (...) at async run (packages/boot/config-editor/lib/index.js)
  at async Proxy.edit ... at Proxy.mutate (settings)
```

This is the same `probeAll → settings → config-editor.edit` path. The lock was
held by the old install generation while it was still reconciling/shutting down
(same-process cross-chain contention is also possible once the new tree's
reconcile starts while an older write chain is still alive). The waiter only
proved death by `kill(pid, 0)`, which succeeds for a zombie and says nothing
about a process that is draining a SIGTERM.

### 1.3 The 21 s stop and the duplicate restart

`Stopping dsh-web` at 01:25:20 completed at 01:25:41 — 21 s is systemd's
graceful SIGTERM drain of the Host (HMR dispose waiting its operations and
session/persistence drains), not HMR itself.

The update then emitted **two** restarts: `ensure_service` probed/restarted the
unit, and step 8 unconditionally called `restart_service` *after* the backfill
(log: `projection backfill run failed` then `service: restarting`). The
backfill was also run before the restarted runtime existed, so it could not
reach it.

### 1.4 TimeoutNaNWarning

The warning is not from the installer or from the schedule driver. Tracing the
scratch 2.4/2.5 Host with `NODE_OPTIONS=--trace-warnings` produced:

```text
TimeoutNaNWarning: NaN is not a number.
  at new Timeout (node:internal/timers)
  at setTimeout (node:timers)
  at mcp-client/lib/index.js  (withDeadline)
  at McpGeneration.finish  ← McpGeneration.close ← connectGeneration
```

`withDeadline` passed `Math.max(1, remainingMs)` to `setTimeout`; when an MCP
close budget is missing/`NaN`, `Math.max(1, NaN)` is `NaN`, so Node warns and
arms a 1 ms timer.

## 2. Structural fixes

### HMR (`packages/boot/hmr/src/index.ts`)

- The installer now leaves a marker (`$DSH_HOME/.dsh-installer-writes` and
  `<profile>/.dsh-installer-writes`) for the whole profile-write/switch window.
  `runExclusive` waits (bounded, unref'd) for the marker to disappear before
  running any reload, so a live Host ignores installer writes instead of
  reconciling against half-written files.
- `reconcileProfile` runs the `recomposeProfile` (plugin stop/start) under
  `AsyncLocalStorage.exit`, so timers created by restarted plugins no longer
  inherit the HMR transaction flag. This removes the false "nested transaction"
  from later `probeAll` writes; genuine same-chain nesting still rejects.

### Update sequence (`scripts/install.sh`)

One sequence for the direct (out-of-session) path:

```text
stop unit  →  write profile/migrations  →  switch current  →  start once
           →  wait healthy (180 s)  →  projection backfill  →  self-check/health
```

- New `stop_service_for_update` stops the unit before `prepare_profile`, with a
  bounded inactive wait. If it cannot stop, the update aborts **before**
  writing the profile.
- New `start_service_after_update` performs the single `daemon-reload` + start
  after the switch. The post-start wait uses `web_health_probe` with a 180 s
  budget and never restarts the unit; the post-update health proof owns the
  rollback decision. The old `ensure_service` + unconditional
  `restart_service`-after-backfill pair is gone from this path.
- The staged `--apply` path uses the same stop/start; it still falls back to
  `restart_service` when no stop was performed (no unit / in-service).
- The EXIT trap removes the marker and restarts a unit that was stopped when a
  failure lands between stop and start.
- The in-service path (update launched from inside the unit) keeps the
  after-turn deferral: `delegate_service_restart` runs after the result is
  reported. The marker keeps its own profile writes from triggering HMR.

### Locks (`packages/util/atomic-write/src/index.ts`)

- `releaseProcessLocksSync()` removes every lock this process still holds and is
  called from the CLI's graceful dispose, so a SIGTERM stop releases the writer
  lock instead of leaving it for the next boot.
- A `process.once('exit')` hook covers normal completion/`process.exit()`.
- `holderExited` now treats a Linux **zombie** (`/proc/<pid>/stat` state `Z`/`X`)
  as exited, so a lock naming a dead-but-unreaped process is reclaimed
  immediately instead of waiting for the timeout.

### MCP timeout (`packages/mcp/mcp-client/src/deadline.ts`)

`withDeadline` clamps a non-finite budget to 1 ms explicitly. No more
`setTimeout(NaN)`/`TimeoutNaNWarning` on MCP teardown. A defensive finite guard
was also added to the schedule driver's next-wake computation and to the
foreground question timer, which had the same `Math.max(0, NaN)` shape.

### Worker adopt (`apps/cli/src/worker.ts`, `scripts/install.sh`)

- `dsh worker adopt [--home] [--unit] [--port]` records an existing worker in
  `install-state.json` without reseeding, rewriting, or restarting anything.
  It validates that the unit and home exist, keeps an existing port unless one
  is supplied, and otherwise reads `--port` from the unit.
- `dsh update` warns when an `enpoi-worker*.service` unit exists that the state
  does not record, and prints the exact adopt command.

## 3. Before / after

### Before (live 2.3 → 2.4, cited above)

```text
! WARNING: service: dsh-web.service is loaded but the Web UI did not answer; retrying once
... switch: current → 0.2.3-enpoi.2.4
... projection backfill run failed (continuing)
... service: restarting dsh-web.service
01:25:09 fatal load failure: Error: HMR transactions cannot be nested
01:26:08 fatal load failure: FileLockError: ... package.json.lock
(TimeoutNaNWarning on every boot)
```

A scratch replay with the **old 2.4 installer** (`before-fix-old-installer-update.log`)
reproduced the old ordering and the TimeoutNaN warning but not the HMR fatal:
the live fatality depends on a plugin timer created during an earlier HMR
reconcile, which the copied scratch profile did not recreate in that one run.
The live journal remains the authoritative before-fix evidence.

```text
[8/9] switch, service and backfill
  ℹ switch: current → 0.2.3-enpoi.2.5
  ℹ projection backfill: dsh-projections-backfill.mjs
  ℹ service: restarting dsh-r25test.service     ← after the backfill
  ! WARNING: restarting ... interrupts any agent turn
```

### After (new installer, scratch systemd unit, copied 282 MB live profile)

Three independent runs: fresh published `v0.2.3-enpoi.2.4` install (real
`dsh-r25test.service`, port 3391) → copy of `~/.dsh/profiles/web` → update with
the new installer to a locally packed candidate.

| run | target | rc | fatal lines | unit starts | unit stops | TimeoutNaN | health | backfill |
|---|---|---|---|---|---|---|---|---|
| 1 | `0.2.3-enpoi.2.5` | 0 | 0 | 1 | 1 | 0 | PASS | no failure |
| 2 | `0.2.3-enpoi.2.6` | 0 | 0 | 1 | 1 | 0 | PASS | no failure |
| 3 | `0.2.3-enpoi.2.7` | 0 | 0 | 1 | 1 | 0 | PASS | no failure |

Run 1 log shape:

```text
[8/9] switch, service and backfill
  ℹ switch: current → 0.2.3-enpoi.2.5 (atomic symlink replace)
  ℹ backfill: projection status and run
  health: identity PASS — current=0.2.3-enpoi.2.5 marker=… state=… cli=…
  health: web PASS (HTTP 200 on 127.0.0.1:3391)
  health: service PASS (dsh-r25test.service)
  health: PASS
```

Run 1 journal window: one `Stopping`/`Stopped`, later one `Started`, no `fatal`,
no `FileLockError`, no `TimeoutNaNWarning`. TimeoutNaN before the deadline guard:
`timeoutnan-trace-before.log` shows the full stack; after the guard the same
scratch Host ran >3.5 minutes with **0** warnings.

Candidate artifact kept: `work/release/dsh-harness-0.2.3-enpoi.2.5-linux-x64.tar.gz`
(+ `.sha256`).

### Worker adopt proof

Run against the scratch install (never the live worker):

```text
dsh worker: adopted /tmp/opencode/r25/wh
  unit:  enpoi-worker-r25test.service
  port:  3299
  state: /tmp/opencode/r25/prefix/harness/install-state.json
```

and the update printed the unrecorded `enpoi-worker.service` hint shown above.

## 4. Gates

| Gate | Result |
|---|---|
| `pnpm run typecheck` | PASS (5/5; rerun after the MCP fix) |
| `pnpm run build:official` | PASS (10/10) |
| install/update specs (`install-*`, `update-*`, 15 files) | PASS (391/391 after spec updates) |
| HMR / atomic-write / MCP client / worker suites | PASS (376/376) |
| `bash -n scripts/install.sh` (bash 3.2 docker) | PASS |

## 5. F3 — updates with a turn running

- In-session updates (launched inside the managed unit) still complete every
  durable step first and delegate the restart after the turn; that path was
  unchanged and remains the safe one.
- Out-of-session updates now stop the unit **before** touching the profile and
  wait for systemd's graceful stop. The observed 21 s stop is that drain. An
  active turn is still aborted with the normal `AbortError`/`turn/end`
  `aborted` closers; no new turn-parking queue was added. For a turn that must
  finish, `dsh restart --after-turn` remains the operator path.
- The structural win for F3 is that the Host is no longer reconciling plugins
  under a running turn while the installer rewrites its profile, which is what
  produced the nested-transaction crash and the long sub-agent stalls.

## OBSERVATIONS & BUGS

1. **`ensure_service_loaded` still restarts a slow starter.** A heavy profile
   can take >60 s to answer on a cold start; the generic helper warns
   "did not answer; retrying once" and restarts. The update path now bypasses
   that restart with a 180 s `web_health_probe`, but fresh installs still use
   the 60 s helper and can double-start a heavy first boot.
2. **HMR context cleanup is scoped to `recomposeProfile`.** Other transaction
   phases that start fibers (`planReplacement`, `stopPlanned`) could still leak
   the flag into timers they create. The observed leak is closed; a future
   `AsyncLocalStorage.exit` audit of every plugin-start path is worthwhile.
3. **Genuine nested `runExclusive` still rejects.** That is intentional to avoid
   self-deadlock, but any caller that starts a plugin timer inside a transaction
   and later calls `runExclusive` from it will still fail loudly rather than
   queue. Only the plugin-timer leak was fixed.
4. **Zombie detection is Linux-only.** macOS/Windows still rely on
   `kill(pid, 0)`/Windows file semantics; a stopped-but-unreaped owner there can
   still consume the wait budget.
5. **SIGKILL cannot release a lock.** `releaseProcessLocksSync` covers graceful
   SIGTERM/exit and zombie takeover covers the next boot; an uncatchable kill
   still leaves a complete record that the next waiter reclaims by PID probe.
6. **The update worker hint is prefix-global.** A scratch update on a machine
   with a live `enpoi-worker.service` prints the live unit in the hint (as the
   scratch run showed). It is a warning only and never touches that unit.
7. **F3 residual:** an out-of-session update still aborts a running turn. No
   automatic park/drain-before-restart was added; the warning and
   `dsh restart --after-turn` remain the operator controls.

## 6. R25 update follow-up — stray profile sources, stale "from" version, honest failure

Date: 2026-12-05 · Branch: `enpoi/r25-update` · No live `~/.dsh`, units,
`~/Jarvis_V2`, stable or beta refs were written or pushed. Scratch proof lived
under `/tmp/opencode/r25fix` and was removed after the run.

### 6.1 Bug 1 — update aborted at plugin verification over a stray source file

Live symptom (server 2.3→2.4 and Adam's PC 2.1→2.4):

```text
[7/9] Verifying Enpoi profile plugins
FAIL enpoi-custom-tools  — esbuild not found; cannot rebuild (source inputs changed)
! WARNING: migrations failed before switching; 0.2.1 remains active
```

A leftover `profiles/web/packages/enpoi-custom-tools/src/contracts.d.ts` (an old
manual edit / pre-manifest release) is not shipped by the release, so it changed
the source-input fingerprint. The verifier then wanted a rebuild, but a prebuilt
install carries no esbuild, so the whole update aborted even though the shipped
`lib/index.js` was intact.

Structural fix:

- `scripts/install.sh` — `quarantine_profile_package_strays` runs during the
  refresh (after `copy_profile_tree`, before any verification). Shipped
  `packages/<name>` trees are release-owned: every file absent from the staged
  shipped tree is moved to
  `$DSH_HOME/backups/profile-strays-<ts>/packages/<name>/<path>` with a log
  line. Installer sidecars (`*.dsh-shipped-*`, `*.user-*`) and operator-only
  packages are left alone. The live shipped inputs stay in place.
- `profile/web/build-plugins.sh` — when the fingerprint is stale **and esbuild
  is unavailable**, and `DSH_SHIPPED_PROFILE` names the release's shipped
  profile tree, `check-bundle` first proves the prebuilt artifacts (output hash,
  build flags, producer declarations) are intact. It then reconciles sources
  against the shipped tree: a genuine user-edited shipped file is moved to
  `<file>.user-<ts>` and the shipped copy restored; any stray source is moved
  aside the same way. The prebuilt `lib` is kept and the update continues with
  a clear `WARN`. A missing or tampered prebuilt still fails exactly as before.
- `profile/web/scripts/profile-bundle-fingerprint.mjs` — new `check-bundle`
  (artifact-only verification) and `reconcile-sources` (preserve + restore)
  commands. The ordinary `check` still compares only shipped inputs after the
  quarantine, so prebuilt verification no longer depends on untracked files.
- `scripts/install.sh` passes `DSH_SHIPPED_PROFILE=<HARNESS>/profile/<name>` to
  the verifier so it always has the target release's source baseline.

Tests: `scripts/install-profile-strays.spec.ts` (quarantine/backup/no-op) and
`scripts/profile-build-freshness.spec.ts` (stray + user-edited shipped file,
both with no esbuild; tampered prebuilt still fails). Real scratch proof:
install 2.3 from the published tarball → plant
`enpoi-custom-tools/src/contracts.d.ts` → update to a candidate 2.5 tree built
from this worktree (no esbuild on the scratch prefix). Result:

```text
[6/9] profile: web
! WARNING: profile refresh: quarantined stray file packages/enpoi-custom-tools/src/contracts.d.ts
           (not shipped by this release) -> .../dsh/backups/profile-strays-20261205-114751/packages/...
[7/9] ... Installing Enpoi profile dependencies ... ✓ (7s)
      ⏳ Verifying Enpoi profile plugins...  ✓ Verifying Enpoi profile plugins (3s)
[8/9] switch: current → 0.2.3-enpoi.2.5; [9/9] health: PASS
update rc=0        esbuild-not-found lines: 0
```

### 6.2 Bug 2 — the Web dialog named an old version as the installed one

The update dialog's `{current} → {target}` line comes from the update-check
plugin's `status.current.version`. `readInstallIdentity` trusted
`install-state.json.version` first. When the state file lagged the active tree
(or was hand-edited/old), the dialog could label the update as starting from a
much older release (e.g. `0.2.3-enpoi.1.137`) although the running tree was
`0.2.3-enpoi.2.1`.

Fix (`profile/web/packages/enpoi-update-check/src/catalog.ts`): mirror the
installer's own "symlink is truth" rule. The version now comes from
`harness/current` and that tree's `.dsh-install-complete` marker (a source-build
suffix is reduced to the marker base), then from `install-state.json`, then the
`package.json` fallback. The marker's commit is used when consistent, so the
commit-match "current" rule also sees the active tree. Tests in
`tests/catalog.spec.ts` cover a stale state file, an inconsistent in-tree
marker, and a source-build directory.

### 6.3 Bug 3 — generic mismatch instead of the installer's real failure

When a run died and the install version did not match the target,
`reconcileRunRecord` produced only:

```text
the prepare run is no longer running and the install version (…) does not match the target (…)
```

`profile/web/packages/enpoi-update-check/src/run.ts` now extracts the
installer's last explicit failure line from the log tail (hard `FAIL`/`✗ ERROR`
first, then softer `… failed`; success rows and `(continuing)` warnings skipped)
and prefixes the generic context with it, e.g.:

```text
FAIL enpoi-custom-tools  — esbuild not found; cannot rebuild (source inputs changed)
  — the prepare run is no longer running and the install version (0.2.3-enpoi.2.1) does not match the target (0.2.3-enpoi.2.4)
```

The Web failure surface already renders `reason`; the footer now labels the
fresh-prepare action **Retry** for a failed run (cancelled runs keep "Update
now"). `packages/client/ui-update/tests/update-indicator.client.spec.tsx` was
updated for the label.

Two pre-existing stale assertions in the install/update lane were aligned with
the current engine behaviour: the single-start regex now expects
`start_service_after_update`, and the rollback log assertion matches
`install-state.json rewritten for 1`.

### 6.4 Gates

| Gate | Result |
|---|---|
| install/update specs (`scripts/install-*`, `scripts/update-*`, 17 files) | PASS (426/426) |
| update-check + ui-update + profile freshness + stray specs | PASS (140/140) |
| `pnpm run typecheck` | PASS (5/5) |
| `pnpm run build:official` | PASS (10/10) |
| `bash -n scripts/install.sh` (bash 3.2 docker) | PASS |
| `bash -n profile/web/build-plugins.sh` (bash 3.2 docker) | PASS |
| Real scratch update 2.3 → candidate 2.5 with planted stray, no esbuild | PASS (rc 0, health PASS) |
