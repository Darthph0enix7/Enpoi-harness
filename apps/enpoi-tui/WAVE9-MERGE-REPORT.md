# WAVE 9 — merge of 9A, council-fence correction, Host/TUI follow-ups

Date: 2026-12-01
TUI: `/data/enpoi-merge-20261127/work/tui-fork-spike/wt-w7` · branch `enpoi/wave7`
Host: `/data/enpoi-merge-20261127/work/implementation-20261129/host-tui-src`
Node: `/data/enpoi-merge-20261127/toolchain/node-v24.22.3-linux-x64/bin` (24.22.3)

## 1. Merge

`enpoi/9a` (`a4e0c601`, "launchpad group default, Host settings entry, side-panel
default, shared key hints") was a direct descendant of wave7 tip `443e0223`, so it
merged fast-forward. The follow-ups in this report are commit **`b214e550`**
(`feat(wave9): merge 9A follow-ups`) on `enpoi/wave7`. TUI rebuilt with
`npm run compile:src` on Node 24.22.3.

## 2. Council fence correction (A) — D42 overreached

The register row D42 had folded `web_fetch`, `custom_research-fetch` and
`custom_research-verify` into `RETRIEVAL_TOOLS` and denied every retrieval tool to
the deliberation tier. That is wrong: the policy is **council seats + referee +
chair = read-only + web_search (+ memory_search + todo)**; only shell/mutation and
fleet control-plane are fenced. Deliberation must be able to research.

Changes in `profile/web/packages/enpoi-council/src/core/fiber.ts`:

- `WEB_RESEARCH_TOOLS` names the web half (`web_search`, `web_fetch`,
  `custom_research-fetch`, `custom_research-verify`); `RETRIEVAL_TOOLS` is now
  file-reads + that set and stays the broker's surface.
- `DEBATER_DENIED_TOOLS` is `COUNCIL_DENIED_TOOLS + bash` — **no retrieval
  denial**. Seats/referee/chair keep `read`/`glob`/`grep`/`read_image` + all web
  tools + `memory_search`/`todo_write`; the whiteboard keep-list still wins.
- Control-plane/MCP/`tool_groups`/`present`/harness-authoring/Team/council
  registration denials are unchanged (the D42 hardening that was correct).
- The retrieval-fence semantics are preserved as an explicit opt-in:
  `councilDenyList(registered, { retrieval: false })` restores the strict
  broker-only tier; `BROKER_KEPT_TOOLS` remains exactly `RETRIEVAL_TOOLS`.
- Referee/chair comments and the chair persona no longer claim "no file access".

Evidence / tests:

- `profile/web/packages/enpoi-council/tests/council-engine.spec.ts` now asserts
  seats keep the read-only research surface, the control-plane stays denied, and
  the `{ retrieval: false }` fence still removes every retrieval tool.
- `profile/web/packages/enpoi-capabilities/tests/child-surfaces.spec.ts`: added a
  production-surface assertion that `ORACLE_TOOL_FILTER.deny` does not name
  `web_search`/`web_fetch` and that council seats keep the four web tools; the
  `tool_groups` reachability test now treats council seats as deliberately fenced
  (D42) instead of expecting them to carry it.
- Role allowlists (`packages/subagent/tool-subagent/src/index.ts`):
  `ROLE_CHILD_ALLOW.explorer` gained `web_search` (librarian/oracle already had
  it; `ORACLE_TOOL_FILTER` is a deny list and does not name it). The try-it
  overlay disables `web-search-exa`, which is why 9B captures lacked it; the
  production role surface now names it explicitly, with a test.
- `captures/wave9-merge/council-seat-request.mock.json` is the mock try-it
  orchestrator surface (53 tools, Wave 9B request/header) intersected with the
  live `councilDenyList`: 19 seat tools, web tools kept (web_fetch +
  custom_research pair), all of `send_message`/`wait_agent`/`interrupt_agent`/
  `list_agents`/`tool_groups`/`present`/`mcp*` absent, `bash` absent. The 9B
  live seat capture had exactly the same 12 base tools with retrieval fenced;
  adding the restored `read`/`glob`/`grep`/`read_image` + `web_fetch` +
  `custom_research-fetch`/`-verify` gives the same 19. `web_search` is added by
  the production allowlist whenever a search provider is mounted.

`ENPOI-DIVERGENCES.md` D42 was rewritten to the corrected contract (read-only
research kept; do not fold new web tools into the seat fence by default).

## 3. Accepted 9B recommendations (B)

| Item | Decision / change |
|---|---|
| Progressive `exit_plan_mode` | Kept (9B profile prose already corrected). |
| `interrupt_agent` allow | Kept for operator seats (live 2.134 behaviour); children/council seats still deny it. |
| `subagent.role` schema | **Required** restored (`packages/subagent/tool-subagent/src/index.ts`); the role-less test now asserts the schema-boundary rejection. Compiled `lib/index.js` updated to match. |
| `official-plugins` / `personalized-pages` skills | Kept. The real try-it skill catalog still lists both and no `office` (`captures/wave9-merge/skills-no-office.txt`, 0 matches). |
| Operator tool-group override migration | New `migrateOperatorMembers` in `profile/web/packages/enpoi-tool-groups/src/catalog.ts`: `cordis_inspect_list` / `cordis_inspect_query` → `cordis_inspect` at load, de-duplicated, **one warning per group/name**. Test in `tool-groups.spec.ts` proves rewrite + once-only warning. Registered as **D43**. |
| D2 register wording | `~/dsh-migration/52-tool-surface-inventory.md` D2 rewritten to the shipped behaviour: operator presets **keep** `send_message`/`list_agents`/`wait_agent`/`interrupt_agent` for child recovery; every child and council seat denies all four; no id-reuse lane, no polling. |

`ENPOI-DIVERGENCES.md` also gained **D44** (required `subagent.role`).

## 4. TUI follow-ups from the 9A review (C)

1. **Drawer opacity at 80×24.** `SidePanelLayout`'s drawer now bleeds through the
   page-margin columns on the right (`right={-outerEdges.right}`, width includes
   them) and is `opaque`, so the chat's right gutter/transcript can no longer
   show through (`s…`, `ee`) or bleed beside the drawer. The drawer stays after
   the chat in paint order (above the transcript).
2. **Host settings General.** `HOST_SETTINGS_PAGES` entries carry a real
   one-line `description` (Permissions / Models / Capabilities / Tool groups /
   Skills / MCP / Plugins / Theme / Update) and General renders it instead of
   “Host settings page”. Models is clarified rather than dropped (“model
   catalogue and hidden-model flags (Providers adds/edits routes)”). **Terminal**
   was added to the Host settings tab row (clickable at ≥100 columns) in addition
   to the General row.
3. **Terminal settings `?` overlay / key hints.** `src/screens/Settings.tsx`
   now uses the shared `KeyHelpOverlay` on `?` (Esc closes it first) and keeps
   its localized navigation footer, which also advertises `?`. The legacy
   `panelStore.setHint` callers for **btw** and **plugins** were migrated to
   `setKeyHints` with the existing localized segments; the capability `s`
   fallback no longer duplicates a panel that already declares its keys, and an
   empty declaration is respected. The side-panel `?` overlay now paints as an
   **opaque absolute layer over the still-mounted body** (Files/Btw drafts and
   scroll survive); verified in the live run (Files `/data` persisted across
   `?` open/close).
4. **Stale fixture.** `scripts/verify-side-panel-keys.tsx` now derives the live
   panel roster (`resolveSidePanelIds(ALL_SIDE_PANELS, …)`) instead of a
   historical list, uses the compact default width (`chat=83`, resize `79`,
   zoom `56`), and tests inline mode (the narrow drawer makes 80/90 columns
   split-available, so the old “90 cols” case was no longer “unavailable”).

## 5. End-to-end verification (D)

Root launcher, exact command:

```
ENPOI_TRYIT_RT=$HOME/tui-w9-rt ENPOI_TRYIT_PORT=3199 ENPOI_TRYIT_HTTPS_PORT=8450 \
  bash /data/enpoi-merge-20261127/work/tui-fork-spike/try-it/real-up.sh
```

driven in a private tmux session at 120×40 and 80×24. Captures:
`captures/wave9-merge/`.

| Check | Result |
|---|---|
| Launchpad model after restart | `Free · Orchestrator` at both sizes (build `enpoi/wave7 b214e550`). |
| Side panel open by default | First chat frame shows the right column (`120x40-chat-panel.txt`). |
| `/settings` → General | Lands on `Host settings › general`; every page opens: Permissions, Models, Capabilities, Tool groups, Skills, MCP, Plugins, Theme, Update (`120x40-settings-*.txt`). |
| Terminal tab | Present in the tab row at 120; opens the Terminal settings screen; Esc returns to General. |
| Terminal `?` overlay | Renders `Keys · Terminal` at 120×40 and 80×24. |
| Side-panel `?` overlay | Renders over the mounted body; Files path (`/data`) survives open/close (`120x40-panel-files-keys.txt`). |
| Drawer at 80×24 | No transcript bleed at the right edge; `?` overlay clean (`80x24-panel-drawer*.txt`). |
| Council seat snapshot (mock) | Web tools kept + no control plane (`council-seat-request.mock.json`, §2). |
| Skills list | `official-plugins`, `personalized-pages`, `research`, tier1–3; **no `office`** (`skills-no-office.txt`). |

No live harness/profile/service was changed. The try-it runtime (`~/tui-w9-rt`)
is private; the launcher and Host were stopped by their own owner cleanup, the
tmux sessions were closed by name, and both ports (3199/8450) are free. No
processes remain.

## 6. Gates

TUI (Node 24.22.3, `wt-w7`):

| Gate | Result |
|---|---|
| `npx tsc -p tsconfig.typecheck.json` | pass |
| `npm run compile:src` | pass |
| `node scripts/run-verify-build.mjs` | **13/101 failed — exactly the wave7 baseline** (`verify:cli`, `oauth`, `plugin-grants`, `plugin-feed`, `plugin-lifecycle`, `theme-hotswap`, `initial-prompt`, `image-preview`, `composer-image-tokens`, `approval-visibility`, `channel-ui`, `migrate-sessions`, `btw`). No new failure. |
| `verify-side-panel-keys` | pass (updated fixture) |
| `verify-side-panel-layout` / `verify-key-hints` / `verify-settings-pages` / `verify-tui-settings` | pass |
| `verify-i18n` | pass (2403 entries, no dead keys) |
| `verify-herdr-integration` | pass standalone (one parallel-run flake during `verify:build`, green on re-run) |

Host:

| Gate | Result |
|---|---|
| `profile/web` vitest: `enpoi-council/tests` + `enpoi-tool-groups/tests` | 12 files / **182 tests passed** |
| `enpoi-capabilities/tests/child-surfaces.spec.ts` | 14 passed |
| `tool-subagent/tests/child-tool-filter.spec.ts` | 32 passed |
| `host-tui-src.patch` regenerated (`diff -ruN` vs `integrated-src`) | **120 files**, `patch -p1 --dry-run -d integrated-src` clean |

Both plugin bundles used by the Host were rebuilt with `profile/web/build-plugins.sh`
(`enpoi-council`, `enpoi-tool-groups`); `packages/subagent/tool-subagent` JS was
kept in sync for the schema/allowlist changes.

## 7. Notes / environment

- `/data` was at 100% (≈0 free) during the first build; the disposable
  `toolchain/tmp/node-compile-cache` (2.0 GB) was removed to let the profile
  bundles build. `/data` now has ~2.0 GB free; no project source/evidence was
  deleted.
- `builtinPanels.tsx` still uses the legacy `panelStore.setHint` for the
  **agents** panel (`[ ] panels`); it was outside the btw/plugins migration and
  is a candidate for the same `setKeyHints` treatment.
