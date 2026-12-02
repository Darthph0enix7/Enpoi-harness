# SYNC FIXES — merge and Host verification

## TUI merge

`enpoi/sync-fixes` (`fb4a42af`) merged into `enpoi/wave3` with no conflicts
(merge commit `96d13152`). It adds:
- per-provider 10s timeouts + failure isolation for `listModels`, and a
  try/catch around provider registry reads (the model picker cannot strand on a
  hung route);
- subagent-origin child sessions resolved through their durable parent and
  opened read-only (Host subagent address, info notice, parent needed to
  continue).

Existing wave3 session-admin/fork-title/save code is intact after the merge.

## Host hunks

All five groups from `sync-verify/sync-fixes.patch` are present in
`host-tui-src`:
- `packages/settings/settings/src/index.ts`: `normalizeImportedSection`
  (`reasoningEfforts.false` → `off`), `PER_ENTRY_IMPORT` provider-per-entry
  import, per-entry rejection file;
- `packages/settings/settings/tests/*`: fixture/import tests;
- `packages/api/session-controller/src/client/sessions/service.ts`: released
  reference is an `AbortError`;
- `packages/client/ui-sidebar-right/src/client/session-view.ts`: ignores the
  expected AbortError;
- `packages/client/ui-brand-enpoi/src/client/CapabilitiesBody.tsx`:
  `refreshCapabilities()` when the tab becomes visible.

Rebuilt: `build:lib:host`, `build:lib:client`, `build:web`,
`profile/web/build-plugins.sh`; focused Host tests: settings configuration 33
passed, session-controller create/fork 14 passed. `host-tui-src.patch`
regenerated from the current tree (47 files, dry-run clean).

## Smoke (120×40)

- Mock launcher: `/model` opened immediately (Lane Mock 1, Reasoning effort);
  `/export` opened the save-location dialog; `/sessions` showed the workspace +
  recent session; `/settings fleet` rendered; Files opened earlier in the same
  build.
- Real free launcher: `Baidu: ERNIE-5.5-Flash-Preview (free)`; `/model` opened
  immediately; `/export` opened the save dialog pre-filled under the real
  workspace; `/sessions` showed the workspace/session; `/settings fleet`
  showed the free route; `/files` opened.
- Child read-only: the mock Host has no subagent child and a synthetic child
  log was not admitted by the Host catalog, so this specific PTY case was not
  exercised. The merged code path (parent lookup + subagent address + notice)
  typechecks and is covered by the sync branch change; noted as a smoke gap.

## Gates

TUI typecheck/emitted build, save-location, model-picker UI/groups,
composer-draft-model-switch, wave3a: green. Known baseline
`verify:composer-draft-screen-switch` and `run-verify-build` failures unchanged.

No live/system changes; test Hosts/TUI/tmux stopped.
