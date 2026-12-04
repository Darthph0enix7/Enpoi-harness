# Capabilities drawer truth + header dropdown ordering

Branch: `enpoi/capabilities-dropdowns` (worktree `/data/enpoi-merge-20261127/work/release/wt-capui`)
Base: `enpoi/release-2.4` @ `1a01e6e049`
Date: 2026-12-04

Node 24.22.3. No Oracle. No live harness writes. Stable/beta not pushed.

## Summary

1. **Capabilities panel (Issue 1).** The drawer's skill rows came from
   `skills/list`, which filtered to *user-invocable* skills. The runtime model
   catalog (`<available_skills>`) is filtered by `modelInvocable`, so
   model-only skills (`official-plugins`, `personalized-pages`) were in the
   agent's context but absent from the drawer. The same drawer also built tool
   rows from a static list + stored flags, and had no tool-group surface.
2. **Office skill (Issue 1b).** D41 still ships the rows disabled, but the
   *additive* profile merge never edits an existing live row, so a 2.3 install
   with an enabled `skill-office` row kept Office after update. Added a
   data-driven `retired-capabilities.txt` + installer pass that forces retired
   top-level rows to `disabled: true`.
3. **Dropdown ordering (Issue 2).** The jobs header dropdown sorted live rows
   oldest-first (`left.startedAt - right.startedAt`); the sub-agent header
   catalog had lost the fork's `orderedCatalogEntries` during the 0.2.x merge
   and rendered catalog/creation order. Re-applied running-first then
   most-recent ordering to both Web dropdowns and both TUI equivalents.

## Issue 1 — panel derives from the runtime registry

### Root cause

`packages/api/session-controller/src/skill-catalog.ts` always did
`.filter(isUserInvocable)`. The drawer requested that method directly
(`/api/skills.list`). The model catalog is built by `tool-skill` with
`.filter(isModelInvocable)`. A skill with `userInvocable: false,
modelInvocable: true` is therefore visible to the agent but hidden from the
panel (live sessions: `official-plugins`, `personalized-pages`).

Tools had a parallel gap: `enpoiCapabilities.registeredTools` existed but the
drawer only rendered `caps.tools` stored keys plus the static supervision
seeds. Tool groups (`toolGroups.list`/`set`) were not rendered at all.

### Changes

- `packages/api/session-controller/src/types.ts`
  - `SkillListRequest.invocation?: 'user' | 'model' | 'all'` (default `user`, so
    the composer's `/` menu is unchanged).
  - `SkillEntry` gains `userInvocable?` and `source?`.
- `packages/api/session-controller/src/skill-catalog.ts`
  - Filters by the requested invocation surface; adds `userInvocable` and the
    provider `source`.
- `packages/client/ui-brand-enpoi/src/client/CapabilitiesBody.tsx`
  - Skills request `invocation: 'model'` (the same source as the agent
    catalog), render grouped by discovery source, model-only entries tagged.
  - New `refreshTools()` reads `enpoiCapabilities.registeredTools`; the tool
    rows are the union of the live registry, stored flags, and the shipped
    supervision seeds. Unknown/plugin/MCP tools render by default; `mcp__*`
    rows group under **MCP Tools**.
  - New `refreshToolGroups()` / `toggleToolGroup()` read `toolGroups.list` and
    write either `toolGroups.set` (on-demand attach/detach) or the static
    group's settings `enabled` flag.
  - The static `KNOWN_CAPABILITIES` list is now only a label/seed overlay; it
    never hides a live row.
- `packages/client/ui-brand-enpoi/src/client/locales.ts` — the four group labels
  and source labels (en + zh).

### Evidence (scratch Host, port 3201)

A minimal scratch profile (base bundle, the same shape as a pre-D41 updater)
made the gap reproducible:

- Before (`release-2.4` @ `1a01e6e049`) `/api/skills.list` (default and even
  with `invocation:'model'`, which the old server ignores) returned **1**
  skill: `office`.
- After: `/api/skills.list` with `invocation:'model'` returned **3** skills
  (`office`, `official-plugins`, `personalized-pages`) — exactly the drawer's
  three rows, now split **Specialist Skills · Bundled** with the two
  model-only rows tagged.

Live-session cross-check: recent live headers carry
`official-plugins`, `personalized-pages`, `research`, `tier1-workflow`,
`tier2-workflow`, `tier3-workflow`; the old drawer showed only the
user-invocable subset.

Screenshots: `CAPABILITIES-DROPDOWNS-EVIDENCE/{before,after}-capabilities.png`.

## Issue 1b — Office removed from fresh install and update

- Fresh install: `profile/web/cordis.patch.yml` still has D41's
  `office-kit` / `workspace-dependencies` / `skill-office` rows with
  `disabled: true`.
- Update: new `profile/web/retired-capabilities.txt` (data, comments allowed)
  lists the retired ids. `scripts/install.sh` gains
  `retire_profile_patch_rows`, called from `refresh_profile_merges` after the
  additive patch merge. It forces each matching **top-level** live row to
  `disabled: true` (replacing an existing `disabled:`), backs up the live file,
  and is a no-op on missing list/parse doubt.
- Tests: `scripts/install-profile-merge.spec.ts` covers the enabled→disabled
  rewrite, leaving `office-to-pdf`/other rows untouched, and the missing-list
  no-op.
- Scratch proof: appending the shipped retirement rows to the scratch profile
  and restarting removed `office` from the model catalog
  (`official-plugins` + `personalized-pages` remained). This is the same
  transformation `retire_profile_patch_rows` applies to a 2.3 overlay.

Other upstream skills visible in the model catalog, **not** removed (need a
decision):

- `official-plugins` — from upstream `plugin-recommendations`
  (`packages/extensions/plugin-recommendations/src/skill.ts`).
- `personalized-pages` — from upstream `creation-recommendations`
  (`packages/extensions/creation-recommendations/src/skill.ts`).
- `dsh-doc` — intentional profile preset skill (D50/authoring), not a leak.

## Issue 2 — dropdown ordering

Re-applied the fork behaviour:

- `packages/client/ui-jobs/src/client/JobListAction.tsx` — live rows first,
  latest `startedAt` first, then settled newest `finishedAt` first (was
  oldest-first). The Session-panel jobs section already had the newest-live
  rule and is unchanged.
- `packages/client/ui-subagent/src/client/SubagentCatalog.tsx` — restored
  `orderedCatalogEntries` for **every** catalog level: running first, then the
  open turn's `subagentTiming.active.since` (running) / `summary.updatedAt`
  (settled), falling back to `createdAt`, stable on ties. Duplicate catalog
  ids are collapsed. Because this is applied in render, an open dropdown
  re-orders live as status frames arrive.
- TUI: `apps/enpoi-tui/src/components/JobsPanel.tsx` (`orderedJobs`) and
  `apps/enpoi-tui/src/components/SubagentDashboard.tsx`
  (`orderedSubagents`) use the same comparators.
- Tests: `job-list-action.client.spec.tsx` (live newest-first + settled
  newest-first), `conversation-ui.client.spec.tsx` (every level
  running→newest, duplicate collapse), plus the existing section/jobs
  ordering tests.

Evidence: with the copied root session (383 historical descendants, all
inactive) the before dropdown started at old Librarian/Explorer rows; the after
dropdown started at the newest Fixer rows. Screenshots:
`CAPABILITIES-DROPDOWNS-EVIDENCE/{before,after}-subagents.png`.

The copied historical session does not rehydrate old `job/*` records into the
live jobs roster, so the jobs dropdown could not be screenshotted from a
history-only copy without running an LLM turn; its ordering is pinned by the
jsdom test and the before/after diff.

## Verification

- Targeted unit/jsdom: 7 files, 291 tests (capabilities, jobs action+section,
  subagent catalog/section, session skill catalog, installer profile merge,
  update-maintenance) — all pass; one update-maintenance run flaked only when
  run alongside the parallel suite and passed in isolation/re-run.
- `pnpm typecheck` — 5/5 gates pass.
- `pnpm build:official` — 10/10 gates pass.
- Scratch Host verification: ports 3201 (this branch) and 3202 (base
  `release-2.4`), copied live sessions (`session-4c2ec141…` + descendants),
  read-only copies; systemctl wrapper refused live units; headless Chromium
  (Playwright, `PLAYWRIGHT_BROWSERS_PATH=/data/enpoi-merge-20261127/toolchain/pw-browsers`).
- Scratch cleaned after capture (hosts stopped, scratch `DSH_HOME`s removed).

## OBSERVATIONS & BUGS

- **Tools/groups RPC availability:** `enpoiCapabilities.registeredTools`,
  `enpoiRoles.list`, `enpoiCouncil.list` and `toolGroups.list` are
  profile-plugin services. A minimal/upstream profile answers 404 and the
  drawer honestly shows the error + the supervision seed rows. That is the
  correct fail-open behaviour, but it means a profile that loses the Enpoi
  plugins cannot enumerate its tools. No silent fallback list is fabricated.
- **Tool groups are session-scoped:** `toolGroups.list/set` require a live
  Agent. For a cold/historical session the drawer shows the registry error and
  cannot toggle groups. The skill catalog has a standing-preset fallback;
  tool groups do not. Consider a seat-default read later.
- **Jobs have no `updatedAt`:** the requirement says "most-recently-updated";
  `JobView` exposes only `startedAt`/`finishedAt`/`progress`. The comparators
  use latest start for live rows and latest finish for settled rows. If the
  host later adds a progress timestamp, use it for live rows.
- **D41 package remains installed:** Office source/package is still in the
  upstream dependency graph (intentional per D41); only the composed rows are
  retired. A future sync must keep the rows disabled and the retired list
  intact.
- **`retire_profile_patch_rows` normalizes the id line** (`- id: X` with a
  single space) when it rewrites a retired row. Harmless for the YAML dialect,
  but diff-noise if operators hand-format that line.
- **`skills/list` source is provider metadata:** a custom provider that omits
  `source` lands under the `session` group (shown verbatim as "Session
  registry"), never dropped.
- **Static catalogue rule:** `KNOWN_CAPABILITIES` is still used for labels and
  supervision seeds. Any future code that filters the drawer by it would
  reintroduce the original bug; the new test asserts a `__probe-dynamic__`-style
  unknown entry still renders.
- **TUI ordering has no automated test** (the app has no component test
  harness); the comparators are exported pure functions. Web jsdom tests cover
  the identical rule.
