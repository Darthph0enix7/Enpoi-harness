# Test health

The suites that gate most changes are expected to be **green**. A red test is
fixed (stale expectation, broken fixture, or real bug) or removed with a
justification in the same change; it is never skipped or left for the next lane
to triage.

## Running the core suites

Use the repository toolchain Node so `vitest` resolves the workspace packages:

```sh
export PATH=/data/enpoi-merge-20261127/toolchain/node-v24.22.3-linux-x64/bin:$PATH
pnpm install --frozen-lockfile --offline   # once per worktree

npx vitest run \
  packages/api/peer/tests \
  packages/api/gateway/tests \
  packages/api/remotes/tests \
  packages/api/session-controller/tests \
  packages/api/settings-controller/tests \
  packages/client/remote-connection/tests \
  packages/client/ui-settings-models/tests \
  packages/client/ui-settings-general/tests \
  packages/client/ui-settings-account/tests \
  packages/boot/plugin-manager/tests \
  packages/host/update-engine/tests \
  packages/client/ui-update/tests
```

A single file or test:

```sh
npx vitest run packages/api/peer/tests/host.spec.ts
npx vitest run packages/api/peer/tests/host.spec.ts -t "route evaluation"
```

Full pre-commit gate (from the lane preamble):

```sh
pnpm typecheck
pnpm build:official
```

## Rules

- **Green or justified.** Fix the test (stale expectation / harness) or the
  source bug. Deleting a test is allowed only when the tested feature was
  intentionally removed, and the deletion must carry a note saying so.
- **No ambient home in fixtures.** Unit fixtures must not read the developer's
  real `~/.dsh`; set `DSH_HOME` or pass explicit paths (see `pairings.spec.ts`).
- **Provide every injected service a controller uses.** A new `ctx.<service>`
  read in a controller means every unit harness must provide it, even as an
  empty stub (see `test-remote.ts` `workspaceRegistry`).
- **Fixtures track the wire.** When a client switches read channel (for example
  raw `chains` → `settings.describeArtifact`), update the fixture to the current
  channel instead of asserting on the old one.
- **pnpm is part of the contract.** Tests that drive real pnpm must use a
  package form pnpm actually builds (a packed tarball for build approval, not a
  linked directory dependency).

## Fixed in this pass

| Suite | Failure | Root cause | Fix |
| --- | --- | --- | --- |
| `peer/tests/host.spec.ts` | 22 failures: `create ... Cannot read properties of undefined (reading 'list')` | `SessionCommandController.create` now resolves a cwd through the injected `workspaceRegistry` (`5d10f4be30`); the peer harness never provided it. | Added `provideEmptyWorkspaceRegistry` to both harness builders in the spec. |
| `session-controller/tests/execution-state.host.spec.ts` | 5 failures, same `workspaceRegistry.list` error | Same injected-service gap in the shared `createSessionTestRemote` harness. | `test-remote.ts` provides an empty `workspaceRegistry` when the test has none. |
| `session-controller/tests/session-presets.host.spec.ts` | 8 failures: blank Session not reused | Workspace-aware `create` reuses only attached Workspace members; the stub never recorded `attachSession`, and an explicit membership fixture was overridden. | Stub records attaches for the default case and honors an explicit `workspace` fixture literally. |
| `session-controller/tests/summary-list.host.spec.ts` | `service "workspaceRegistry" has been registered` | The shared remote helper now installs the empty registry before the spec provided its own. | The harness accepts a registry and installs it before building the remote. |
| `client/ui-brand-enpoi` + `tsconfig.base.json` | new `@deepseek-ai/dsh-host-enpoi-terminal/shared` import failed in client tests | The subpath had no tsconfig path and resolved to an unbuilt `lib/`. | Added the `/shared` path mapping and a project reference to `host/enpoi-terminal`. |
| `peer/tests/pairings.spec.ts` | absent file returned real pairings; legacy warning test saw 4 rows instead of 2 | `PeerPairingsStore` merges `$DSH_HOME/connections/pairs` (`890fab0f47`), so tests read the developer's real home. | `pairings.spec.ts` points `DSH_HOME` at a temp dir per test. |
| `ui-brand-enpoi/tests/agent-models.client.spec.tsx` | picker showed no `Groups` / `Stable` / `2 models` | Fixture still answered the retired raw-`chains` shape; the picker reads `settings.describeArtifact` → `modelChains.resolved` (`b0220d9df5`). | Fixture now returns a resolved-group artifact (`{ revision, changed, value }`). |
| `ui-settings-general/tests/shell.client.spec.ts` | expected section id `remote-connection`, got `connections` | Connections unification renamed the section (`a18a120cc5`). | Updated `PRODUCT_SECTIONS` and its comment. |
| `ui-settings-general/tests/section-icon.client.spec.tsx` | could not find `Account menu` button | Fork keeps the account menu Desktop-only and gives plain Web a direct Settings launcher (`495d3bad19`). | Click the Web `Settings` button directly. |
| `ui-settings-general/tests/settings-frame-regression.client.spec.tsx` | unmatched `connections/sync.*`; jsdom `scrollIntoView` unhandled error | New sync section reads six sync endpoints the shared mock did not answer; jsdom lacks `scrollIntoView`. | Added the six defaults to `remoteDefaultResponses`; polyfilled `scrollIntoView` in the spec. |
| `boot/plugin-manager/tests/manager.spec.ts` | build approval never blocked | pnpm 11 links a directory dependency without running its install script. | Fixture `pnpm pack`s the addon and installs the tarball, so approval is exercised. |
| `boot/plugin-manager/tests/manager.spec.ts` | expected `FILE_LOCK_TIMEOUT`, operation succeeded | Nonce lock records (`1339abc258`) reclaim a record naming our own PID as stale residue. | Contention fixture now names another live process (`process.ppid`). |
