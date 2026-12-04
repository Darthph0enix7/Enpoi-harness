# Connections Phase 3 — selective sync report

Branch: `enpoi/connections-p3` (from `enpoi/release-2.4` / `1a01e6e049`)
Worktree: `/data/enpoi-merge-20261127/work/release/wt-sync`
Base profile: the 2.4 profile composition; no installer artifact was rebuilt.
Node 24.22.3 + pnpm 11.28.5, own frozen offline install
(`--store-dir /data/enpoi-merge-20261127/.pnpm-store`).

## What landed

### 1. Sync engine (Host, inside the peer package)
- New `packages/api/peer/src/connections/sync/`:
  `types.ts`, `vector.ts`, `state.ts`, `engine.ts`.
- Per pair, per category: `off | send | receive | both`, default `off`.
- Per item content hash + version vector `{deviceId: counter}`, tombstones,
  pins, conflicts, pending deletions, bounded log, and `lastSyncAt`.
- State lives at `$DSH_HOME/connections/sync-state.json` (0600), written under
  `withFileLock` with an atomic rename; a malformed file starts empty with one
  warning instead of taking the Host down.
- Merge: additions/edit apply when one vector dominates; identical content
  edited concurrently merges vectors silently; different concurrent edits open
  a conflict and overwrite nothing; deletions never auto-apply (pending
  Apply/Keep); pins block both directions and Keep pins.
- Apply is always through APIs: `settings.mutate(ns, ops, expectedRevision)`
  with conflict re-read/retry (up to 3) and the credentials record API
  (`modifyRecord`/`deleteRecord`). No raw settings/credentials file writes.
- No echo: applied items record the incoming hash/vector, so the next scan sees
  no change and the next push finds the peer hash equal.
- Triggers: `settings/document-updated` and `credentials/record-updated`
  (relevant namespaces/scopes) debounce a push at 3 s; pulls run on start /
  pair-accept / every 5 min / `Sync now`.

### 2. Categories (exact storage)
- `providers` — `llm-pi-ai.providers` dict rows, union by id (never removes).
- `provider-keys` — credential records for LLM and web search/fetch scopes,
  under the separate `withKeys` toggle (default off). Values travel only as a
  nested AES-256-GCM envelope sealed with the pair key, inside the already
  sealed/HTTPS peer channel.
- `search` — the `web` row's `searchProvider`/`fetchProvider`.
- `groups` — `enpoi-orchestration.chains` rows.
- `catalog` — `enpoi-orchestration.catalogRules` and `uiPreferences`
  (hidden/shown models and catalog rules).
- `default-model` — `agent-default-model` provider/model/chain/reasoningEffort.
- Never synced: KeyPool pools, sessions, logs/caches, install state, pairing
  secrets, paths/commands, and any per-item pinned row.

### 3. Transport
- New paired-peer methods `syncManifest`, `syncPull`, `syncPush` on
  `ctx.peerService` (wire names `peer.syncManifest`/`syncPull`/`syncPush`).
  They authenticate the pair bearer through the existing peer gate and refuse
  any caller that is not a user-owned pair (`localPairId`); fleet peers cannot
  call them.
- `wire-schema.ts` gained the three descriptors (and therefore the method and
  schema digests move).
- The engine calls them through `PeerClient.invoke` with the pair bearer and
  the existing plain-HTTP seal, so LAN sync is encrypted twice for keys: the
  channel seal plus the nested key envelope.

### 4. Remote namespace + surfaces
- `connections.sync.*` Remote methods on the existing Phase-2
  `connectionsService` (one namespace owner, no third Host service):
  `status`, `setMode`, `setKeys`, `pin`, `unpin`, `pins`, `conflicts`,
  `resolve`, `pending`, `applyDeletion`, `keepDeletion`, `now`, `log`.
- Web: new slot `settings.connections.sync` rendered after the paired-device
  panel (`ConnectionsSync` + `ConnectionsSyncController`). Matrix per pair,
  keys checkbox with the OAuth warning, expandable pins, conflicts with
  Keep mine / Take theirs / Keep both, pending deletions Apply/Keep, last sync
  and Sync now, and the last 50 log rows. Locale keys added to the shared
  `connections` dictionary (all 8 locale objects inherit the new keys).
- TUI: the Connections page now appends the sync matrix (Enter cycles modes),
  keys toggle, Sync now, conflicts (Enter mine, `d` theirs), pending
  (Enter apply, `d` keep), and the last 10 log rows.
- CLI: `dsh connections sync status|now|set|keys|pin|conflicts|resolve|pending|apply|keep|log`.
  Read-only commands read the state file directly; mutations queue
  `connections/commands.json` for the running Host.

## Tests and gates

| Gate | Result |
|---|---|
| Sync unit suite (`connections-sync.spec.ts`) | 9/9 PASS |
| Two-host sealed HTTP integration (`connections-sync.integration.spec.ts`) | 1/1 PASS |
| Existing connections suites | 14/14 PASS |
| `pnpm run typecheck` | 5/5 PASS |
| `pnpm run build:official` | 10/10 PASS (415 client artifacts) |
| `verify-cordis-catalog` / `verify-client-catalog` | up to date |
| `verify-tool-catalog` / `verify-config-catalog` | up to date |
| `verify-cli-help` | all outputs current |
| TUI `pnpm run typecheck` | PASS |
| CLI `connections sync status/conflicts/help` | PASS (no profile boot) |

The integration proves the required flow end to end over real sockets: A
`127.0.0.1:3197`, B `127.0.0.2:3198`, sealed plain HTTP; pair → providers both
ways without keys → add provider on A visible on B → enable keys → key arrives
nested-sealed and usable → concurrent edit → conflict → resolve → delete on A →
pending on B → Keep pins → model group + default model → B engine restart from
disk with no duplication/conflict. Full command/evidence transcript:
`CONNECTIONS-P3-EVIDENCE/proofs.txt`.

Headless Chromium screenshots (scratch Host, seeded state):
`CONNECTIONS-P3-EVIDENCE/connections-sync.png`, `connections-sync-section.png`,
`connections-sync-conflicts.png`, `connections-sync-pending.png`.

## Deviations / not done
- The peer method wire names are camel-case (`syncManifest`, `syncPull`,
  `syncPush`) rather than literal dotted names, because the paired peer HTTP
  route only admits `[A-Za-z]+` method segments; the Remote namespace still
  exposes `connections.sync.*` as requested.
- The source profile does not load `dsh-enpoi-connections` without an
  installer-created profile link (the known Phase-2 bare-source gap). For the
  screenshots I added the plugin and a `dsh-api-peer` link to the scratch
  profile; no product file was changed for that.
- The TUI was typechecked, not driven interactively (no PTY harness in this
  tree).
- The Web proof uses a seeded pair/conflict/pending state rather than a live
  second Host, because the source profile cannot mount the pairing service
  without the link above. The live two-Host behaviour is covered by the
  sealed-HTTP integration test.
- No installer artifact was rebuilt in this lane; the release workflow owns it.

## OBSERVATIONS & BUGS
1. **Bare source profile cannot mount `connectionsService`.** The known Phase-2
   gap still applies: `dsh-enpoi-connections` peer-depends on
   `@deepseek-ai/dsh-api-peer`, which only exists after installer foreign links
   or a profile install. A source checkout therefore hides Phase 2/3 Host
   methods until that link is made. The release installer path is unaffected.
2. **Two `connections` namespace owners remain** (`ctx.connections` from P1 and
   `connectionsService` from P2/3). The gateway resolves by active service and
   worked in the live proof, but a Host-side registry that assumes one owner
   could shadow one set. The parallel UI lane owns the unification; this lane
   deliberately added no third owner.
3. **Sync state is per-pair, not global.** Item vectors are stored under each
   pair. This is correct for the two-device case and prevents one peer's reads
   from mutating another's bookkeeping, but a three-device mesh could converge
   the same item through two different vectors; a future change should hoist
   item metadata to one global map keyed by category/item and keep only modes
   per pair.
4. **`serveManifest` scans and writes state.** Each manifest read runs a local
   scan inside the state lock, so frequent pulls write the state file even when
   nothing changed. It is small and atomic, but a read-only manifest path would
   avoid the write amplification.
5. **Pins suppress the item from manifests/pulls/pushes but do not hide it from
   the local matrix counts.** The UI lists pins separately; a count of
   "synced items" per category is not exposed, so this is cosmetic today.
6. **Key scope detection is heuristic.** It accepts `llm-*`, `*search*`,
   `*fetch*`, and `*web*` credential scopes so search/fetch keys travel under
   the same toggle. A future provider with an unrelated scope name would need
   an explicit allowlist instead of the pattern.
7. **`connections.sync.status` is one read of the state file per page refresh**
   with a 15 s client poll; it does not subscribe to `pairs.watch` or a sync
   event stream yet. Changes made by another surface appear on the next poll,
   not immediately.
8. **CLI mutations still need a running Host.** `sync now/set/keys/pin/resolve/
   apply/keep` enqueue into `connections/commands.json` and wait for the Host
   drain timer; the read-only `status/conflicts/pending/log` commands work
   without a Host. This mirrors the existing accept/deny behavior.
9. **Conflict `mine`/`theirs` are raw JSON.** The Web panel renders them with
   `JSON.stringify`; provider rows are readable, but a very large chain row
   would make a tall card. No truncation yet.
10. **The Web section is intentionally outside the page-shell restyle.** It
    registers into its own `settings.connections.sync` slot so the parallel UI
    lane can restyle the shell without touching sync logic.
