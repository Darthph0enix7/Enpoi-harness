# Context System v2 — user and creator guide

How the Web profile keeps a long session small, keeps the project visible, and
makes earlier work searchable. Design authority is
`D3-context-system-spec.md` (`/data/enpoi-merge-20261127/work/compaction-2026-12/`);
the creator-facing summary is `docs/creator/08-context-management.md`.

## 1. The engine at a glance

`context.engine` selects the behavior per deployment:

| Value | Behavior |
|---|---|
| `legacy` | Shipped default. Pressure compaction + Keeper checkpoints as before. |
| `v2` | Budget curve, deterministic turn digests, real Keeper folds, fold cards, Context runs, hybrid recall. |

Under `v2` the request is assembled in layers (D3 §2–§3):

| Layer | Content | Budget |
|---|---|---|
| L1 | system prompt + tool schemas | frozen per epoch |
| L2 | compacted history | compartments |
| L3 | Keeper block (vision, state, directives, decisions, open items) | `context.budget.keeper` |
| L4 | deterministic/LLM compartments | `context.compartments.*` |
| L5 | recent tail (never folded) | `context.budget.tail` |
| L6 | project briefing board | `context.board.*` |
| L7 | recall hints | `context.recall.*` |

**Soft limit curve.** `soft(window)` is log2-interpolated between `rMax` at
`w0` (64k) and `rMin` at `w1` (1M), then shaped by `exponent` (`1` = the D3
curve). `hard = soft × hardFactor`. Settings → Context plots this curve and
shows the routed conversation and Keeper routes on it. A soft override below
`fixed + minWorkingTokens` is silently floored — the readout says so.

**Folds are automatic.** The engine prepares a fold in the background and
applies it at a safe moment (root turn idle with no child or tool in flight,
hold timeout, hard pressure, or a model switch). The model never asks the
operator to compact and never summarizes history itself. A v2 fold writes a
durable in-chat **context card** and a **Context runs** row; the transcript
itself is never edited.

## 2. Keeper

- `context.keeper.chain` (default `free`) is the background model group. The
  Keeper writes compartments plus a bounded Keeper block; when it fails, times
  out, or returns invalid output twice, the deterministic compartment is used
  instead. Folds never block a turn on a model.
- The Keeper block is bounded by `clamp(soft × blockRatio, blockMin,
  blockMax)` (shipped 2k–16k tokens). The newest block is injected with the
  Keeper state; older versions stay searchable.
- Child sessions fold deterministically by default
  (`context.subagents.keeper: deterministic`).
- Settings → Context → Advanced exposes the Keeper route (also in the sidebar
  Agent Models panel), block size, and checkpoint multiplier. The legacy
  `personas.keeper` value is migrated into `context.keeper.chain` once and then
  ignored.

## 3. Board = project briefing

The board is one free-form Markdown text per project, not an entry list.

- **What it is for:** what the project is, its vision, where the code and docs
  live, conventions, and the current focus. Keep it short and durable; update
  it when the project changes, not every turn.
- **Tools:** `board_read()` returns `{ text, version }`;
  `board_write({ text, baseVersion })` replaces the whole text;
  `board_write({ old, new, baseVersion })` is a literal unique-match edit. A
  stale `baseVersion` is a conflict; an over-budget write is refused with the
  current size. Identical content is a no-op.
- **Authorship:** the root session writes; children read by default.
  `context.board.subagentsWrite: true` allows attributed child writes.
- **Delivery:** the root sees `### Project briefing board (vN)` in runtime
  context. Every local subagent receives `## Project briefing` — the board plus
  `## Current state` from the newest Keeper block — as a system section, so
  `includeRuntimeContext: false` cannot drop it. A spawn prompt therefore
  carries the task, scope, and acceptance only, never the project explanation.
  The same seam covers every local spawn path: the `subagent` tool, the Oracle
  reviewer and its evidence-research child, and council seats/broker
  (debater, referee, chair, curator). Council seats also receive the parent's
  Living Brief in their council prompt; that deliberation context is separate
  from the board, which is not an exemption. Roles are gated by
  `context.subagents.briefingRoles` (default all roles). The section is
  re-evaluated at each assembly, so a continuable child sees a later board
  update on its next step.
- **Budget:** `context.board.*` — `ratio` 0.01, `min` 2000, `max` 3000 tokens.
- **Client:** Watchtower shows “Project briefing (shared with subagents)” and
  saves through the same version-CAS host path as `board_write`.

The five legacy `whiteboard_*` aliases are retired (doc 117); `board_read`
and `board_write` are the only board tools and the tool group is `board`.

## 4. Recall: `ctx_search`, `ctx_expand`, hints

- `ctx_search` is hybrid FTS5 + int8 vector retrieval over the project store:
  user messages, reports, compartments, Keeper versions, ledger rows, board
  versions, memory facts and trace/error lines (exact identifiers, FTS only).
  Raw tool bodies are not indexed.
- Results are time-aware: absolute date and age, session/turn, actor,
  **CURRENT vs superseded**, `by you (this session)`, and git state for change
  hits (`in HEAD ✓` / `reverted` / `unknown`). Hits group by topic.
- `ctx_expand` returns the exact original events behind a compartment, ledger
  id, or seq range, bounded; a truncated result names the seq to continue from.
- Hints: a small reference-only block on a user message, and a one-line
  ledger hint before edit/write when the path has history. Both are settings.
- Children keep `ctx_search`, `ctx_expand` and the read-only board; the legacy
  `board_write` is denied to them (the legacy `whiteboard_*` aliases are retired).
- `memory_search` delegates to `ctx_search source=memory` when recall is
  mounted; the local memory DB remains the fallback.

## 5. Embeddings and offline hosts

The release never bundles an embedding model. Tiers: `off`, `light`,
`standard`, `quality`, or `auto`. The shipped standard tier is Granite 97M R2
int8; first semantic search warms it in the background, and search answers
keyword-only until the index is ready. Idle unload, a RAM gate
(`maxRssMB: auto`) and a single embedder process per host are built in.

```
dsh context models status      # tier, model, installed files
dsh context models fetch       # resumable, checksum-verified; --mirror …
dsh context models remove      # GC model dirs no project index references
```

Set `context.embeddings.mirror` or `DSH_CONTEXT_MIRROR` for a mirror;
`download: false` makes a missing model a silent FTS-only no-op. Copy
`$DSH_HOME/context/models/embeddings/` to an offline host, then run `status`.

## 6. Storage and lifecycle

`$DSH_HOME/context/projects/<projectId>/context.db` (SQLite WAL) holds ledger,
compartments, Keeper/board versions, FTS5 tables, int8 vectors, an index
manifest and the durable embed queue. Session logs stay authoritative; the
database is rebuildable. `dsh context rebuild [--project] [--reembed]` replays
the logs. `context.storage.maxProjectMB` (512) prunes the oldest raw-text FTS
rows first and never ledger/compartments/directives. Media captions are
indexed only when `context.media.index` is on.

## 7. Settings map (`enpoi-orchestration.parameters.context`)

| Key | Default | Meaning |
|---|---|---|
| `engine` | `legacy` | `legacy` \| `v2` |
| `enabled` | `true` | master switch |
| `budget.rMax` / `rMin` | 0.65 / 0.20 | soft share at 64k / 1M |
| `budget.w0` / `w1` | 65536 / 1048576 | curve endpoints |
| `budget.exponent` | 1 | curve shape |
| `budget.hardFactor` | 1.4 | hard = soft × factor |
| `budget.safetyMarginRatio` | 0.02 | physical cap margin |
| `budget.postFoldRatio` | 0.5 | post-fold working set |
| `budget.tailRatio` | 0.2 | recent tail |
| `budget.digestBatchRatio` | 0.15 | batch threshold |
| `budget.minWorkingTokens` | 8192 | room above fixed layers |
| `budget.overrides` | `{}` | scoped soft/hard/target/tail/board/keeper overrides |
| `keeper.enabled` / `chain` | true / `free` | background fold model |
| `keeper.holdTimeoutSec` | 600 | apply hold |
| `keeper.blockRatio` / `blockMin` / `blockMax` | 0.04 / 2000 / 16000 | Keeper block |
| `keeper.inputBudgetRatio` | 0.5 | chunk input share |
| `keeper.outputFloorTokens` | 768 | output floor |
| `modelSwitch.keeperTimeoutMs` | 120000 | synchronous switch fold |
| `subagents.keeper` | `deterministic` | child fold tier |
| `subagents.briefing` | true | deliver the project briefing to children |
| `subagents.briefingTokens` | auto | briefing ceiling (`min(12k, 8% window)`) |
| `subagents.briefingRoles` | all | roles that receive it |
| `compartments.budgetRatio` | 0.18 | L4 budget |
| `compartments.factsTokens` | 4000 | deterministic facts appendix |
| `compartments.detReportChars` | 2000 | R/S cut |
| `compartments.pasteKeepChars` | 2000 | paste head kept in a digest |
| `board.ratio` / `min` / `max` | 0.05 / 2000 / 12000 | board budget |
| `board.subagentsWrite` | false | attributed child writes |
| `recall.hints` / `hintCount` / `hintTokens` | true / 4 / 1200 | user-message hints |
| `recall.snippetChars` | 1200 | quoted context in results |
| `recall.preEditHints` | true | ledger hint before edit/write |
| `recall.recencyHalfLifeDays` | 30 | ranking decay |
| `recall.supersedeSim` | 0.86 | supersession similarity |
| `recall.expandMaxRatio` | 0.05 | `ctx_expand` default bound |
| `recall.annThreshold` | 300000 | ANN cutover |
| `embeddings.tier` | auto | off/light/standard/quality |
| `embeddings.model` / `dims` / `threads` | auto | overrides |
| `embeddings.idleUnloadSec` | 300 | idle unload |
| `embeddings.maxRssMB` | auto | RAM gate |
| `embeddings.download` / `mirror` | true / null | fetch control |
| `media.index` / `maxMB` | captions / 200 | media captions |
| `storage.maxProjectMB` | 512 | per-project cap |
| `spill.inlineTokens` | auto | spill threshold |
| `spill.expireUnreferencedDays` | 30 | spill retention |

Recall also reads `context.recall.enabled`, `ftsTopN` (50), `vectorWeight`
(2), `defaultLimit` (20, clamped 1–50), `hintCount` (3, capped 5), `hintTokens` (1200),
`snippetChars` (1200) and `hintThreshold` (0.02) from its plugin config.
Memory parameters live under `enpoi-orchestration.parameters.memory`
(`retrieverTopK` 20, `retrieverCharBudget` 20000, `retrieverItemChars` 4000,
`getMaxIds` 100). Every value is data with a shipped default; a
deployment overrides it in the settings document (Settings → Context, or a
fenced `settings.mutate`).

## 8. Troubleshooting

| Symptom | Cause / fix |
|---|---|
| Search says `(keyword)` | Embedder warming, unloaded, or RAM-gated. Run `dsh context models status`; wait for `ready` or lower the tier. |
| No semantic hits after a copy | Copy `$DSH_HOME/context/models/embeddings`, then `dsh context models fetch` (idempotent). |
| Model never folds | `context.keeper.chain` resolves to a disabled group or the Keeper is off. Check `context.keeper.enabled` and the route readout. |
| Folds show deterministic compartments | Keeper failed validation twice or the chain was unavailable; inspect the context card's route and the diagnostic log. |
| Board write refused | Over `context.board.*` budget or a stale `baseVersion`; shorten and re-read. |
| Child has no briefing | `context.subagents.briefing` off, role not in `briefingRoles`, or the board is empty. The briefing fails open to empty. |
| Session log rejects a span after a crash | Run `tsx scripts/repair-session-span.ts --in <session.v5.jsonl.zstd> --out <repaired> --report <report.json>`. It rewrites only offending `compaction/summary`/`compaction/prune` payloads, preserves every other byte, and refuses unknown corruption unless `--allow-partial`. |
| Context runs empty | The session has no compaction telemetry yet, or the client read raced the first turn. Refresh the pane. |
| Settings write seems reverted | A stale describe echo; the client drops echoes older than the newest local edit. Re-open Settings → Context. |

## 9. Operator files

- `packages/compaction/context-engine` — pure budgets, settings, digests,
  Keeper schema/prompt/validation, Keeper block, fold state.
- `packages/compaction/compaction-basic/src/context-v2*.ts` — live wiring.
- `packages/context/{context-store,recall,embedder}` — index, search, sidecar.
- `profile/web/packages/enpoi-whiteboard` — project briefing + board tools.
- `profile/web/packages/enpoi-context-keeper` — legacy checkpoints and the v2
  Keeper service.
- `profile/web/packages/enpoi-diagnostics/src/context-runs.ts` — Context runs.
