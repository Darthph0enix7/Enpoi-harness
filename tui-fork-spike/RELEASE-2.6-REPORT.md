# Release 2.6 — one ranked transport, Connections parity, QR preview

Date: 2026-12-05 · Branch `enpoi/release-2.6`
Base: `enpoi/stable` = `b187d8e03e` (published/live `0.2.3-enpoi.2.5`)
Clone: `/data/enpoi-merge-20261127/work/release/harness`
Worktree: `/data/enpoi-merge-20261127/work/release/wt-r26` (`wt-r25` removed first)
Build commit: `65b77f0fc1`
Toolchain: Node `v24.22.3`, pnpm `11.28.5`, frozen install,
`--cache-dir /data/enpoi-merge-20261127/toolchain/cache/pnpm`.
Hard safety: scratch `DSH_HOME`/units only. Live `~/.dsh`, `~/.dsh-worker`, live
units, tailscale config, `~/Jarvis_V2`, `~/assistant_v2` were never written.
No Oracle. Stable/beta were not pushed.

## 1. One transport layer for every device-to-device call

New `packages/api/peer/src/connections/device-transport.ts` is the single
outbound path. It:

- ranks a pair's endpoints by **recent reachability first**, then by transport
  family `Tailscale MagicDNS → tailnet IP → LAN → loopback` (the catalog helper
  `rankConnectionEndpoints` / `transportFamilyOf` lives in
  `packages/api/connections-contract/src/catalog.ts`);
- tries the next endpoint on a transport failure instead of dialling only
  `endpoints[0]`;
- records the endpoint that answered as the pair's `activeTransport`
  (`url`, `kind`, `at`) in the pair metadata, so the UI shows the real route.

`PeerClient` gained `endpoints` failover and an `activeEndpoint` getter; `rpc`
tries the ranked list, and `follow` rotates to the next candidate on a
`peer/target-unreachable` failure. It no longer dials a dead first address
forever.

Every path now uses it:

| path | before | now |
|---|---|---|
| sync manifest/pull/push | `pair.endpoints[0]` in `sync/engine.ts` | `DeviceTransport.invoke` with ranked failover |
| peer calls (`syncManifest/syncPull/syncPush`, echo/list) | single endpoint | same ranked client |
| endpoint announce / re-key / revoke | `store.postSealed` + a duplicate `service.postSealed` | one `DeviceTransport.postSealed`; the service delegates to the store |
| follow streams | fixed endpoint | rotates ranked candidates |
| approvals / peer bridge | already endpoint-list failover | unchanged (separate worker client), still one ordered list |

Sync log entries now include the transport used, e.g.
`syncManifest via LAN (http://192.168.168.10:3197)`. `ConnectionsPairView`
carries `activeTransport`; Web, TUI, and CLI render it.

**Regression test** (`packages/api/peer/tests/connections.integration.spec.ts`,
`promotes the next endpoint and records the transport actually used`): two
scratch hosts over real plain-HTTP sockets; B's pair lists a dead `tailnet`
endpoint first and the live LAN endpoint second. `DeviceTransport.invoke`
returns the echo from A, `result.transport.url` is the live URL, the pair's
`activeTransport` is the live URL, and `announceEndpoints` succeeds over the
same ranking.

## 2. Web / TUI / CLI parity

- Added `packages/api/connections-contract/src/catalog.ts`: one English source
  for the switch name, the four chips, pair status, transport names, sync mode
  names, and all 15 sync category names, plus `rankConnectionEndpoints`.
- Web derives its `en` locale values from it (`connections-locales.ts`,
  `locales.ts`); the TUI imports its own mirror
  (`apps/enpoi-tui/src/adapter/connections-catalog.ts`) because the TUI is a
  nested project (`rootDir: src`, own lockfile) that cannot import the harness
  package at build time. The mirror is byte-aligned with the contract catalog.
- CLI uses the same catalog for status words, transport labels, join/accept
  text, and sync category names.
- **CLI loopback fix:** `liveEndpoints()` no longer hard-codes `127.0.0.1`;
  it reads `state/web-url.json`'s `host` and advertises the Host's actual bind
  (proof: B on `127.0.0.2:3198` lists `http://127.0.0.2:3198`, not `127.0.0.1`).
- **TUI gap fill:** the sync matrix now includes `provider-keys`; category and
  mode labels come from the catalog; pair rows show the recorded transport and
  catalog Online/Offline; chip text is `Local only / Tailscale (UI only) / LAN /
  LAN + Tailscale`; the pairing code opens the QR overlay. Rename/re-key/
  remove/deny, endpoint status, pins, conflicts, pending deletions, sync now,
  and activity were already present.
- `@deepseek-ai/dsh-connections-contract` is declared in
  `remote-connection`'s `dsh.client.external` so the client-bundle purity gate
  accepts its value imports.

## 3. QR tap/click to enlarge

- New `QrPreview` (`packages/client/remote-connection/src/client/QrPreview.tsx`
  + module CSS): full-screen overlay, square code bounded by both viewport axes,
  white stage and black modules even in dark theme, label + URL/code below, ×
  top-right, backdrop click and Escape close, focus trap, restores focus, 390 px
  friendly.
- Wired into all three Web QR sites: the address QR sheet and its sign-in code
  (`ConnectionsDeviceCard`), the pairing-code sheet (`ConnectionsPairs`), and
  the phone/browser sign-in QR (`RemoteConnectionSection`). Each inline QR is a
  button and is larger (264 / 232 / 288 px vs 216 / 184 / 240).
- TUI: the QR overlay now fills the terminal, grows its quiet zone to the
  shorter viewport axis, centres the code, and `Esc` (or `q`) closes. The
  pairing code opens the same overlay on creation.

## 4. Switch no longer reads OFF after a managed restart

`ConnectionsController.onConnectionReset()` now performs an immediate
authoritative `load()` on reconnect instead of waiting for the 15 s poll, then
clears the restart marker and reloads/redirects as before. The first
post-restart status read populates the switch.

## 5. Accept verifies the joiner's endpoints

`ConnectionsService.accept()` now calls `probePair(deviceId)` after writing the
pair, pinging the joiner's join-time endpoint list and recording reachability
immediately, in addition to the sealed endpoint announce. The inviter no longer
relies only on the joiner's announce to learn which addresses work.

## 6. Gates

| Gate | Result | Evidence |
|---|---|---|
| frozen `pnpm install` (shared cache) | PASS | `env.txt` |
| `pnpm run typecheck` | **5/5 PASS** | `typecheck.txt` |
| `pnpm run build:official` (`DSH_CLIENT_VERSION=0.2.3-enpoi.2.6`) | **10/10 PASS** (415 client artifacts) | `build-official.txt` |
| client / tool / config / cordis / official-bundle catalog checks | PASS | `catalogs.txt` |
| `gen-cli-help --check` | PASS (7 pages) | `catalogs.txt` |
| peer + host.connections + remote-connection suites | **438 passed** | `tests.txt` |
| TUI `tsc -p tsconfig.json` | PASS (exit 0) | `tui-build.txt` |
| TUI compiled entry + changed modules load on the runtime closure | PASS | `tui-build.txt` |
| `verify-mounted-packages.mjs` | PASS (244 names, 682 entries) | §6 notes |
| `profile/web/build-plugins.sh profile/web` | PASS (39 bundles, prebuilt verified) | §6 notes |
| `verify-profile-template.mjs` | PASS (template clean) | §6 notes |
| `dsh-rebrand.mjs` + `--check` | PASS | §6 notes |

TUI note: the worktree's nested `apps/enpoi-tui` dev tree is not installed by
the harness frozen install, so the compile used the fork's dev `node_modules`
(the same lockfile) and was then verified against the shipped prod closure
(`tui-build.txt`). The artifact carries the compiled `lib/types`.

## 7. Artifact

`/data/enpoi-merge-20261127/work/release/dsh-harness-0.2.3-enpoi.2.6-linux-x64.tar.gz`
(415 MB), sha256:

```
62a16f24dd50b6fd9730d659fdb60b0b4047cfddb51fed7e1a3de01e3df09cc4
```

Built with the CI recipe: `build:official` under
`DSH_CLIENT_VERSION=0.2.3-enpoi.2.6`, `dsh-rebrand --check`, the TUI build,
`verify-mounted-packages`, `build-plugins`, `verify-profile-template`, a
hardlink stage, `prune-release-tree.sh`, the pruned-tree CLI smoke
(`--version`, `--profile web --dump-default-config`, web dist present), then
`tar`. Evidence: `RELEASE-2.6-EVIDENCE/artifact-sha256.txt`.

### 7.1 Two scratch artifacts — what was proven

Booting the staged artifact directly as two scratch Hosts
(A `127.0.0.1:3197` with a fake Tailscale serve, B `127.0.0.2:3198`) produced:

- A advertises, in ranked order:
  `https://serverlocal.fake-tailnet.ts.net` (MagicDNS), `https://100.64.0.1:443`
  (tailnet IP), `http://192.168.188.139:3197` (LAN), `http://127.0.0.1:3197`
  (loopback). B advertises `http://192.168.188.139:3198` and
  `http://127.0.0.2:3198` — the CLI loopback fix. `RELEASE-2.6-EVIDENCE/cli-endpoints.txt`.
- Both Hosts boot the compiled Web surface and print their token URL.
  `RELEASE-2.6-EVIDENCE/host-boot.txt`.
- The failover + active-transport behavior is proven against real HTTP sockets
  by the integration suite (`tests.txt`), not only by unit mocks.

### 7.2 Not completed: installed-profile Web pairing + QR screenshots

A direct boot of the staged tree mounts the **bundle** Host services (Phase-1
`connections/status` works) but **not** the user profile's plugins
(`enpoi-connections` / `connections.pairs`), because the profile lives at
`$DSH_HOME/profiles/web` and is composed by the installer, not by the staged
tree. So `connections.pairs/list` answers
`active Service "connectionsService" is unavailable`
(`RELEASE-2.6-EVIDENCE/web-profile-blocker.txt`). Completing the Web pairing,
sync-with-dead-endpoint, transport-label, and QR-screenshot proof therefore
needs a real `scripts/install.sh` run through a local release feed, which was
not performed in this pass. The Web/QR behavior is covered by the 395
`remote-connection` client tests (including “exactly one QR”, address switching,
countdown, and QR accessibility) and by the new transport integration test, but
the requested headless-Chromium screenshots at 1440/390 and the TUI PTY parity
capture are **not** in this evidence set. This is the one task item left open.

## 8. Cleanup

Scratch Hosts A/B were stopped; proof prefixes, the hardlink stage, and the
smoke home were removed. The artifact, its `.sha256`, and
`RELEASE-2.6-EVIDENCE/` were kept.

## OBSERVATIONS & BUGS

1. **Profile plugins need the installer, not a staged-tree boot.** Direct
   `node apps/cli/lib/bin.js web` from a staged artifact mounts only bundle
   plugins; `enpoi-connections`/`enpoi-peer-bridge` live in
   `$DSH_HOME/profiles/web`. This is what blocked the installed-profile Web
   proof. A direct-run harness should either compose the profile or the proof
   harness should use the installer/feed.
2. **`remote.enabled: true` can boot with `applied: false`.** The profile's
   `connections` row seeds `remote.enabled: false`, and the Web server computes
   `listeners: ctx.connections.extraListeners(...)` during composition. A
   settings document that says `true` is read later, so the first boot reports
   `enabled:true, applied:false, restartRequired:true` and never binds LAN until
   a restart. `RELEASE-2.6-EVIDENCE/web-profile-blocker.txt` shows this. This is
   adjacent to the “switch reads OFF after restart” class of bug and worth a
   boot-order fix (resolve the settings value before `listeners` is built).
3. **TUI catalog is a mirror, not an import.** `apps/enpoi-tui` is excluded
   from the root workspace and sets `rootDir: src`, so it cannot import
   `@deepseek-ai/dsh-connections-contract`. `adapter/connections-catalog.ts`
   duplicates the English strings; a drift test (compare the two files) should
   be added when the TUI build can see the contract package.
4. **`DeviceTransport.postSealed` continues on 5xx but treats 4xx as a live
   refusal and moves on.** That is intentional (a same-host decoy must not block
   the real peer), but a genuinely authenticated 403 from the right peer will
   also advance to the next address; it is labelled as the last successful
   `ok` only, so no false transport is recorded.
5. **Follow failover rotates on transport failure only.** A follow that keeps
   receiving `peer/gap` stays on the same endpoint (correct), but a socket that
   opens and immediately closes without a transport error still counts as a
   reconnect attempt, not a rotation.
6. **`--version` from the staged checkout prints “source checkout”.** The
   artifact identity is assigned by the installer/tag; the staged-tree smoke in
   §7 did not exercise that path.
7. **Pre-existing suite failures** noted in 2.5 (`packages/api/peer/tests/host.spec.ts`
   `workspaceRegistry` fixture and `ui-brand-enpoi` `agent-models.client`) were
   not touched; the 438-test batch above excludes them.

## 9. Sync rework (2026-12-05, second pass)

Implements the `SYNC-INVESTIGATION.md` §4 design and §5 plan. Commit range on
`enpoi/release-2.6`: `26957c5ab6..29e1477fc9` (plus the evidence/report
commit). Base `e80023e2ea`.

### 9.1 What changed

- **`sync/normalize.ts` (new).** One portable projection per category, used for
  hashing *and* equality: providers drop `pool`/`credentialRef` and the live
  fetched `models` catalog (the real 2.5 state proved models still differ by
  per-device `reasoningEfforts` even when sorted); set-like arrays sort by
  `id`/`name`; device fields strip recursively; `{chain:"free"}` folds to the
  concrete `{provider,model}` link this device resolves. `fieldDiff` renders a
  bounded path diff for conflicts.
- **First contact (fix A).** `SyncItemMeta` gains `baseHash`/`baseVector`.
  Equal normalized content converges silently; `receive` adopts, `send` keeps
  local and adopts the peer vector then bumps, `both` with a genuine difference
  opens a `first-contact` conflict instead of treating a first scan as a
  concurrent edit.
- **Convergent resolve (fix C).** `resolve(mine|theirs)` merges `stored`,
  `mineVector`, and `theirsVector`, bumps once, applies the chosen value, and
  pushes the dominating vector so the peer's mirror row clears. Resolve/apply
  errors now surface in the UI. Keep-both is limited to collections.
- **Direction (fix Issue 2).** Status carries `peerModes` and a precomputed
  `effective` flow (`send`/`receive`/`both`/`off`/`blocked:peer-off|keys-off|
  grants-off`); `setMode` coalesces an immediate pull+push; `setKeys`/
  `setGrants` reconcile immediately.
- **Run state / lock (fix Issue 5/9).** `SyncRunState` (phase, category i/n,
  counts, deadline, cancel) is shared by every seat through one engine per
  connections directory; `sync.cancel`, `sync.pendingFor`, `sync.report`,
  `setAutoApplyDeletions` are on the Host Remote surface and the TUI/CLI.
  The state store is v2 with a CAS `revision`; the read-modify-write runs
  **outside** the file lock, so `settings.mutate` never holds it, and the
  mutate retry now also handles `FILE_LOCK_TIMEOUT`.
- **Deletions (fix Issue 6).** Pending deletions are surfaced per page:
  `sync.pendingFor` feeds the Skills page's inline “deleted on peer · Apply /
  Keep”; the Skills patch polls it. `autoApplyDeletions` defaults off. A
  deletion is applied across every operator-owned root; a profile/bundled tree
  is kept+pinned with a reason.
- **Skills scope (fix Issue 7).** One discovery helper for the Skills page and
  sync: `$DSH_HOME/skills` and `~/.agents/skills` are editable, deletable, and
  synced; shipped profile skills are deactivatable and synced only when
  edited; bundled/plugin trees are read-only. fsops `skills.list` now returns
  `source`/`editable`/`deletable`/`syncable`, and registry rows under an owned
  root are editable instead of everything being `editable:false`.
- **Category rules (§4.10).** Plugins propagate `enabled:false`; roles and
  default-model routes are validated against the receiver's chains/providers
  and blocked (`missing-route`) instead of breaking selection; grants still
  require the pair toggle; provider keys stay sealed.
- **`remote.enabled` boot order (OBSERVATION 2).** `isRemoteEnabled()` now
  prefers the persisted `connections.remote.enabled` settings value when the
  settings service is mounted, so `extraListeners` binds LAN on the first boot
  instead of requiring a restart.

### 9.2 Proof and migration

- Real 2.5 state migration (`RELEASE-2.6-EVIDENCE/sync-migration.txt`): the
  live `server` document (version 1, 8 mirrored conflicts) loads as v2; `kilo`
  and the two `{chain:free}` personas drop as normalize-equal/equivalent,
  leaving 5 genuine conflicts, each retagged `first-contact` with a diff.
- Two hosts over real sealed plain HTTP (`connections-sync.integration.spec.ts`)
  and 27 sync unit tests, 11 Web sync UI tests, 2 controller tests, 28 fsops
  tests: all pass. Evidence: `sync-tests.txt`, `sync-gates.txt`.
- Gates: typecheck 5/5, `build:official` 10/10, all six catalog/cli-help checks,
  host.connections 5/5. Artifact rebuilt (445 MB):
  `dsh-harness-0.2.3-enpoi.2.6-linux-x64.tar.gz`,
  sha256 `9b7f75448fd8d29be1518bb42497a04e5d6e5b07fad7ebea78fb96e6178b95c6`
  (`sync-artifact-sha256.txt`; previous artifact kept as `.pre-sync`).

### 9.3 Not completed

The installer + headless-Chromium two-scratch-host walkthrough and the
Skills-page/QR screenshots were **not** run end to end. The lane lacks the
live-style profile install (the 2.6 pass was blocked at the same point:
`web-profile-blocker.txt`), rebuilding the patched sidebar bundle would write a
live `$DSH_HOME` (forbidden here), and the nested TUI install still reports
pre-existing unrelated compile errors in untouched files. Details:
`RELEASE-2.6-EVIDENCE/sync-scope.md`.

### 9.4 New observations

8. **Model catalog is not provider intent.** Even after sorting by id, the live
   `kilo` models differ by `reasoningEfforts`; hashing them kept a spurious
   conflict. The fetched catalog is now excluded from provider identity (like
   `pool`) and refreshed locally after apply.
9. **A persisted manifest scan matters.** `serveManifest` used to scan a
   detached copy, advertising vectors that `syncPull` could not find; first
   contact could receive nothing. It now commits the scan before answering.
10. **Receiver observation must be in the vector.** A push-only first sync left
    the receiver absent from the vector, so the next real edit looked like a
    first contact. Applies now record the receiver's observation (`nextVector`/
    `observationVector`), which is what makes `both-edited` detection correct.
11. **A pre-existing explicit `syncNow` could no-op behind a scheduled run.**
    The per-pair run guard returned early; it is removed because `serialize`
    already orders runs for a pair.

12. **2.6 OBSERVATION 1 is test-only, not a product bug.** A direct
    `node apps/cli/lib/bin.js web` from a staged artifact mounts only the
    bundle Host services; the user profile at `$DSH_HOME/profiles/web`
    (`enpoi-connections`, `enpoi-peer-bridge`) is composed by the installer,
    not by the staged tree. The product path (install → managed unit → profile)
    mounts it; the staged-tree direct boot is a proof-harness shortcut. The
    Web pairing proof must therefore use `scripts/install.sh`, which remains the
    reason §9.3 could not run here.

## 10. Finish lane (2026-12-06)

A cancelled lane left ~60 uncommitted entries in worktree `wt-r26`. They were
reviewed, trimmed to coherent product work, and committed on
`enpoi/release-2.6` (HEAD before this lane: `677bf62107`).

### 10.1 Kept (commits `0d6f876ec2`, `a4272e9ce4`, `1bd613c90e`)

- **(a) Per-page sync state.** `SyncItemRow` (Skills/MCP) and
  `ProviderSyncRow` (Models) render a pending peer deletion ("Apply / Keep") or
  an open conflict ("Take theirs / Keep mine") beside the item it affects. The
  inline Capabilities cache now carries pending deletions **and** conflicts keyed
  `category:itemId`; the brand-enpoi MCP/Skills panels and the sidebar-patch
  Capabilities view mount the same component. All reads/writes use the existing
  owner-authenticated `client-request` envelope.
- **(b) CLI effective flow + progress.** `dsh connections sync status` prefers
  the running Host (precomputed `SYNC_FLOW_LABELS` + live run state) and the
  offline fallback computes the same `local→peer (flow)` from last-seen modes.
  New `dsh connections sync progress [deviceId]` prints the live phase/counters.
- **(c) Web consumes live progress.** Host emits `connections/sync-progress`
  (`connections/service.ts`) and it is on the forwarded allowlist; the client
  controller's `consumeProgress` applies it immediately and falls back to the
  poll when an event is dropped. A 3 s pairs poll makes an accepted join appear
  without a reload. The wire contract is inlined into client bundles
  (`contract-catalog.ts` mirror + `tsdown.client.ts`), dropping the stale
  `external` entry that made the shell module table throw.
- **(d) Whiteboard declaration build.** `scripts/profile-release-links.mjs`
  projects the harness `@deepseek-ai/*` peers a profile plugin externalizes
  before `build:types`; `build-plugins.sh` and `install.sh` both run it, and the
  release workflow passes `FORCE_BUILD=1` (documented authoritative all-bundle
  build). Two `types` subpath maps added to `tsconfig.base.json`.
- **(e) TUI.** No uncommitted TUI changes remained; the release build is clean
  (see gates).

### 10.2 Reverted / left out

- **`QrPreview.tsx` `createPortal`.** Out of (a)–(e); it introduced an
  unresolved `react-dom` import that failed the client vitest suite. Reverted.
- **Grants-confirmation staging.** The engine staged `permissions/grants` as a
  first-contact conflict with Sync-page labels, but
  `connections-sync.integration.spec.ts` still expected a direct apply (test
  failed) and the feature is outside (a)–(e). Reverted the engine hunk, unit
  assertions, Sync-page labels and locale strings; grants apply directly as
  before.
- Removed failure-only scratch (`gate-failure-a/b.png`, `gate-observed.txt`);
  kept the completed-step captures (`gate-a-*`, `gate-b-*`, `gate-d-*`,
  `gate-e-*`) in `RELEASE-2.6-EVIDENCE/` as **partial** evidence of (a)/(c).
  The headless two-host gate still aborts at gate-f and was **not** redone.

### 10.3 Gates (2026-12-06, Node 22.22.2, pnpm 11.28.5)

| Gate | Result |
|------|--------|
| `pnpm run typecheck` | **5/5 PASS** |
| `pnpm run build:official` (`DSH_CLIENT_VERSION=0.2.3-enpoi.2.6`) | **10/10 PASS** (415 artifacts) |
| catalogs: client / tool / config / cordis / cordis-api / official-bundle `--check` | **PASS** |
| `gen-cli-help --check` | **BLOCKED** — CLI refuses Node 22 (`requires ^24.22.3`); env limitation, not a code failure |
| `FORCE_BUILD=1 bash profile/web/build-plugins.sh profile/web` | **PASS** — every bundle OK, `enpoi-whiteboard` OK |
| `bash scripts/build-enpoi-tui.sh` | **PASS** (73M runtime, 22M compiled) |
| vitest peer/connections/remote-connection/fs-ops/remotes | **466 passed** (30 files) |
| install/update specs (profile-deps/merge/strays/update-policy/update-delta/inspect) | **150 passed** |
| `bash -n scripts/install.sh` + `build-plugins.sh` | **PASS** |

Known pre-existing / unrelated (not chased): `verify-client-route-resolution`
fails broadly on existing `/api/...` envelope call sites (the new rows follow the
same style; not in the required gate set); `peer/tests/host.spec.ts`
workspaceRegistry fixture; `ui-brand-enpoi` agent-models `Groups` spec; TUI
typings outside the release build.

Observation: `gen-cordis-catalog` emits two `connections/sync-progress` entries
(and two doc anchors) because the event is declared in both compiler faces
(`peer/src/connections/sync/types.ts` for the Host, `api/remotes/src/types.ts`
for the client `$on` key face). Both declarations are required; the duplicate
generated entries are cosmetic and `--check` passes.

### 10.4 Manual testing for Adam

1. On a scratch host: delete a skill/MCP server/provider on the peer; the owning
   page shows "deleted on peer · Apply / Keep" inline; a genuine edit shows a
   conflict with inline "Take theirs / Keep mine".
2. Two hosts: start a sync and confirm the progress line and Cancel appear
   immediately (no 12 s wait); reload mid-run → the poll converges.
3. `dsh connections sync status` shows `mode→peer (flow)` and live progress;
   `dsh connections sync progress` shows an active run; offline `status` still
   renders the effective flow.
4. Fresh install/update on a clean prefix: shipped connections/whiteboard
   plugins load and their Settings sections register (harness peer links).
5. Release build: `FORCE_BUILD=1 bash profile/web/build-plugins.sh profile/web`
   has no whiteboard failure; `bash scripts/build-enpoi-tui.sh` is clean.
6. Re-run the headless two-host installer+Chromium gate (gate-f onward) — the
   prior lane hung there; not attempted here.

## 11. Boot hotfix (2026-12-06)

Live update to `0.2.3-enpoi.2.6` failed: the Host never answered (3m44s CPU,
2.8G peak) and auto-rolled back to 2.5 (which boots the same home in ~6s).

### Root cause (profile evidence)

Reproduced with the release tree's `dsh web` on a scratch `DSH_HOME` copied from
the live home (connections, profile patch, skills, cache, checkpointed
diagnostics/memory DBs), port 3299, `--cpu-prof`, systemctl wrapper refusing
live units. No live state was written.

Before (`--cpu-prof`, never reached the listener; 305s sampled over ~4.5min):

```
162056ms structuredClone            node:internal/worker/js_transferable
 44324ms plainConfig                packages/settings/settings
 23099ms describe anon              packages/settings/settings
 18528ms GC
  7315ms walk (redactSecrets)       packages/settings/settings
```

Call stack: `trustedAuthorities → isRemoteEnabled → persistedRemoteEnabled →
settings.describeNamespace('connections') → describe() →
configEditor.configuration() → loadProfileDirectory + structuredClone` — 540
full-document projections in 45s. Two defects compounded:

1. **2.6 regression:** `ConnectionsService.persistedRemoteEnabled()` (new in
   2.6) called `describeNamespace('connections')` on every
   `isRemoteEnabled()`. The Web-server composition asks for trusted
   authorities/extra listeners many times while plugins mount, so this ran
   hundreds of times during boot.
2. **Cache never hit:** `SettingsForms.entrySignature()` joined
   `configEditor.entries()` in loader order. That order is not stable between
   reads, so the projection cache missed on every call; `configuration()` then
   re-read and re-composed the 1.4 MB profile patch and cloned every entry.

### Fix

* `SettingsForms.entrySignature()` sorts its rows, so the cached projection is
  reused when the active-entry set is unchanged (`packages/settings/settings`).
* `ConnectionsService` memoizes the resolved `remote.enabled` and invalidates it
  only on a changed `connections` revision or a profile reload
  (`packages/host/connections`).
* The sync engine's first pull/push is deferred until `appReady` + one idle
  macrotask instead of starting inside `apply()`, so a paired home's first scan
  no longer competes with plugin mounting (`packages/api/peer`).

### After

Same live-copy scratch, checkpointed DBs, `--cpu-prof`:

```
boot to HTTP 200 on :3299: 6.13s   (2.5 reference: ~6s)
SIGTERM handled:           0.76s
CPU sampled:               6.53s
top: structuredClone 516ms, module compile 459ms, GC 269ms, record 196ms
```

`plainConfig`/`describe` no longer appear; the settings and sync loops are off
the boot path. `persistedRemote` keeps the LAN switch semantics: it still reads
the persisted document once, then serves the cached boolean.

Gates: `typecheck`, `build:official`, `build-plugins.sh` (no `FORCE_BUILD`);
connections sync/integration (55 tests), remote-connection (400), fs-ops (63)
all pass. `pairings.spec.ts` (2) and `peer/host.spec.ts` (22) fail identically
on the unmodified baseline commit in this environment; they are unrelated.
