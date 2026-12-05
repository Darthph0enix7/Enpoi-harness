# Release 2.5 — integration, Remote-connection model, R25 fixes

Date: 2026-12-05 · Branch `enpoi/release-2.5` (pushed to `enpoi/enpoi/release-2.5` only)
Base: `enpoi/stable` = `c501aac18f` (published/live `0.2.3-enpoi.2.4`)
Clone: `/data/enpoi-merge-20261127/work/release/harness` · Worktree `work/release/wt-r25`
Toolchain: Node `v24.22.3`, pnpm `11.28.5`, frozen install,
`--cache-dir /data/enpoi-merge-20261127/toolchain/cache/pnpm`. No Oracle.
Hard safety: scratch `DSH_HOME`/units only. Live `~/.dsh`, `~/.dsh-worker`, live
units, tailscale serve, `~/Jarvis_V2`, `~/assistant_v2` were never written. A
PATH `systemctl` wrapper refused `dsh-web.service`/`enpoi-worker.service`; every
proof unit was `dsh-r25*`. Stable/beta were not pushed.

## 1. Merges (never rebased)

| lane | commit | merge |
|---|---|---|
| `enpoi/enpoi/r25-update` | `d1d6942079` | `568748f8a2` |
| `enpoi/enpoi/r25-sidebar` | `3ed546640c` | `d8b4ab15ea` |
| `enpoi/enpoi/r25-connections` | `14ee40b0cf` | `5da7985708` |

Reports read: `tui-fork-spike/R25-UPDATE-REPORT.md`,
`R25-SIDEBAR-REPORT.md`, `R25-CONNECTIONS-REPORT.md`. Then worktrees
`wt-25a`, `wt-25b`, `wt-25c`, `wt-r24` were removed with
`git worktree remove --force` (see §7).

## 2. Adam's Remote-connection model (authoritative)

The switch formerly labelled **LAN access** is now **Remote connection**,
default **OFF**, renamed in Web, CLI, TUI and all 8 locales, with helper text
explaining the model.

- **OFF** — the Host serves only its own user: loopback, and (when Tailscale
  serve exists) the operator UI over Tailscale. Device-to-device is refused
  over **LAN and Tailscale**: invite creation, `/request` join, pair polling,
  sealed `/api/peer` calls from pairs, sync, and cross-device approvals all
  return `Remote connection is off on <device>`. The Pair/Sync sections render
  a disabled one-line hint. The local loopback fleet worker
  (`127.0.0.1`, Jarvis `enpoi-worker`) is **not** gated: `/api/peer/*` keeps a
  loopback-authority exception, and the worker never uses the pairing routes.
- **ON** — device-to-device is enabled and the LAN listener is added; a served
  Tailscale delivers it over LAN **and** Tailscale, unserved over LAN only.
- **Chip**: `Local only` / `Tailscale (UI only)` / `LAN` / `LAN + Tailscale`.

Implementation: `packages/api/peer/src/connections/service.ts` gates the
pairing routes unconditionally on the switch and `/api/peer/*` by
switch + non-loopback authority (`remoteGateRefuses`, `isLoopbackAuthority`);
`packages/host/connections` owns the switch (`unwrapVolatile`); the client
`connectionReach` derives the four chips and `reconnectAddress` picks a
tailnet/loopback URL when the switch is turned off from a LAN origin.
Tests: `packages/api/peer/tests/connections-remote-gate.spec.ts` (all four
remote × tailscale combinations at the routing level) and
`packages/client/remote-connection/tests/connections-remote-model.client.spec.ts`
(the four Web chips + LAN→tailnet/loopback redirect).

## 3. R25 integration fixes

From R25-CONNECTIONS-REPORT:
1. `connections/status-changed` no longer re-enters the probe: the emitter
   compares a stable signature that omits the per-probe `updatedAt`
   (`statusSignature`, test `status-signature.spec.ts`).
2. `unwrapVolatile()` helper + honest `Config.remote.enabled` type
   (`Volatile<boolean> | boolean`).
3. Per-seat `enpoi-connections` mounts share one endpoint/health timer per
   Host (`registerHostTimers`, keyed by connections dir).
4. `notifyRekey` seals with the **sender** device id.
5. Health probe treats 2xx/3xx/401/403 as reachable.
6. Turning Remote off from a LAN origin redirects to a tailnet/loopback URL
   (`reconnectAddress` + controller `applyReconnect`).
7. `dsh restart --all` restarts the whole service without a synthetic session
   id; the Host restart form uses `restart --all --max-wait 60`.
8. CRITICAL installer profile merge: `ensure_profile_workspace_packages` keeps
   the shipped `packages/*` glob in the live `pnpm-workspace.yaml` (additive;
   user globs kept), fixing `ERR_PNPM_WORKSPACE_PKG_NOT_FOUND` on a fresh
   install. Regression tests in `scripts/install-profile-merge.spec.ts`;
   real fresh install in §6.1.

From R25-SIDEBAR-REPORT: regenerated
`packages/client/ui-brand-enpoi/src/client/permissions-defaults.generated.ts`
(now carries the `connections_*` tools and the `Connections & sync` group) and
updated its role-surface spec to derive the creator surface from the catalog.

From R25-UPDATE-REPORT: a pre-switch failure now restores the files quarantined
by `quarantine_profile_package_strays` (`restore_profile_strays` on the
`restore_pre_switch` path; test in `scripts/install-profile-strays.spec.ts`).

## 4. Gates

| Gate | Result |
|---|---|
| frozen `pnpm install` (shared cache) | PASS |
| `pnpm run typecheck` | **5/5 PASS** |
| `pnpm run build:official` | **10/10 PASS** (415 client artifacts) |
| `gen-client-catalog --check` | PASS (after regenerating the slot catalog) |
| `gen-tool-catalog --check` | PASS |
| `gen-config-catalog --check` | PASS (after reflecting the Config type) |
| `gen-cordis-catalog --check` | PASS (137 regions) |
| `gen-official-bundle-catalog --check` | PASS |
| `gen-cli-help --check` | PASS (7 pages) |
| `profile/web/build-plugins.sh profile/web` | PASS (39 bundles, prebuilt verified) |
| `verify-profile-template.mjs` | PASS (template clean) |
| `verify-mounted-packages.mjs` | PASS (244 names, 682 entries) |
| TUI `scripts/build-enpoi-tui.sh` | PASS (73M runtime, 22M compiled) |
| `bash -n scripts/install.sh` (bash 3.2 docker) | PASS |
| Lanes' touched suites | PASS except pre-existing failures, see §5 |

## 5. Touched suites

- `packages/api/peer/tests` (connections, sync, host), `packages/host/connections/tests`,
  `packages/client/remote-connection/tests`, `packages/client/ui-brand-enpoi`
  permissions, `packages/client/ui-update`, the remotes connections-namespace
  spec, and the install/update/profile script specs.
- The main batch ran **1255 tests: 1228 passed**. After the spec alignments
  required by the merged behaviour (idempotent join retry; Tailscale-UI-only
  chip) the connection suites and the permissions suite pass. `connections.spec`,
  `connections-device`, `permissions-defaults` (17/17) and
  `permissions-eye-toggle` (passes alone) are green.
- **Pre-existing failures, not caused by the lanes** (files byte-identical to
  `enpoi/stable`): `packages/api/peer/tests/host.spec.ts` (22,
  `SessionCommandController.workspaceForCwd` reads an unmounted
  `workspaceRegistry` in the fixture) and
  `ui-brand-enpoi/tests/agent-models.client.spec.tsx` (`findByText('Groups')`).
  The sidebar lane already reported the latter.

## 6. Proofs (installed artifact)

Artifact: `work/release/dsh-harness-0.2.3-enpoi.2.5-linux-x64.tar.gz`
`sha256 3a88a763…` (first build) → **final `b7cfbd2dba0858a6afb6cafbd973272ac42a94d26413526f77547e496c2a6d52`**
(444M), produced by the CI recipe: `build:official` under
`DSH_CLIENT_VERSION=0.2.3-enpoi.2.5` + `dsh-rebrand --check`, the TUI build,
`verify-mounted-packages`, `build-plugins`, `verify-profile-template`, then a
hardlink stage, `prune-release-tree.sh`, a `--dump-default-config` smoke, and
`tar`. Served through a local feed (`DSH_GITHUB_URL=http://127.0.0.1:8799`,
`DSH_RELEASE_TAG`). Evidence: `tui-fork-spike/RELEASE-2.5-EVIDENCE/`.

### 6.1 Fresh install (D1) — `d1-fresh-install.txt`
`scripts/install.sh`, real installer path, no-build-tools PATH, into scratch:
service `dsh-r25test.service` **active**, Web **HTTP 200**, version
`0.2.3-enpoi.2.5`, **0** `ERR_PNPM_WORKSPACE_PKG_NOT_FOUND`, live profile
workspace retains `packages: - . - packages/*`.

### 6.2 Updates (D2) — `d2-update-from-2.1.txt`, `d2-update-from-2.4.txt`
Published `v0.2.3-enpoi.2.1` (planted stray
`enpoi-custom-tools/src/contracts.d.ts`) and `v0.2.3-enpoi.2.4` → candidate:
**0** fatal/FileLock/TimeoutNaN/ERR_PNPM lines, one stop/one start, stray
**quarantined** to `backups/profile-strays-*`, backfill ran, identity
`current=marker=state=cli=0.2.3-enpoi.2.5` (commit `2f10913`), health PASS.

### 6.3 Two scratch hosts (D3) — `d3-remote-gate.txt`, `d3-toggle.txt`, screenshots
A `127.0.0.1:3197` (fake Tailscale serve) and B `127.0.0.2:3198`, both installed
from the artifact.
- **Remote OFF on A**: `POST /api/connections/pair/request` and `GET …/poll`
  → `403 {"ok":false,"error":"Remote connection is off on serverlocal"}`;
  `/ping` stays 200.
- **Remote ON both**: A binds the LAN listener (`192.168.188.139:3197` → 401
  alive) and the gate passes (400 for a bad body). Headless Chromium:
  `d3-a-invite.png`, `d3-a-pending.png`, `d3-b-joined.png`; after Accept both
  sides list each other — A shows the **LAN** transport and the
  **LAN + Tailscale** chip (`d3-a-paired.png`, `d3-b-paired.png`).
- **Sync A→B**: `providers` set to `both`; B's `sync-state.json` received
  `providers:kilo` from A.
- **Toggle**: A OFF → `/request` 403 while the pair files remain; A ON →
  gate passes, pair intact. (`d3-toggle.txt`.)
- UI restart overlay/reload is covered by the `restart --all` unit path and the
  controller reconnect tests; it was not separately captured with a real unit
  restart in this run.

### 6.4 Sidebar + drawer (D4) — screenshots
On the installed artifact with a read-only copy of live sessions:
`sidebar-collapsed-1440.png`, `sidebar-expanded-1440.png` (one **Other
sessions** group), `sidebar-390.png`, and `capabilities-drawer-1440.png` — the
single **SKILLS 6/6** list (source chips) and single **MCP 0/0** section.

## 7. Cleanup

- Worktrees `wt-25a`, `wt-25b`, `wt-25c`, `wt-r24` removed with
  `git worktree remove --force`.
- Scratch homes, feed, tmux sessions and `dsh-r25*` units removed; the artifact
  and evidence were kept.
- The installer's global launcher shim (`~/.local/bin/dsh`) was rewritten by the
  proof installs to point at a scratch prefix; it was restored to the live
  prefix `/home/adam/.dsh`.

## OBSERVATIONS & BUGS

1. **Pairing pending state is per plugin instance.** `enpoi-connections` is
   mounted once per agent seat. The endpoint/health timers are now singletons
   (Part B4), but the *pending join* map is still in-memory per instance. In the
   D3 run a Web join created a pending that `/poll` reported (`pending`) yet the
   UI Accept did not surface; enqueuing the accept on the Host command queue
   settled it and wrote both pairs. A Host-wide singleton (or a persisted
   pending store) is the correct follow-up; multi-seat compositions can split
   pending state.
2. **B's pair view kept a stale endpoint.** After pairing, B listed A at
   `http://127.0.0.1:3392` (an older run's port) instead of the advertised
   `192.168.188.139:3197`; A listed B correctly. The endpoint-announce path did
   not refresh B in this run. Worth re-checking `notifyEndpoints` on join.
3. **CLI `connections accept` depends on the Host command drain.** Because the
   pending is in-memory, `dsh connections accept` only works while the Host that
   received the join drains `commands.json`; a CLI-only inviter (no running
   Host) cannot complete a join. The Web path is the reliable one.
4. **`dsh remote on` refuses when `DSH_INSTALL_STATE` is not aligned** with the
   home; the proof toggled the profile row directly. That guard is correct but
   makes scripted per-home toggles need the matching state file.
5. **UI restart overlay not end-to-end captured.** `restart --all` and the
   reconnect redirect are unit-tested; a live unit restart with a real browser
   overlay/reload was not re-shot in this run.
6. **macOS/Windows `restart --all`** uses the same detached plan; the sentinel
   session id is only read past the bounded deadline, so it is platform-neutral,
   but was only exercised on Linux here.
7. **Pre-existing suite failures** (`host.spec` 22, `agent-models` 1) are
   unrelated to this release and reproduce with the base files unchanged.
8. **Health probe now admits 401/403** by design (a live listener with auth is
   reachable); a genuinely removed route returning 403 would also read
   reachable, which is acceptable for transport labelling but not for presence.

## 8. Pairing blocker fix (2026-12-05, post-report)

Adam's exact Web flow was re-proven on the installed artifact; this section
supersedes OBSERVATIONS 1, 2, 3, and 5. Commits `1df67815d8` and `62f808829a`
on `enpoi/release-2.5`.

### What changed

1. **Pending joins are Host-wide and persisted.** They already lived in the
   locked/atomic `$DSH_HOME/connections/invites.json`; the confirmation TTL now
   is exactly the single-use invite's expiry (`pending.expiresAt =
   invite.expiresAt`) instead of a shorter 2-minute window. The background
   joiner poll also runs to that expiry instead of stopping at 120 s. A new
   regression test drives two independent `PairStore` instances plus a
   restarted one over the same directory: a join queued by one is visible to
   and answerable from the others, and the answer survives the restart.
2. **Current endpoints replace stale snapshots both ways.** Accept stores the
   inviter's freshly discovered list in the poll response and the joiner
   writes it (falling back to the invite list only for an older Host that
   omits it). After completion both sides push their own current list over the
   sealed `/api/connections/pair/update` path (`PairStore.announceEndpoints`);
   the accept path and both poll paths call it. A two-host integration test
   asserts B's new pair lists A's *current* endpoint set and that a later
   endpoint push replaces A's join-time copy.
3. **CLI accept/deny use the Host directly.** `dsh connections accept|deny`
   now post the same `client-request` unary envelope Web/TUI use
   (`connections.pairs/accept|deny`) to the running Host's authenticated
   loopback URL, so the pending write resolves immediately instead of waiting
   for the 1 s `commands.json` drain. If the Host is down the command answers
   the shared persisted store directly and says so; if it cannot answer, it
   reports `Host is not running and request … could not be answered locally`.
   The CLI store now advertises its live tailnet/LAN/loopback list when it
   answers, so a CLI-only inviter hands the joiner reachable endpoints.
4. **Sealed LAN peer calls reach the seal.** `/api/peer/*` carries its whole
   credential inside the encrypted envelope, but the generic `/api` route's
   owner-cookie admission refused a LAN request with `401 unauthorized` before
   the body could be opened. `enpoi-connections` now registers a Host-owned
   transport peer with `connection.authentication` for sealed
   `x-enpoi-pair-sealed` `/api/peer/*` requests only; the sealed middleware
   still verifies the pair seal and the PeerService still verifies the pair
   bearer. This is what makes Sync and peer calls work over plain-HTTP LAN,
   not just loopback.
5. **Web consumes a used code.** Accept/deny now clears the panel's cached
   invite, so the next “Pair a device” mints a fresh code instead of showing
   the consumed one. Covered by a client-controller regression test.

### Proof (final artifact, real Web, headless Chromium)

Artifact `dsh-harness-0.2.3-enpoi.2.5-linux-x64.tar.gz`
`sha256 376de87a563f8ccab26a2f6df0b856a15ab2f68acd4295eed5c99cb5401ebbdc`
(452M), built with `build:official` + TUI + mounted-package/plugin/template
gates + hardlink stage + `prune-release-tree.sh`, installed twice through the
local feed (`http://127.0.0.1:8799`, `DSH_RELEASE_TAG=v0.2.3-enpoi.2.5`) into
scratch prefixes/units `dsh-r25fixa.service` / `dsh-r25fixb.service`
(`127.0.0.1:3197`, `127.0.0.2:3198`). Evidence in
`tui-fork-spike/RELEASE-2.5-EVIDENCE/`:

- `pair-ui-01a-a-restarting.png`, `pair-ui-01b-b-restarting.png`: the
  `Restarting the Host…` overlay after the Web Remote switch; both pages
  reloaded with **no login** (`pair-ui-02a/b-*-remote-on.png`).
- `pair-ui-03a-a-code.png`, `pair-ui-04-b-join-sent.png`,
  `pair-ui-05-a-pending.png`, `pair-ui-06-a-pending-toast.png`: A copy-code →
  B enter-code/Join → A pending banner and the global pending toast.
- `pair-ui-07-a-accept-pending.png` … `pair-ui-11-b-endpoints.png`: A Web
  Accept; within 5 s both pages list each other. B's entry for A is
  `http://192.168.188.139:3197` + `http://127.0.0.1:3197` (LAN/loopback),
  never the stale `127.0.0.1:3392`/`:3080`; A's entry for B is
  `http://192.168.188.139:3198` + `http://127.0.0.2:3198`.
- `pair-ui-12-a-pending-after-restart.png` … `pair-ui-14-b-paired-after-restart.png`:
  A's whole Host was restarted between Join and Accept; the same pending id
  survived and Web Accept completed, B listing A again.
- `pair-ui-15-a-deny-pending.png` … `pair-ui-17-b-denied.png`: Deny leaves no
  pair and no pending row.
- `pair-ui-observed.txt`: the raw RPC values for the run, including
  `B received providers:kilo true` after setting providers on both sides and
  running `connections/sync.now` A→B, plus a sealed `PeerClient` handshake/list
  A→B (`hostDevice serverlocal`, one pairing).
- `pair-ui-cli-host-rpc.txt`: CLI `pending → accept` completes through the
  running Host with no command drain (`Paired with serverlocal` on B), and the
  Host-down message is explicit.

### Gates (after the fix)

`pnpm run typecheck` 5/5 PASS; `pnpm run build:official` 10/10 PASS (415
client artifacts). Peer/connections/remote-connection/remotes-namespace suites:
**700 passed, 22 failed, all 22 the pre-existing `packages/api/peer/tests/host.spec.ts`
`workspaceRegistry` fixture failures** (unchanged from §5; the two
`connections-sync.integration` failures seen once were `EADDRINUSE 127.0.0.1:3197`
from the still-running proof Host, and pass with it stopped).
