# Context System v2 in the Web profile

Short map of the Enpoi Context System v2 pieces mounted by `profile/web`. The
authoritative design is `D3-context-system-spec.md` under
`/data/enpoi-merge-20261127/work/compaction-2026-12/`; the creator guide is
`docs/creator/08-context-management.md`.

## Mounted plugins

- `@deepseek-ai/dsh-embedder` (`id: context.embeddings`) — ONNX sidecar,
  Granite 97M R2 int8 by default, lazy load, no download at boot, tier
  `off | light | standard | quality`, `arena: false` (bulk-throughput measured).
- `@deepseek-ai/dsh-context-recall` (`id: context.recall`) — per-project
  `context.db` index, `ctx_search` / `ctx_expand`, recall hints, durable
  live-embed queue, git-state reconciliation and cosine topic grouping.
- `enpoi-whiteboard` — the free-form Markdown Board (`board_read` /
  `board_write`) plus the legacy `whiteboard` group as hidden aliases.
- `enpoi-memory` — durable memory tools; `memory_search` delegates to
  `ctx_search source=memory` when the recall plugin is mounted and records new
  facts into the recall index.

## Tool groups

| group | members |
|---|---|
| `context` | `ctx_search`, `ctx_expand` |
| `whiteboard` (Board) | `board_read`, `board_write` |
| `memory` | `memory_save`, `memory_search`, `memory_confirm`, `memory_rescind` |

## Child surface

`SHARED_CHILD_KEEP` keeps `whiteboard_read`, `board_read` and
`compressor_retrieve`; `SHARED_CHILD_DENY` denies the legacy `whiteboard_*`
mutations and `board_write`. The whiteboard plugin refusal is the execution
backstop; the catalog removal keeps a child from seeing a tool it cannot use.
An operator may enable `context.board.subagentsWrite` to allow attributed child
writes.

## Settings summary (`enpoi-orchestration.parameters.context`)

- `context.engine`: `legacy` (default) or `v2`.
- `context.recall.*`: `enabled`, `ftsTopN: 50`, `vectorWeight: 2`,
  `topicThreshold: 0.8`, recency/status boosts, `hintCount: 3`,
  `hintTokens: 400`, `preEditHints`, `scope`, `memoryAlias`.
- `context.embeddings.*`: `tier`, model/threads/dims overrides, `arena: false`,
  `idleUnloadSec`, `maxRssMB: auto`, `download`, `modelRoot`.
- `context.budget.*`, `context.board.*`, `context.keeper.*`,
  `context.compartments.*`: resolved by `@deepseek-ai/dsh-context-engine`.

## Embedding models on air-gapped hosts

The release never bundles an embedding model. First semantic search downloads
the host's tier model in the background; FTS-only search works meanwhile, and
the model can be fetched ahead of time on a connected machine.

```
# 1. See the host's chosen tier, model and what is installed.
dsh context models status

# 2. Download now (resumable, checksum-verified). Honours a mirror.
dsh context models fetch --mirror https://hf-mirror.example

# 3. After copying $DSH_HOME/context/models/embeddings to the offline host:
dsh context models status

# 4. Reclaim disk: remove model directories no project index references.
dsh context models remove --dry-run
dsh context models remove
```

- The mirror can also be set with `DSH_CONTEXT_MIRROR` or the
  `context.embeddings.mirror` setting; pinned revisions and SHA-256 checksums
  still reject a tampered mirror copy.
- `fetch` verifies an existing complete model and downloads nothing (update is
  idempotent), so it is safe to run at every boot or in a provisioning script.
- `remove` keeps every model referenced by a project's `index_manifest` plus
  the host's currently resolved tier model; everything else is deleted.
- Set `context.embeddings.download = false` to make a missing model a hard
  no-op (FTS-only) on a locked-down host.
