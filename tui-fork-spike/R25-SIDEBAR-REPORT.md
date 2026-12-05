# R25 — Sidebar grouping, Capabilities drawer consolidation, retired skills

Branch: `enpoi/r25-sidebar` (worktree `/data/enpoi-merge-20261127/work/release/wt-25a`,
from `enpoi/stable` = `c501aac18f` / `0.2.3-enpoi.2.4`).
Node 24.22.3, pnpm 11.28.5. No Oracle. Live `~/.dsh`, live units and `~/Jarvis_V2`
untouched; a PATH `systemctl` wrapper refused `dsh-web.service`/`enpoi-worker.service`.
Stable/beta not pushed. Scratch was cleaned after capture.

## 1. Left sidebar — one Other group

`packages/client/ui-workspace/src/client/tree.ts`
- Removed the per-cwd virtual-folder split. Every Session outside a registered
  Workspace now lands in **one** `Other sessions` group (key `UNGROUPED_KEY`) at
  the bottom, rendered newest-first (browser-local manual order still wins).
- The Other total uses the Host `cwdCounts` aggregate (minus cwds owned by a
  Workspace root) so the count paints before rows page in; `max(aggregate, loaded)`
  avoids undercounting. No whole-catalog pull on expand — paging rides the normal
  scroll/watermark path.
- **Exact-root display attach (decision):** a Session whose cwd exactly equals a
  registered Workspace root is shown under that Workspace when the registry does
  not list it as a member. This is display-only — nothing is written. It fixes the
  old bare `~`/`/home/adam` group sitting beside the `adam` Workspace. A Workspace
  header count uses `max(loaded members, cwdCounts[root])` so the 423 root Sessions
  read inline on `adam` instead of a separate folder.
- Other keeps the watermark rules: running / awaiting / unread rows are never
  capped, and a new effect reveals Other once when it holds a attention Session
  (an explicit user collapse is respected).
- `WorkspaceBrowser.tsx` drops the virtual-folder expansion/paging plumbing and
  the group-header “Add workspace” button; `Rows.tsx` renders the count on the
  label line.

`packages/client/ui-workspace/src/client/index.ts`
- **“Add as workspace” moved into the Session row ⋯ menu**
  (`session.addAsWorkspace`, order 460). Offered for any Session whose cwd is not
  already a registered root (so it works from the flat Other list), gated off on
  the read-only viewer page; it calls the existing `workspace.adoptCwd`.

`Rows.module.css`
- `.projectText` is a row (title + count), `.groupCount` is `margin-left:auto`,
  right-aligned and muted, `tabular-nums`. No second line.

Locales: added `group.otherSessions` (8 locales) and `menu.addAsWorkspace`.

## 2. Capabilities drawer — consolidated

`packages/client/ui-brand-enpoi/src/client/CapabilitiesBody.tsx` (+ CSS, locales)
- **Skills**: one continuous section `Skills N/M`. Each row carries a muted source
  chip (`Bundled` / `Custom` / `Project` / `Plugin` / …) plus a `model-only` tag;
  a compact source filter chip row appears when a skill set spans >1 source.
  The separate `Specialist Skills · Bundled/Custom/Project` blocks are gone.
- **MCP**: one `MCP` section. Each configured server is a row with heartbeat,
  toggle and a disclosure that expands to the tools it exposes. The separate
  `MCP Tool Suites` + `MCP Tools` sections are merged. A stored `mcp__*` flag whose
  tool no longer exists is shown dimmed under its server (or under an
  `Unassigned tools` disclosure) as a `stale` row with a **Remove** action that
  unsets `capabilities.tools.<id>` — never as a live tool.
- Descriptions are clamped to one line and expand on click. Rows are compact.
- Audit of the rest: Permissions (single strip), Subagents, Councils, Tool Groups
  and Tools remain because they are distinct live registries; duplicates removed
  were the source-split skills blocks and the MCP tools section. Core stored tool
  flags stay live guard rows (D54), so only MCP disappearance is treated as stale.

## 3. Retired upstream skills

- `profile/web/cordis.patch.yml`: top-level `creation-recommendations`,
  `client-ui-creation-recommendations`, `plugin-recommendations`,
  `client-ui-plugin-recommendations` rows are `disabled: true` for fresh installs.
- `profile/web/retired-capabilities.txt`: same four ids, so the 2.4→R25 update
  merge appends the rows and `retire_profile_patch_rows` forces any live override
  back to `disabled: true`.
- Disabling the extensions removes `official-plugins` and `personalized-pages` from
  the runtime skill registry, so they are absent from both the model catalog
  (`<available_skills>`) and `skills.list invocation:'model'` (the drawer source).
  `dsh-doc` is kept. No static catalog ships them.

## Verification

Gates on the worktree:

| Gate | Result |
|---|---|
| `vitest` `packages/client/ui-workspace` + `ui-brand-enpoi/capabilities-body` + `scripts/install-profile-merge.spec.ts` | **684 passed** |
| `pnpm typecheck` | **5/5 passed** |
| `pnpm build:official` | **10/10 passed** (415 client artifacts) |

### Scratch Host proof (port 3211)

- Host: the published `0.2.3-enpoi.2.4` artifact tree, installed into a scratch
  prefix/home with `--no-service --no-open`. `DSH_HOME/sessions` +
  `storages/workspace.json` + `storages/dsh_fast.json` are a read-only copy of live
  `~/.dsh`.
- **Before** = the published artifact as shipped (client libs + profile).
- **After** = the same artifact tree with the locally built
  `apps/web/dist` and `packages/client/ui-{workspace,brand-enpoi}/lib` from this
  worktree, and the R25 retired rows appended to the scratch profile (exactly what
  `install.sh --update` applies).
- Both states captured with headless Chromium
  (`PLAYWRIGHT_BROWSERS_PATH=/data/enpoi-merge-20261127/toolchain/pw-browsers`).

Screenshots in `tui-fork-spike/R25-SIDEBAR-EVIDENCE/`:

| | 1440 | 390 |
|---|---|---|
| before sidebar (bloat, counts under labels) | `before-sidebar-collapsed-1440.png`, `before-sidebar-expanded-1440.png` | `before-sidebar-collapsed-390.png` |
| after sidebar (Other collapsed / expanded) | `after-sidebar-collapsed-1440.png`, `after-sidebar-expanded-1440.png` | `after-sidebar-collapsed-390.png` |
| before drawer (split skills + MCP Tools) | `before-drawer-1440.png` | `before-drawer-390.png` |
| after drawer (one Skills, one MCP) | `after-drawer-1440.png` | `after-drawer-390.png` |

At 390 the left sidebar is an overlay (a single toggle); the collapsed capture is
the representative shot, and the after drawer was captured with a session bound so
its skill rows load.

### Count check — drawer skills == model-visible skills

On the AFTER scratch Host, `skills.list` with `invocation:'model'` (the same
source the drawer reads and the basis of the model catalog) returned exactly
**6**: `dsh-doc, research, test, tier1-workflow, tier2-workflow, tier3-workflow`.
The AFTER drawer header reads **Skills 6/6** with the same six rows.
`official-plugins` and `personalized-pages` are absent from both — this is the
retirement proof, since the BEFORE drawer (and the 2.4 Host) listed them.

## OBSERVATIONS & BUGS

1. **Pre-existing failures on `enpoi/stable` (not caused by R25).** Running the
   pristine base with the same node_modules reproduces: `agent-models.client.spec`
   “renders the embedded picker … not raw keys” (`findByText('Groups')`), and
   `permissions-defaults.client.spec` (mirror parity ×2 + creator-surface length).
   The checked-in `permissions-defaults.generated.ts` is stale against the branch
   profile (it lacks the 2.4 `connections_*` tools). I did **not** regenerate it —
   that is unrelated churn and touches the pre-existing failure — so those four
   base failures remain. `agent-models` also fails alone on a clean stash.
2. **Other total is a best-effort aggregate.** `cwdCounts` is catalog-wide and does
   not distinguish Workspace members whose own cwd is a subdirectory, so a
   Workspace-attached session in a subdir can inflate Other by one. Exact
   Workspace-root cwds are excluded from Other.
3. **Workspace header count is approximate.** It is
   `max(loaded members, cwdCounts[workspace root])`; a Workspace whose members work
   in subdirectories may show fewer than its true total until rows page in.
4. **Display-attach is display-only.** A Session with cwd == a Workspace root shows
   under that Workspace but is not attached; it has no persisted membership until
   “Add as workspace” (or the move dialog) writes one. Its drag order stays in the
   browser-local account, not the Workspace order.
5. **“Add as workspace” is offered from every Session menu**, not only Other rows,
   whenever the cwd is not already a registered root. This is intentional so the
   action is reachable from the flat list; on a viewer page it is hidden.
6. **Mobile capability drawer candidate chain.** At 390, opening the bottom-nav
   Capabilities panel in defaults mode before any session is mounted shows
   `Skills 0/0` (no session candidate for `skills.list`). With a session mounted it
   reads 6/6. This candidate-chain behaviour predates R25; it is not a data loss.
7. **Screenshots are not a repackaged tarball.** The AFTER state is the published
   2.4 artifact tree with the locally built client bundles and the R25 profile rows
   swapped in; `build:official` was green, but the run did not re-pack a full
   `dsh-harness` archive.
8. **Stale-flag removal is MCP-only.** Core stored tool flags remain live guard rows
   (the D54 contract) so an off-switch for a seat-filtered tool is never silently
   deleted.
9. **Live `~` is gone, not moved.** The 423 root sessions are display-attached to
   `adam`; no workspace file is written by this branch, so on disk they are still
   outside the Workspace until an operator adopts/moves them.
