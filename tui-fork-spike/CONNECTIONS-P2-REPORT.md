# Connections Phase 2 — report

Branch: `enpoi/connections-p2` (from `enpoi/stable` / `9863ba1258`)
Worktree: `/data/enpoi-merge-20261127/work/release/wt-conn2`
Base profile: `/data/enpoi-merge-20261127/work/release/harness`

## What landed

### 1. Device identity
- `$DSH_HOME/connections/identity.json`, mode `0600`, created on first use.
- Stable `deviceId` (UUID), display name (hostname on creation, renamable), X25519 and
  Ed25519 keypairs in raw base64url form.
- Implementation: `packages/api/peer/src/connections/identity.ts`.

### 2. Invite
- `enpoi-pair:v1:<base64url>` payload: ranked endpoint list, device id/name,
  fingerprint, public keys, 24-byte nonce, `createdAt`, `expiresAt` (+10 min).
- Single use. Pending invites are persisted in
  `$DSH_HOME/connections/invites.json` (0600) so a restart neither extends nor
  resurrects a code. Implementation: `connections/crypto.ts`, `connections/store.ts`.

### 3. Join + confirmation
- `POST /api/connections/pair/request` (anonymous, longest-prefix route under
  `/api/connections/pair`, rate limited to 10 req/min/IP) accepts a join only
  with a live nonce and an Ed25519 proof over
  `enpoi-pair-request:v1:<nonce>:<deviceId>:<requestId>:<proofNonce>`.
- `GET /api/connections/pair/poll` returns `pending|accepted|denied|expired`.
- A code alone never grants access: `pairs.accept`/`pairs.deny` is required.
- Pending joins expire after 2 minutes or at invite expiry; status `expired`.
- Surfaces: TUI Connections page rows, Web panel, CLI `pending|accept|deny`.

### 4. Pair entries (user-owned, symmetric)
- On accept both sides derive the same secret with X25519 + HKDF-SHA256
  (salt = invite nonce). Each side stores:
  `$DSH_HOME/connections/pairs/<deviceId>.yaml` (0600).
- Entry is a valid v1 pairing document: alias (sanitized device name), peer =
  device id, `exposure: answer-only`, ordered `endpoints[]`, `sealKey`,
  `tokenHash` (inbound), `outboundToken`, `localPairId`, `create.freshOnly`.
- `PeerPairingsStore` merges the pair directory over `pairings.yaml`; a pair
  entry supersedes a fleet row with the same alias **or the same peer id**, and
  emits one warning line. The generator never writes the pair directory.
- Metadata (fingerprint, last seen, reachability, rekey time) lives in
  `connections/invites.json` under `meta`, never in the peer schema.

### 5. Revoke / rename / re-key / endpoints
- `pairs.remove` deletes locally immediately; remote revoke is best effort.
- `pairs.rename` changes the local alias only.
- `pairs.rekey`: fresh seal key and both directional bearers; the new material
  is sealed with the old key and posted to `/api/connections/pair/rekey`.
- `pairs.advertise` ranks endpoints tailnet → LAN → last-known and pushes the
  new list to every pair over the sealed control route.
- CLI `remove`, `rename`, `rekey` use a small owner-only command queue
  (`connections/commands.json`) drained by a running Host.

### 6. Transport
- Tailnet HTTPS unchanged; loopback unchanged.
- Plain HTTP (LAN) seals every unary peer request **and response** with
  AES-256-GCM, per-message 12-byte nonce, AAD = method + path + pair id
  (+ `res` for responses), 5-minute replay window.
- The bearer is moved inside the sealed payload; it never appears in clear on
  an HTTP wire. The receiver restores the Authorization header for PeerService.
- `PeerClient` and the profile bridge `PeerClient` accept a `seal` option and
  transparently seal/unseal. Pair entries select sealing automatically when the
  chosen endpoint is `http:`.

### 7. Cross-device approvals
- Pair entries are caller-role entries with tokens, so the bridge surfaces
  remote approvals for confirmed pairs; the approval reason already names the
  pair alias (origin device).
- Worker-mode fail-closed remains untouched; fleet-only peers keep the old
  behavior.

### 8. Surfaces
- Remote namespace `connections` (`connections/pairs.*`): list, pending,
  invite, join, joinPoll, accept, deny, remove, rename, rekey, advertise,
  watch. Contract in `connections/contract.ts`.
- Web: `ConnectionsPairs` panel + `ConnectionsPairsController`, 8 locale
  dictionaries (en/zh/ja/es/fr/de/ru/pt). It registers into
  `settings.remoteConnection.extensions` (works today) **and** into the new
  `settings.connections.pairs` slot for p1's Connections page.
- TUI: Host Settings → Connections page (device, endpoints, invite, join,
  pending accept/deny, paired remove/rekey); `d` denies the selected pending
  request.
- CLI: `dsh connections status|invite|join <code>|pending|accept|deny|list|remove|rename|rekey`.
- Docs: `docs/cli-help.md`, `docs/cli-help.zh.md` regenerated.

### 9. `peer_*` tools
- Bridge pair-document reader now merges `connections/pairs/*.yaml`, prefers
  pair entries over fleet rows, uses ordered `endpoints[]`, and seals plain-HTTP
  calls. Tools still address pairs by alias/device name.

### 10. Tests / validation
- `packages/api/peer/tests/connections.spec.ts` — 11 unit tests: key agreement
  symmetry, crossed bearers, seal/open + AAD/tamper rejection, replay window,
  proof signature, invite encode/rank, 0600 identity, invite→join→accept with
  both entries and crossed token verification, deny writes nothing, expiry,
  remove, pair-directory merge/supersede.
- `packages/api/peer/tests/connections.integration.spec.ts` — 3 tests over real
  HTTP sockets on `127.0.0.1` and a second concrete loopback address
  (`127.0.0.2`) simulating LAN plain HTTP: invite→join→accept on receiving
  side→both files→sealed calls both directions; deny writes nothing; revoke
  stops calls immediately; fleet `pairings.yaml` rewrite leaves pair bytes
  untouched.
- Validation run:
  - `pnpm exec tsc -b tsconfig.host.json` ✅
  - `pnpm exec tsc -b tsconfig.client.json` ✅
  - apps/enpoi-tui `pnpm run typecheck` ✅ (after building its vendored dsh-std)
  - `pnpm run build:official` ✅ (10/10 gates, 415 client artifacts)
  - `pnpm run gen-cordis-catalog`, `gen-client-catalog`, `gen-tool-catalog`,
    `gen-cli-help` ✅
  - CLI smoke: `dsh connections help|status|invite` ✅
  - frozen installs: root + profile ✅

## Phase-1 contract (p1 branch was not published/fetchable)

`git fetch enpoi enpoi/connections-p1` failed (`couldn't find remote ref`), and
`wt-conn1` was still at `9863ba1258` with no commits. So the contract is defined
here, in `packages/api/peer/src/connections/contract.ts`:

- p1 keeps `connections/status` → `ConnectionsStatus` (listeners, remote,
  tailscale).
- p2 owns `connections/pairs.list|pending|invite|join|joinPoll|accept|deny|remove|rename|rekey|advertise|watch`.
- p1's page should declare the slot `settings.connections.pairs`
  (list scope, root owner). Our client plugin already registers
  `ConnectionsPairs` into that slot; until the slot exists the same component
  renders under `settings.remoteConnection.extensions`.
- When remote/LAN status changes, p1 should call `connections/pairs.advertise`
  with the ranked endpoint list; p2 stores and pushes it to each peer.
- Invite endpoints should come from p1's ranked listener/status list; with no
  p1 status the store falls back to `DSH_CONNECTIONS_ENDPOINTS` and then the
  loopback `state/web-url.json`.

## Deviations / not done

- Headless Chromium screenshots were not captured: this environment has no
  Chromium/Playwright binary installed and no browser toolchain in the repo.
- The two-device acceptance uses real HTTP servers with the real sealed
  transport + `PeerClient` rather than two full session Hosts. It proves
  pairing, files, revoke, fleet regeneration, and sealed bidirectional calls,
  but not a `peer_ask` through a session. Cross-device approval end-to-end is
  therefore not exercised here.
- `pairs.watch` runtime stream is registered but the Web panel currently polls
  list/pending on open; it does not subscribe yet.
- Reachability probing per endpoint is represented in the view but not actively
  probed; endpoint failover ranks URLs and the bridge uses the first, with
  `PeerClient` reporting `peer/target-unreachable` on failure.
- The TUI page does not yet expose rename (adapter function exists) and the
  invite text is shown in the terminal rather than copied.

## OBSERVATIONS & BUGS

1. **`connections/invites.json` uses last-writer-wins across processes.** The
   Host and CLI each read-modify-write the same JSON. Two simultaneous joins or
   an invite created in the CLI while the Host writes metadata can lose one
   update. The file is owner-only and small, but a lock or per-record files
   would be safer.
2. **Poll-after-restart loses the joiner's cached invite.** `PairStore.join`
   keeps the decoded host public keys in memory keyed by request id. If the
   joining process restarts between `POST /request` and acceptance,
   `pairs.joinPoll` cannot commit the pair even though the Host accepted it;
   the user must join again. Persisting the invite payload with the poll token
   would fix it.
3. **`prepareSealedRequest` replaces `req[Symbol.asyncIterator]`.** This works
   for the bridge's `for await` consumer and the integration test, but any
   downstream consumer using `req.on('data')` would never see the decrypted
   bytes. Today only the API bridge consumes peer request bodies, so the risk
   is contained.
4. **Sealed responses are buffered wholesale.** `wrapSealedResponse` buffers
   `res.write`/`res.end`; a streaming peer route on plain HTTP would be held in
   memory and cannot be sealed incrementally. Unary peer methods are JSON and
   bounded, so this is acceptable for now.
5. **Pair-directory validation is fail-loud.** A malformed user-owned pair YAML
   makes `PeerPairingsStore.load()` throw, taking the peer host's pairing load
   down until the file is fixed. Fleet rows are validated the same way, but
   user-owned files are more likely to be hand-edited.
6. **`PairStore.saveDocument` is synchronous and non-atomic.** It uses
   `writeFileSync` directly (needed for cross-process visibility and tests).
   A crash mid-write can truncate `invites.json`; the loader then starts empty
   instead of recovering. Pair entries themselves still use atomic writes.
7. **Control-plane replay keys include the suffix** (`pairId:update|rekey|revoke`)
   so the same nonce can be accepted once per route; this is intentional but
   means nonce uniqueness is per-route, not global.
8. **No endpoint health probing.** `reachability` is accepted from callers and
   used by ranking, but nothing refreshes it. A dead first URL produces one
   `peer/target-unreachable`; the bridge does not yet iterate the remaining
   endpoints automatically.
9. **Approval-origin text relies on the pair alias.** The card shows the alias
   (sanitized device name), not the raw device id/fingerprint. That satisfies
   “shows origin device” but a user with two identically named devices sees
   the alias suffix rather than the fingerprint.
10. **`peer/follow` (WebSocket) is not sealed.** The unary request/response
    bodies are sealed as required, but follow frames over plain HTTP still
    travel unsealed; a LAN user who follows a remote turn would expose frame
    contents unless Tailscale/HTTPS is used.
11. **`dsh connections accept` needs a running Host.** It enqueues a command;
    if no Host is running, the HTTP join poll on the other device waits until
    its own timeout. The CLI could start/attach or answer the request directly
    once a poll channel exists.
