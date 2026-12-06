# Cleanup wave — 2026-12 (W30-C)

Branch `enpoi/w30-c` (from `46fb2cf8df`). This pass removed only code and data
that is provably unreferenced in this tree. Fork-owned files were identified
against both baselines:

- **Pristine upstream** `enpoi/master` (`b150a551b8`, upstream
  `0.1.1-rc.2`) — a file that exists there is upstream-owned and is never
  deleted for looking unused.
- **Merge base** `origin/merge/upstream-0.2.3-alpha.2` (`97995a8ef1`) — the
  upstream 0.2.3 merge this branch is built on. Files added after that are the
  fork's own surface.

The scope was the fork-owned Packages, the CLI fork files and
`scripts/install.sh`. The parallel lanes' files (`packages/api/peer/src/
connections/sync/*`, provider/picker UI, client stores) were not edited; no
candidate there was removed, only reported.

## Removed (with proof of no references)

| Area | Item | Proof | Lines |
|---|---|---|---|
| `packages/client/remote-connection/src/client/connections-locales.ts` | 52 unused locale keys (`pairDevice`, `thisDevice`, `inviteLabel`, `inviteExpires`, `pendingDetail`, `paired`, `pairDetail`, `noPairs`, `noPending`, `rekeyHint`, `transportTailscale`, `transport`, `endpointReachable`, `endpointUnreachable`, `pendingExpires`, `pairSheetDescription`, `regenerateCode`, `syncTitle`, `syncDescription`, `syncNoPairs`, `syncKeysToggle`, `syncLast`, `syncPins`, `syncNoPins`, `syncUnpin`, `syncConflicts`, `syncNoConflicts`, `syncPending`, `syncNoPending`, `syncApply`, `syncLog`, `syncDismiss`, `syncGrantsToggle`, `syncPeerMode`, `syncPeerOff`, `syncStatusSynced`, `syncStatusPending`, `syncStatusBlocked`, `syncStatusConflicts`, `syncProgress`, `syncKeysInfoLabel`, `syncKeysInfoTitle`, `syncConflictReasonFirstContact`, `syncConflictReasonBothEdited`, `syncConflictDiff`, `syncPendingReason`, `syncFlowHint`, `syncWithKeys`, `syncWithGrants`, `syncPinsCount`, `syncAllClear`, `syncFrom`) | No `t('key')`, `t(\`key\`)` or `styles.key` reference anywhere in `src`; the only remaining hits are historical reports under `tui-fork-spike/` and same-named API methods (`sync.pins` etc.), not locale lookups. Re-scanned after edit: `keys=135 unused=0`. | 236 net |
| `packages/client/remote-connection/src/client/ConnectionsPage.module.css` | 14 unused classes (`pairList`, `pairRow`, `pairIdentity`, `pairName`, `pairMeta`, `pairSeen`, `transportTag`, `endpointStatusList`, `endpointStatusRow`, `endpointStatusKind`, `endpointStatusUrl`, `endpointStatusState`, `segmentScroller`, `sheetActions`) plus their `:first-child`, `:hover`, and container/media rules | Zero `css.<name>` / `styles.<name>` references in `packages/client/remote-connection/src`; the only repo-wide hits are unrelated identifiers in `apps/enpoi-tui` scripts and reports. Brace balance re-checked after removal. | 150 |
| `packages/api/connections-contract/src/types.ts` | `ConnectionsRemote`, `ConnectionsPairsContract`, `ConnectionsRemoteNamespace`, `ConnectionsSyncRemote` | No import, `Pick`/`Omit`, `implements`, or string reference in `packages`, `apps`, `scripts`, `profile`; only historical `tui-fork-spike/` reports and one README sentence (updated). | 65 |
| `packages/api/connections-contract/src/catalog.ts` | `SYNC_SETUP_LABELS` constant; `transportFamilyRank` de-exported (still used internally by `rankConnectionEndpoints`) | No reference outside the defining file (only a historical report names the constant). | 7 |
| `packages/api/peer/src/connections/` | `publicKeysOf` (`crypto.ts`), `ensureDirFor` (`identity.ts`), `removePairFile` (`store.ts`, comment claimed "used by tests" but no test imports it) | Repo-wide grep returns only the definitions; none is re-exported by `packages/api/peer/src/index.ts`. Unused `rmSync` import dropped with `removePairFile`. | 15 |
| `scripts/install.sh` | Dead `elapsed_human()` and its only consumer `START_TIME` | Function body and `START_TIME` are referenced nowhere else in `scripts/` or tests; the only remaining `START_TIME` hits are the unrelated `PROCESS_START_TIMEOUT_MS` in `enpoi-heavy-providers`. | 16 |
| `scripts/install.sh` | `tailnet_dns_name()` now parses `tailscale status --json` with the same Node reader pattern as `tailnet_url_from_state()` (reads `.Self.DNSName`), keeping the grep branch only as the no-Node fallback | Behaviour-preserving refactor; `bash -n` passes. | — |
| `packages/extensions/cordis-client-runner/src/client/slot-catalog.ts` | Regenerated stale client slot catalog (still named `PairsSection`/`SyncSection` after the Connections page was consolidated) | `pnpm verify-client-catalog` was already failing on the branch before this wave; regenerated with `pnpm gen-client-catalog`. | 4 |

Total: **~510 lines deleted, ~470 net**, 10 files.

## Kept — deliberate, documented, or still wired

- **Delta updater (`DSH_DELTA=1`).** Dormant but explicitly retained by
  `docs/creator/02`, `14`, `.github/workflows/harness-release.yml` and the
  memory note. Owner has not retired it; **do not remove without an owner
  decision.**
- **Legacy tailnet helpers** (`ensure_tailnet_exposure`, `ensure_tailnet_linux`,
  `ensure_tailnet_darwin`, `dsh-tailnet.service`). Not called from the default
  install/update flow, but `scripts/install-profile-merge.spec.ts` explicitly
  pins that they stay reachable for operator-managed cleanup. `tailscale.ts`
  (`dsh tailscale ...`) is wired in `apps/cli/src/bin.ts` and covered by tests.
- **`_pnpm_display_version`.** Appears uncalled by the installer but is invoked
  by `scripts/install-update-maintenance.spec.ts`; not dead.
- **Office / official-plugins / personalized-pages.** Already retired through
  `profile/web/retired-capabilities.txt` plus the disabled rows in
  `cordis.patch.yml`; no live code or default ships them. Removing the disabled
  rows would delete the data-driven retirement mechanism itself.
- **`enpoi-skin-guard`.** Actively composed in `profile/web/package.json`, the
  bundle list, `.bundle-fingerprints.json`, and documented in D28/D40.
- **`RemoteConnectionSection.tsx`** (upstream-owned). Only its own
  `section.client.spec.tsx` imports it; the shipped panel is `ConnectionsPanel`.
  Upstream file → leave for an owner decision (see below), do not delete as
  "unused".
- **Council legacy knobs** (`consensusThreshold`, `plateauDeltaThreshold`,
  `defaultHideLimit`, `debaterRetryCount`). Accepted for old settings and still
  exposed by the Orchestration settings UI; not dead data.
- **`enpoi-custom-tools/src/settings-events.d.ts`.** Ambient augmentation is
  needed by the still-active legacy `settings/updated` listener.
- **`presets/*/agent.cordis.yml`.** Non-runtime snapshots kept as fixtures
  (read only by `enpoi-debug/tests/tools.spec.ts`).
- **Committed `profile/web/packages/*/lib/index.js`.** These are shipped build
  outputs listed in `generated-paths.txt` and covered by bundle fingerprints —
  not accidental artifacts.

## Candidates for owner decision

1. **Retire the delta updater.** If the archived `DSH_DELTA` path is no longer
   wanted, delete `packages/host/update-engine/`, `scripts/update-delta.mjs`,
   `scripts/update-inspect.mjs`, the installer delta branches and the docs
   sections in one deliberate change. Left untouched here by rule.
2. **`RemoteConnectionSection.tsx`** (upstream) and its spec: superseded by
   `ConnectionsPanel`; only reachable from its own test. Upstream-owned, so not
   deleted.
3. **Legacy tailnet installer helpers**: the installer no longer calls them; if
   the operator-managed `dsh-tailnet.service` cleanup is finished, they and
   their spec can be dropped together.
4. **Council scalar knobs**: `consensusThreshold`/`plateauDeltaThreshold` are
   unused by the ledger engine but still shown in settings. Decide whether to
   hide the sliders and delete the knobs, or keep for compatibility.

## Gates

| Gate | Result |
|---|---|
| `bash -n scripts/install.sh` | PASS |
| `pnpm -s typecheck` | PASS (5/5) |
| `pnpm -s build:official` | PASS (10/10) |
| `profile/web/build-plugins.sh` (no `FORCE_BUILD`) | PASS (38 packages, fingerprints verified) |
| `pnpm -s verify-client-catalog` | PASS after regenerating the stale slot catalog |
| `pnpm -s verify-tool-catalog` | PASS |
| `vitest` — `packages/client/remote-connection/tests` + `packages/host/connections/tests` | PASS (23 files, 399 tests) |
| `vitest` — `packages/api/peer/tests` | PASS except the two pre-existing suites the brief says to ignore: `host.spec.ts` (22) and `pairings.spec.ts` (2) |
| `oxlint` on changed files | No new findings; the printed errors are all pre-existing in untouched files (sync engine, controllers, `index.ts`). |

`pnpm verify-cordis-catalog` fails on 4 unclassified service-method types
(`SyncResolution`, `SyncResolveValue`, `ConnectionsSyncSetupResult`,
`ConnectionsSyncSetupStrategy`). This is **pre-existing** on the branch — none
of those names was touched here — and is not part of `build:official`. Reported
rather than "fixed" because the classification table is shared with the
sync/peer lanes.
