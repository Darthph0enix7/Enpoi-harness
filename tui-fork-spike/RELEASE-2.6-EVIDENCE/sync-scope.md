# Sync rework — proof scope

## Proven in this lane

1. **Normalization / equivalence** (`connections-sync.spec.ts`):
   - `normalizeValue` is idempotent for every category; device fields strip
     recursively; set-like array order is hash-stable.
   - `kilo` with a different `pool` and a different model order normalizes
     equal; `{chain:"free"}` and `{provider:"kilo",model:"kilo-auto/free"}`
     normalize equal when this device resolves the chain.
   - The live 2.5 provider catalog carries per-device model fields
     (`reasoningEfforts`), so the fetched model catalog is excluded from
     provider identity the same way `pool` is.

2. **First contact / conflicts / resolve** (unit + sealed-HTTP integration):
   - receive adopts the peer silently, send keeps local and dominates, both
     with a genuine difference opens one `first-contact` conflict with a field
     diff.
   - `resolve(mine)` and `resolve(theirs)` merge both vectors, bump once, push,
     and leave zero conflicts on both sides (the mirror row clears).
   - after a baseline, a real concurrent edit is `both-edited` with a diff.

3. **Direction / progress / lock** (unit + client):
   - `setMode(receive)` pulls within the coalesced tick; status reports peer
     modes and the effective flow.
   - `SyncRunState` reports phase/category/index/counts and a finish report.
   - a `settings.mutate` slowed to 120 ms per item does not block `setMode`
     (< 1 s), proving the file lock is no longer held across the write.
   - the Web controller starts its poll, polls faster during a run, and
     surfaces a resolve failure instead of a silent spinner.

4. **Deletions / skills scope**:
   - tombstone → pending → Apply removes; Keep pins.
   - deletion resolves `$DSH_HOME/skills` and `~/.agents/skills`; a profile-only
     (shipped/bundled) tree is kept+pinned with a reason.
   - fsops `skills.list` now classifies source/editable/deletable/syncable and
     finds/deletes across both operator roots (28 fsops tests pass).

5. **Migration of the real 2.5 state** (`sync-migration.txt`):
   the actual `server` `sync-state.json` (version 1, 8 conflicts) loads through
   the v2 store; `kilo` and the two `{chain:free}` personas are dropped as
   normalize-equal/equivalent, leaving 5 genuine conflicts (opencode-go,
   opencode, openrouter, catalog:uiPreferences, default-model), each retagged
   `first-contact` with a bounded diff.

6. **Two hosts over real sealed plain HTTP** (`connections-sync.integration.spec.ts`):
   A on 127.0.0.1:3197 and B on 127.0.0.2:3198, real `node:http` servers and
   sealed request bodies: provider + key transfer (sealed, no plaintext),
   concurrent conflict + resolve both sides, pending deletion + Keep, groups +
   default model, restart from disk with no duplication.

## Not completed in this lane

The brief's final proof — build the artifact, install TWO scratch hosts via
`scripts/install.sh` from a local feed, drive Remote-ON → pair → seed
divergent-but-equivalent live shapes → assert spurious-conflict-free adoption /
resolve / pending skill deletion on the Skills page / QR fullscreen / progress
in headless Chromium, with screenshots — was **not** run end to end.

Reasons (all environment-bound, not product gaps):
- The lane has no live-style profile install: `scripts/install.sh` needs a
  published/local feed and a managed unit restart; only the harness artifact can
  be staged here. The 2.6 report hit the same wall (`web-profile-blocker.txt`).
- The Skills page lives in the patched `dsh-better-sidebar` bundle
  (`Rebuild-sidebar.sh` copies `sidebar-patch/src` over the installed npm
  package and rebuilds it against a real `$DSH_HOME`). The patch source now
  carries the inline Apply/Keep row, but rebuilding it would write a live
  profile, which this lane is forbidden to touch.
- The nested `apps/enpoi-tui` install in this worktree has pre-existing,
  unrelated compile errors in untouched files (React 19 ref typings, missing
  harness packages); the three changed TUI files typecheck clean, but a full
  TUI `tsc` exit 0 could not be reproduced here without the fork dev install.

Artifact built and sha256 recorded in `sync-artifact-sha256.txt`. The functional
claim is carried by the unit + sealed-HTTP two-host + client + fsops suites and
the real-2.5-state migration above.
