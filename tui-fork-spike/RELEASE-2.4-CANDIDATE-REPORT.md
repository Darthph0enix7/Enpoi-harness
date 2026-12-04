# Release 2.4 candidate — integration lane report

Branch: `enpoi/release-2.4` (from `enpoi/stable` = `9863ba1258`, live `0.2.3-enpoi.2.3`)
Worktree: `/data/enpoi-merge-20261127/work/release/wt-r24`
Artifact: `/data/enpoi-merge-20261127/work/release/dsh-harness-0.2.3-enpoi.2.4-linux-x64.tar.gz`
(+ `.sha256`; `da3b23df…b2ef1827`)
Node 24.22.3 / pnpm 11.28.5, offline frozen install in the worktree.
No Oracle. The live `~/.dsh`, `~/.dsh-worker`, `dsh-web`, `enpoi-worker`, tailscale
serve config, `~/Jarvis_V2`, and `~/assistant_v2` were never touched. A scratch
`systemctl` wrapper in `scratch/r24/bin` refused every `dsh-web.service` /
`enpoi-worker.service` call for the whole run; all `dsh`/test/installer
invocations used scratch `DSH_HOME`, scratch `DSH_INSTALL_STATE`, scratch units
and scratch paths.

## Merges (never rebased)

| order | branch | result |
|---|---|---|
| 1 | `enpoi/sessions-sidebar` (`f1df5152b5`) | fast-forward |
| 2 | `enpoi/worker-fixes` (`4891e1f4eb`) | clean merge |
| 3 | `enpoi/connections-p1` (`b07119c7f0`) | clean merge |
| 4 | `enpoi/connections-p2` (`890fab0f47`) | merge commit after conflict resolution |

Conflicts were confined to the expected seam: CLI args/bin/package, TUI
HostSettings/pages/admin, peer `host.ts` (formatting only),
`remote-connection` controller/slots/index, and the generated slot catalog.
The old worktrees `wt-conn1/2`, `wt-worker`, `wt-sessions` were removed with
`git worktree remove --force`.

## A. One Connections contract and one `connections` namespace

- Canonical wire types live only in `@deepseek-ai/dsh-connections-contract`
  (`ConnectionsStatus`, `ConnectionEndpoint`, `ConnectionsPairView`,
  `PendingJoin`, `ConnectionsPairsView`, `ConnectionsRemoteNamespace`).
  `packages/api/peer/src/connections/contract.ts` was deleted; the peer package
  re-exports the package types and depends on it.
- The `connections` Remote namespace now exposes **both** phase-1
  `status`/`setRemote` and phase-2 `pairs.*`. `@deepseek-ai/dsh-api-peer` now
  publishes `./typert` and `./remote`; `api-remotes` mounts both contributions
  into the one namespace (gateway merges descriptors). `packages/api/remotes`
  and `packages/api/peer` project references/lockfile importers were added.
- Web: the Connections page renders the P2 paired-devices panel through the
  dedicated `settings.connections.pairs` slot (rendered after the page content);
  the duplicate registration into `remoteConnection.extensions` was removed.
- TUI: one Connections page (no separate `remote` page) with phase-1 device /
  address / switch / Tailscale rows followed by phase-2 invite / join / pending
  accept-deny / paired remove-rekey rows.
- CLI: `dsh connections …` and `dsh remote …` both parse without booting a
  profile and print their own help; generated CLI help is current.

## B. Web “Could not load remote connection settings” — root cause and fix

Root cause: the section accessed `scope.remote.connections`, but the
`remote-connection` client plugin never declared the nested service in its
inject set. Cordis resolves `ctx.remote.<name>` only through
`reflect.props['remote.<name>']`; without `'remote.connections'` in `inject`,
the nested lookup returned `undefined` and the card marked itself failed
without ever issuing a request. The P2 panel additionally failed with
`Failed to execute 'fetch' on 'Window': Illegal invocation` because it stored
the bare global `fetch` and called it as a method, and it sent the wrong
gateway envelope (`payload` instead of `payload.args`, no `request` wrapper).

Fixes:
- `inject` now includes `'remote.connections'` (and the `ctx.inject` scope does
  too), so the card calls the namespace.
- The pairs controller binds `fetch` to `globalThis`, sends
  `{ payload: { args } }` and wraps a single parameter as `{ request }`, matching
  the generated Remote call shape.
- Read failures now render the panel’s `failed` line instead of a competing
  alert.

Headless Chromium on a fresh 2.4 install: the device card and the paired-device
panel both load; “Could not load remote connection settings” and “Could not load
paired devices” are gone (screenshots in `RELEASE-2.4-EVIDENCE/`).

## C. Safety around service-affecting commands

- `assertInvocationHome()` refuses `dsh service install|uninstall|start|stop|restart`,
  `dsh remote on|off`, `dsh tailscale serve|stop`, and every mutating
  `dsh worker` command when the recorded `install-state.dshHome` differs from
  the invocation’s resolved `DSH_HOME` (clear error, exit 1). Read-only commands
  (`service status/logs`, `remote status`, `tailscale status/url`, `worker status`)
  stay usable. Explicit `deps.statePath` remains a test/integration seam.
- Linux shipped unit now uses `Restart=always` (was `on-failure`); the launchd
  plist now uses unconditional `<key>KeepAlive</key><true/>`, matching it.
  `dsh service restart` already uses `systemctl --user daemon-reload` +
  `systemctl --user restart` (atomic stop+start on systemd). Combined with
  `Restart=always`, a failed start is retried instead of leaving the unit
  stopped with exit 0.
- Verified refusal with a mismatched scratch install-state; the scratch
  `systemctl` guard blocked the live unit names on every attempt.

## D. P2 report items

1. **invites.json locking + atomic write** — every mutator now goes through
   `PairStore.mutate()`: `withFileLock(invitesPath)` for the cross-process
   read-modify-write, and a synchronous temp-file + `renameSync` commit (0600)
   for the file itself. `renamePair`, `commitPair`, `rewriteSecrets`, and
   `updateEndpoints` use `writeFileAtomic` for pair entries; `answerJoin` now
   writes the pair and the accepted status in one locked document.
2. **Join recovery after restart** — `join()` persists
   `connections/joins.json` (0600, locked, atomic) with the invite payload,
   poll token, and endpoint. `pollJoin()` falls back to that record, commits the
   pair, then removes the record. Proven with a new store process.
3. **Sealed request bodies for `on('data')` consumers** — the decrypted buffer
   is now delivered once through `on('data')`/`once('data')` and `emit('end')`,
   while `for await` and `read()` mark the same delivery, so no consumer shape
   sees the consumed ciphertext.
4. **`peer/follow` on plain-HTTP LAN** — refused (the allowed alternative) with
   `peer/follow-unsealed-lan` on any non-loopback `http:` sealed pair, in both
   the harness client and the profile bridge. Unary calls stay sealed; the
   profile bridge’s clear Authorization header is now deleted when sealing (the
   harness client had the same bug and is fixed).
5. **Malformed user pair file** — `PeerPairingsStore.mergePairs()` skips a
   malformed `connections/pairs/*.yaml` with one bounded diagnostic and keeps
   loading the other files; the device-name reader skips it too.
6. **Endpoint health/failover** — the profile bridge `PeerClient` accepts the
   ranked endpoint list, probes/rotates on transport failure, and a module-level
   health score keeps short-lived clients starting with the last healthy
   endpoint. Follow’s watchdog probe therefore also refreshes endpoint health.
7. **Approval card origin** — `askLabel()` now appends a short device
   fingerprint derived from the paired device id (`fp xxxxxxxxxxxx`), so two
   identically named devices are distinguishable; durable notices keep the
   alias.

## E. Worker

- `dsh worker install` now checks `peer-job-bindings.json` before restarting a
  live unit and defers with the recovery command when jobs are active (unless
  `--force`/`--now`), matching `reseed`/`restart`/`reconcile`.
- `docs/subsystems/peer.md` and `.zh.md` document the stable composition hash,
  Jarvis’s `profile_hash` pin, and the idle-restart behaviour.

## F. Version

The tree keeps `0.2.3-enpoi.2`. The release workflow appends the next unused
sequence to the tree base; with `.1`, `.2`, `.3` published, `.4` resolves as the
next release without a tree version bump. The artifact was built with
`DSH_CLIENT_VERSION=0.2.3-enpoi.2.4` so client metadata names the release.

## Gates

| Gate | Result |
|---|---|
| Frozen offline install (root, profile, TUI) | PASS |
| `pnpm run typecheck` (5 gates) | **5/5 PASS** |
| `pnpm run build:official` (10 gates) | **10/10 PASS** |
| `gen-cli-help --check` | PASS |
| `gen-config-catalog --check` | PASS |
| `gen-client-catalog --check` | PASS |
| `gen-cordis-catalog --check` | PASS |
| `gen-tool-catalog --check` | PASS |
| TUI `typecheck` | PASS |
| TUI release build (`scripts/build-enpoi-tui.sh`) | ready (73M runtime closure, 22M compiled) |
| Profile plugins (`profile/web/build-plugins.sh`) | PASS |
| Profile template check | PASS |
| Mounted-packages resolution | PASS (244 names / 682 entries) |
| Bash syntax (`bash -n` on changed shell scripts) | PASS |
| Peer + CLI suites (connections, capacity, job-bindings, service, remote, worker, tailscale) | 75/75 PASS |
| remote-connection client suite | 383/383 PASS |
| Sidebar cwd-group tests (`tree.client`, `workspace-browser`) | 208/208 PASS |
| Profile worker-seed / peer-carrier / peer-identity | 34/34 PASS |
| `install-profile-merge` spec | 83/83 PASS |

Pre-existing failures reproduced from `enpoi/stable` (not caused here): 12
`session-controller` execution-state/session-presets cases, the W1 worker W11
timeout, and 40 TUI `verify:build` environment checks. One merged-only
`list-scheduling` expectation (`cwdCounts`) was aligned.

## Proofs

All proofs are scratch-only and guarded. Full transcript:
`tui-fork-spike/RELEASE-2.4-EVIDENCE/proofs.txt`; screenshots:
`connections-off.png`, `connections-on-lan-qr.png`,
`connections-tailnet-served-qr.png`.

1. **Fresh 2.4 install, port 3197** — off: `127.0.0.1:3197` only; on: loopback +
   `192.168.188.139:3197`, LAN 401, LAN warning and one QR per reachable address;
   fake tailscale served adds MagicDNS + Tailscale IP addresses and QRs; off
   returns to loopback. Paired-devices panel renders.
2. **Two hosts over sealed plain HTTP** — A `127.0.0.1:3197`, B
   `127.0.0.2:3198`; A invite → B join → A pending/accept → both list each
   other; sealed `handshake`/`list` succeed A→B and B→A; `peer/follow` on the
   non-loopback pair is refused with `peer/follow-unsealed-lan`; revoke on A
   makes B’s next call fail immediately; a new process resumed the persisted
   join after the mid-pairing interruption and completed the pair.
3. **Upgrade** — unit rendering is covered by tests (`Restart=always`, launchd
   `KeepAlive`), the profile merge engine passes 83/83, the sessions sidebar
   groups are re-proven on the merged tree, and the artifact smoke-boots. A
   full installer-driven published-2.3 → 2.4 update was **not** executed offline
   in this lane (see deviations).
4. **Sidebar** — `tree.client.spec.ts` + `workspace-browser.client.spec.tsx`
   208/208 PASS on the merged tree.

## Deviations / not done

- Full 2.3→2.4 installer update was not run: the installer’s update path needs
  the published release or an explicit source rebuild, and this lane is offline.
  The evidence is the passing unit/profile-merge/sidebar checks plus the
  artifact smoke boot; the 2.4 install itself is the fresh-install proof.
- Web-side invite/join was exercised through the CLI and the Web page was
  proven to render/load the panels; the two-host acceptance used the CLI and
  the sealed `PeerClient`, not two browser sessions.
- Approval-raised-on-B-answered-from-A was not driven end-to-end (requires a
  live remote ask/session); D9’s alias+fingerprint rendering is in place.
- `peer/follow` is **refused** on unsealed plain-HTTP LAN rather than sealed
  (the task allowed either).
- TUI `verify:build` has 40 environment-dependent failures; `compile` and
  `typecheck` pass and the release TUI script reports ready.

## OBSERVATIONS & BUGS

1. **Two `connections` Remote services exist on the Host.** P1’s
   `dsh-host-connections` and P2’s `connectionsService` both claim namespace
   `connections`. The client merges the two contributions, but a Host-side
   namespace registry that assumes one owner could reject or shadow one set.
   In this build `status` came from the P1 service and `pairs.*` from the P2
   service; the Web page needed both. A future cleanup should give the peer
   service a distinct namespace or delegate through one owner.
2. **`enpoi-connections` is not resolvable in a bare source profile.** The
   profile plugin peer-depends on `@deepseek-ai/dsh-api-peer`, which only exists
   after the installer creates harness foreign links (or a profile install).
   Running a source checkout without profile `node_modules` makes
   `connectionsService` unavailable and the pairs panel fails; the release
   installer path is fine. `profile/web/build-plugins.sh` also treats an
   environment variable named `NODE_BIN` as the node executable, so a caller
   that exports `NODE_BIN` as a directory (as build lanes often do) makes it
   fail with “could not read canonical build flags”.
3. **`install-state.dshHome` guard is bypassed by the `deps.statePath` test
   seam.** That is intentional for integration tests, but a future caller that
   exposes `--install-state` directly should still run the comparison.
4. **`answerJoin` now writes the pair and the accepted marker under one lock,
   but the joining side still trusts the poll response for the accepted host
   endpoints.** The invite public keys are correctly not re-trusted; the
   endpoint list is validated only structurally.
5. **`pollJoin` recovery is keyed by request id.** A join record left after the
   invite expires is pruned on the next read, but a request id collision across
   two homes would be ambiguous; ids are UUIDs in practice.
6. **Endpoint failover uses a process-local health map.** It survives the
   short-lived client instances inside one Host process, not a Host restart.
   The follow watchdog gives the periodic refresh, not a standalone timer.
7. **Launchd `KeepAlive=true` respawns clean exits too.** That matches the
   Linux `Restart=always` requirement, but an unexpected clean `--no-open`
   attach-exit now loops with `ThrottleInterval=5` instead of stopping. If that
   was intentional before, it is a behaviour change worth noting in release
   notes.
8. **Cordis nested-service access is easy to get wrong.** The P1 bug was a
   missing `remote.connections` inject; the same pattern (`ctx.remote.<ns>`
   without an inject entry) will silently return `undefined` for any future
   namespace instead of failing at load.
9. **TUI `verify:build` is not a reliable release gate in this environment.**
   It depends on host tools/network and 40 checks fail before the TUI code is
   reached; the release build script is the meaningful TUI gate.
