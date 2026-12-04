# Sessions Sidebar Restoration — `enpoi/sessions-sidebar`

Branch: `enpoi/sessions-sidebar` (from `enpoi/stable` = `9863ba1258` / `0.2.3-enpoi.2.3`)
Worktree: `/data/enpoi-merge-20261127/work/release/wt-sessions`
Base: release clone `/data/enpoi-merge-20261127/work/release/harness`
Toolchain: Node `v24.22.3`, pnpm `11.28.5` (offline frozen install)
No Oracle. No writes to live `~/.dsh`, `dsh-web`, or `~/Jarvis_V2`. Branch only.

## Problem

After the 2.134 → 0.2.3 switch, 1,630 sessions had no Workspace. All of them landed
in one collapsed, label-less **Ungrouped** group, loaded 50 rows/page on scroll.
Most pages were subagent runs, so roots from ~45 cwds never surfaced. The
sidebar therefore looked as if sessions had been lost.

## What changed

### 1. Virtual cwd folders for Ungrouped sessions
`packages/client/ui-workspace/src/client/tree.ts`
- Ungrouped sessions are partitioned by cwd into virtual groups (`cwd:<normalized-path>`).
- Groups are ordered by the Host aggregate's recency order (see 2), newest cwd first.
- Each virtual group has a shortened path label (`~/deepseek-harness`,
  `/tmp/opencode/sandbox-a`), a member count, and its own persisted collapse key
  (`dsh.workspace.view.v5` `groupExpansion`). Ungrouped manual drag order is kept
  in the single legacy Ungrouped account.
- cwd-less leftovers still render in the label-less Ungrouped bucket.
- A virtual folder inherits the legacy Ungrouped expansion state until its own
  toggle records an explicit choice.

### 2. Host aggregate counts (no history reads)
`packages/api/session-controller/src/list.ts` + `types.ts`
- `session.list` now returns `cwdCounts`: root (non-subagent) session counts per
  normalized cwd across the whole catalog, excluding archived sessions. It is
  computed from the already-ordered header list, so no per-session history reads
  and no N+1 requests.
- `SessionListState` / manager snapshot carry the aggregate. The sidebar
  synthesizes a virtual folder for every cwd in the aggregate, so all ~45 groups
  and their counts paint on the first frame, before the rows are paged in.

### 3. Paging / visible budget
`WorkspaceBrowser.tsx`
- An expanded virtual folder with `sessionCount > loadedRows` keeps pulling older
  windows until its members are loaded or the catalog ends.
- Subagent rows remain excluded from the renderable budget (`sessionVisible`).
- Collapsed folders need no rows: the aggregate supplies the header count.

### 4. Running / attention rows always visible
- Removed the `SESSION_WATERMARK_AUTO_MAX = 50` cap in `requiredWatermark`.
  Running, running-child, pending-interaction, unread-completion, and current
  rows raise the watermark at any position (restores 2.134 behaviour).

### 5. “Add as workspace”
- New Host remote `workspace.adoptCwd({ path })`
  (`packages/api/workspace-controller/src/index.ts`, `commands.ts`,
  `packages/workspace/workspace/src/index.ts`): canonicalizes the path, creates or
  resolves the Workspace, refreshes the header index from persistence + live
  sessions, and attaches every Session whose canonical cwd matches via the
  existing `Workspace.attachSession` validation. One unreadable cwd is logged and
  skipped, never aborting the adoption.
- Each virtual folder header exposes an “Add workspace” button. It calls the new
  client `workspaces.adoptCwd`; the folder disappears into a real Workspace once
  the Workspace stream confirms. No automatic registration.

### 6. Flat search unchanged
`groupBy === 'flat'` and the existing `session.search` path are untouched and all
tests still pass.

## Tests / gates

- `packages/client/ui-workspace` — 573 passed (jsdom), including new cases:
  cwd splitting, recency ordering, aggregate count on a collapsed folder,
  per-folder adoption wiring, no-cap running/attention visibility.
- `packages/api/workspace-controller` — 17 passed, new host test proves
  `adoptCwd` attaches only canonical-cwd matches and skips other/nocwd sessions.
- `packages/api/session-controller` — 194 passed (manager/service/list/search),
  new test proves `cwdCounts` is catalog-wide, subagent-excluded, and present on a
  one-row window.
- `tsc -b` for workspace, both controllers, and `ui-workspace`: clean.
- `pnpm run build:official`: **10 passed, 0 failed, 0 skipped**.

## Scratch-host proof (port 3196)

Scratch `DSH_HOME` held a copy of live `~/.dsh/sessions` plus
`storages/workspace.json` + `storages/dsh_fast.json`; the directory was deleted
after the run. Headless Chromium (Playwright, toolchain browsers) screenshots:

- `tui-fork-spike/SESSIONS-BEFORE-sidebar.png` — base build: Workspace `adam` +
  one collapsed label-less **Ungrouped**. Nothing else visible.
- `tui-fork-spike/SESSIONS-AFTER-sidebar.png` — this branch: Workspace `adam`
  plus virtual cwd folders with counts (`/home/adam/deepseek-harness | 215`,
  `/home/adam/dsh-eval-ws | 44`, `/home/adam/workspace | 17`, `/tmp/...`, …),
  newest first.
- `tui-fork-spike/SESSIONS-AFTER-ADOPT-sidebar.png` — after clicking
  “Add workspace” on `/home/adam/workspace`: a real `workspace` Workspace appears
  at the top and the virtual `/home/adam/workspace` folder is gone;
  `workspace.json` gained `"/home/adam/workspace"` while sibling virtual folders
  (`/home/adam/workspace/diag`, …) remain.

Jarvis session `session-4c2ec141…` belongs to the `adam` Workspace and renders in
that group (workspace `adam` lists 368 members on live data).

Running-row visibility was verified by the jsdom no-cap test (a running row at
position 50+ stays visible). The scratch host has no live model turn, so no
authentic running row could be produced for a screenshot without a provider.

## TUI check (`apps/enpoi-tui`)

No port needed. `apps/enpoi-tui/src/sessions/view.ts` already groups
non-current-directory sessions by normalized cwd into `project` headers with
counts, sorts by latest activity, excludes subagent runs from the conversation
list by default, and feeds the same directory-menu buckets
(`sessions/workspaceCounts.ts`). It matches the new web grouping/counts; no TUI
code was changed.

## OBSERVATIONS & BUGS

1. **Aggregate counts are default-filter counts.** `cwdCounts` always excludes
   archived sessions. Under the “show archived” / “archived only” filters a
   collapsed virtual folder can show a count that does not include archived
   members until they are loaded. The rows themselves honour the filter.
2. **Counts do not distinguish blank sessions.** The Host cannot tell a blank
   placeholder from a root without reading metadata; blank non-current sessions
   can inflate a virtual count by one. This only affects folders that still hold
   a stray blank.
3. **Adoption requires the directory to exist now.** `adoptCwd` rejects with
   `workspace/invalid-path` when the recorded cwd no longer resolves (proven on
   the stale `/home/adam/deepseek-harness` path in the scratch run). That is
   correct for validation but means a deleted project cannot be adopted into a
   Workspace from the sidebar; its sessions stay virtual.
4. **Adoption attaches subagent runs too.** `adoptCwd` deliberately uses the same
   header set as startup bootstrap, so 1,182 subagent runs move into the
   Workspace account as well (they stay hidden). The workspace member count is
   therefore larger than the visible root count.
5. **Deep virtual folder expansion can page the whole catalog.** Expanding a
   folder with an aggregate count far above the loaded window pulls older
   windows until the catalog ends. It is user-initiated and single-flight, but on
   the live 2,000-session catalog expanding `deepseek-harness` (215) is the
   tens-of-pages case. Collapsed folders cost nothing.
6. **Labels depend on Host `home`.** On the scratch host `HOME` pointed at the
   scratch root, so screenshots show `/home/adam/...`; on live (`home =
   /home/adam`) the same labels render `~/deepseek-harness`.
7. **Legacy Ungrouped expansion stickiness.** A virtual folder with no explicit
   key follows the old Ungrouped flag. Toggling one folder writes an explicit
   key and stops following it; this is intentional for migration but can look
   inconsistent if a user had “Ungrouped” expanded before the upgrade.
