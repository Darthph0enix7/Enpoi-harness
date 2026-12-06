# R28 backend — Connections sync setup, verified online, request list, conflicts, install

Scope: backend only. No file under `packages/client/**` or `apps/enpoi-tui/**` was edited
(the UI changes visible in `git status` belong to the orchestrator).

## 1. Initial sync API

Host Remote method (namespace `connections`, endpoint `connections/sync.setup`):

```ts
@Remote('sync.setup')
syncSetup(request: {
  pairId: string
  strategy: 'adopt-theirs' | 'send-mine' | 'merge'
  categories?: readonly ConnectionsSyncCategory[]
}): Promise<ConnectionsSyncSetupResult>
```

```ts
interface ConnectionsSyncSetupResult {
  status: ConnectionsSyncStatus          // same payload as connections/sync.status
  peerPending: boolean                   // peer has not received the control message yet
  setup: ConnectionsSyncSetupRun
}
interface ConnectionsSyncSetupRun {
  strategy: 'adopt-theirs' | 'send-mine' | 'merge'
  categories: readonly ConnectionsSyncCategory[]
  phase: 'running' | 'done' | 'error'
  peerPending: boolean
  startedAt: number
  finishedAt?: number
  applied?: number
  pushed?: number
  lastError?: string
}
```

- Default categories: every category **except `provider-keys`**. `permissions` is included,
  but grants stay governed by the existing `withGrants` toggle (off by default).
- `adopt-theirs`: peer manifest + directed pull applied as this device's baseline (no conflicts);
  local + peer modes become `both`.
- `send-mine`: peer is told `both`, then this device pushes all selected items with
  `syncPush { baseline: true }`; the peer applies them as its common ancestor with no conflicts.
- `merge`: local + peer modes `both`; existing first-contact rules decide genuine differences.
- Peer control message: sealed `POST /api/connections/pair/sync-setup`
  (`x-enpoi-pair-id` = sender id, shared seal key, replay window, remote-on gate, same pair auth).
  The receiver resolves the sender as the caller device id and sets `both` for those categories.
- Offline peer: the control request is persisted as `setupPending` and retried on the next
  successful run; `peerPending: true` is returned and the selected baseline is replayed then.
- `connections/sync.status` per pair now includes:
  - `setupNeeded: boolean` — every category `off` **and** no item baseline exists.
  - `setup?: ConnectionsSyncSetupRun` — last/running setup report.

## 2. Last-seen / online

Root cause: `probePairs()` used the **unauthenticated** `GET /api/connections/pair/ping` on every
advertised endpoint and called `recordSeen`, which advanced `lastSeen` whenever *any* URL
answered. A loopback entry / same-host port collision (or any Host on that address) returned
200, so the paired PC looked green and "last seen a minute ago" while it was offline all day.
`/ping` proves a listener exists, not that the peer exists.

Fix:
- Probes now send a **sealed** `POST /api/connections/pair/verify` over the ranked endpoint list.
  The receiver opens the envelope with the pair seal key and answers `{ ok: true, deviceId }`;
  the sender accepts it only when `deviceId === pair.deviceId`. Any 200 on a decoy fails the id check.
- `lastSeen`/`online` are set only by `recordVerifiedContact()`: a successful sealed verify, or a
  successful sealed/authenticated sync/control call (`DeviceTransport.record`).
- `recordSeen` (reachability only) no longer touches `lastSeen`.
- `online` is derived: last verified contact < 90 s **and** `online === true`.
- One failed probe sets `lastError` and keeps the previous state; **two consecutive failures**
  set `online = false`. A verified contact clears the failure streak and `lastError`.
- Exposed per pair in `connections.pairs/list`:
  `lastSeen?: number`, `online?: boolean`, `lastError?: string`.

## 3. Pairing requests list

The Web list call is `connections.pairs/pending` (`POST /api/connections.pairs/pending` with the
`client-request` envelope). The Host already returns `[]` for an empty list (verified against the
live 2.7 Host: HTTP 200 `{"result":{"ok":true,"value":[]}}`). The remaining shape risk was the
generated single-request wrapper: `pending()`/`list()` now accept an optional `request` argument,
so both `payload.args = {}` and `payload.args = { request: {} }` validate. The real `/api` route
shape (envelope, arg extraction, empty result) is covered by
`packages/api/peer/tests/connections-pending-route.spec.ts`.

## 4. Conflict analysis (live snapshots)

Sources: server `~/.dsh/connections/sync-state.json` (v2) and PC snapshot
`/tmp/opencode/sync-investigation/pc/sync-state.json` (PC was offline; v1). Normalized with the
current `normalizeValue`/`fieldDiff`.

| # | Category / item | Server value | PC value | Equal after normalize? | Verdict |
|---|---|---|---|---|---|
| 1 | `catalog:uiPreferences` | `hiddenModels.kilo []`, empty favorites/surfaces | large `hiddenModels` per provider, `favorites`, `shownModels`, `hiddenSurfaces` | no | **genuine** (real preference difference) |
| 2 | `catalog:catalogRules` | hash `44136fa3…` | hash `44136fa3…` | yes | not a conflict (already equal) |
| 3 | `default-model:default` | `cliproxyapi/claude-sonnet-5-5` | `opencode/subq-savant-1.4-free` | no | **genuine** |
| 4 | `roles:personas.keeper` | `{chain:"free"}` | `{provider:"kilo",model:"kilo-auto/free"}` | no | **genuine as recorded**: `free` is not a chain on either snapshot (live server chains: only `free-tools`), so it cannot fold |
| 5 | `roles:personas.compaction` | `{chain:"free"}` | `{provider:"kilo",model:"kilo-auto/free"}` | no | **genuine as recorded** (same unresolved chain) |
| 6 | `providers:kilo` | full provider minus `pool` | same minus `pool` | **yes** | equal — migration drops it (not a 2.8 bug) |
| 7 | `providers:opencode-go` | `compat` without `thinkingFormat` | `compat.thinkingFormat:"deepseek"` | no | **genuine** |
| 8 | `providers:opencode` | `displayName:"OpenCode Zen"` | `"OpenCode Zen (Free & Paid)"`, `apiKeyEnv`, `freeTierGated`, … | no | **genuine** |
| 9 | `providers:openrouter` | `baseURL` present | `apiKeyEnv`, no `baseURL` | no | **genuine** |

Notes: the PC is still on the v1 document, so on first 2.8 load the migration re-evaluates these:
`providers:kilo` disappears (equal), the rest are retagged `first-contact` with a fresh diff.
The `roles` chain spelling only becomes equal once the device that defined `free` is the one
normalizing; the server cannot resolve an unknown chain, so it stays a real difference/decision.

Conflict view now gets `summary?: string` on each row, e.g.
`default model: cliproxyapi/claude-sonnet-5-5 (here) vs opencode/subq-savant-1.4-free (mainpc)`
or `roles: personas.keeper: chain:free (here) vs kilo/kilo-auto/free (mainpc)`.
Computed for new conflicts and filled for legacy rows in `sync.conflicts`.

## 5. Installer

`write_state()` rebuilt `install-state.json` from scratch and carried only `tailnet`, so
`workers[]` (written by `dsh worker`) was dropped on 2.6→2.7. It now carries `workers` verbatim
like `tailnet`. Spec: `scripts/install-update-maintenance.spec.ts`
("preserves workers[] (and tailnet) when write_state rebuilds the file").

## 6. Catalog labels (for the UI)

Added to `packages/api/connections-contract/src/catalog.ts`:

- `CONNECTIONS_CATALOG.setupTitle` = `Set up sync`
- `setupAdoptTheirs` = `Use that device's settings here`
- `setupSendMine` = `Send this device's settings`
- `setupMerge` = `Merge`
- `setupNotNow` = `Not now`
- `setupNeeded` = `Set up sync with {device}`
- `setupWaiting` = `Waiting for {device}`
- `setupDone` = `Sync set up`
- `setupPeerPending` = `Waiting for {device} to receive the setup`
- `SYNC_SETUP_LABELS` map keyed by `adopt-theirs | send-mine | merge`
- existing `online` = `Online`, `offline` = `Offline` (reused for the device dot/row)

## Gates

- `pnpm run typecheck`: **PASS** (Host Typert, host compiler, client compiler, host aggregate,
  client aggregate).
- Peer + host-connections + connections-contract vitest: **222 tests / 26 files pass** when the
  two known-broken files are excluded (`peer/tests/host.spec.ts` workspaceRegistry ×22,
  `pairings.spec.ts` ×2). `connections-sync.integration.spec.ts` passes alone (×3) and in the
  filtered set; it showed once only under the full parallel run next to the leaking
  `pairings.spec.ts` live-state tests.
- `scripts/install-update-maintenance.spec.ts`: **36 pass**.
- `bash -n scripts/install.sh`: OK.
