# embed-bench (T4)

Standalone, dev-only benchmark for the Enpoi context-system embedding sidecar
(spec `D3 §10`, plan `D4 T4`). It settles the model choice with real numbers from
the actual `onnxruntime-node` CPU path. It is **not** a product dependency and is
not part of the pnpm workspace; dependencies live here only.

## What it measures

- **Performance** per model artifact and `intraOpNumThreads` (1, 2, 4):
  - cold load ms (tokenizer + ONNX session);
  - warm per-256-token chunk p50/p95 (batch 1, padded/truncated to 256 tokens);
  - bulk indexing throughput (docs/s, batch 8);
  - peak RSS (`/proc/self/status` `VmHWM`), RSS after load, RSS after session release;
  - CPU % over the embed phase (`process.cpuUsage`).
- **Quality** on a labelled owner-session set: recall@1, recall@5, MRR@10 for
  FTS5-only, dense-vector-only, and hybrid RRF (k=60), overall and by query type.
- Each model runs in its **own child process**, so "RSS after unload" is process
  exit — the same lifecycle boundary the sidecar uses (kill the child).

## Models (pinned revisions; see `models.json`)

| slug | artifact | dims | notes |
|---|---|---|---|
| `granite-97m-r2` | `model_quint8_avx2.onnx` (98 MB) | 384 | x64-AVX2 only; **do not use on arm64** |
| `granite-97m-r2` (fp32) | `model.onnx` (390 MB) | 384 | arm64-safe reference |
| `embeddinggemma-2-text` | `model_q4.onnx` + 174 MB data | 768 / 256 MRL | text tower only; query/doc prefixes |
| `embeddinggemma-300m` | `model_q4.onnx` + 197 MB data | 768 / 256 MRL | text only; query/doc prefixes |
| `minilm-l6-v2` | `model_quantized.onnx` (23 MB) | 384 | English reference baseline |

Prompt templates come from the model cards:
EmbeddingGemma uses `task: search result | query: {q}` for queries and
`title: none | text: {d}` for documents; Granite R2 and MiniLM use none.

## Corpus (private, not committed)

The labelled corpus is built read-only from the owner's `~/.dsh` sessions, stored
outside git under `~/.cache/enpoi-embed-bench/corpus/` and
`~/context-bench-corpus/`. `embed-docs.json` holds 600 document chunks;
`embed-queries.json` holds 80 labelled queries (German / English / Turkish,
cross-language, code identifiers/paths/config keys, and "what did we decide").
Secret-looking strings were redacted during extraction.

## Run

```bash
node src/download-models.mjs            # verified by pinned size
node src/run-bench.mjs --profile server # 1,2,4 threads, all models
node src/run-bench.mjs --profile mac    # arm64-safe models only (no AVX2 Granite)
```

Or the portable bundle: `./run.sh` (installs deps, downloads models, runs).
Outputs `embed-bench-<profile>.json` and `.md`.

Override the cache with `ENPOI_EMBED_BENCH_CACHE` and the corpus with
`--corpus DIR`. Set `HF_TOKEN` for Hugging Face access.

## Notes / caveats

- `onnxruntime-node` is pinned to 1.23.2 (needed by EmbeddingGemma-2 q4
  `GatherBlockQuantized`); `@huggingface/transformers` is used **only** for
  tokenization.
- The Granite `model_quint8_avx2.onnx` graph is AVX2-specialised. On Apple
  Silicon / arm64 use the fp32 artifact (or a verified arm int8 export).
- Latency uses 256-token padded batch-1 inputs so results are comparable across
  models; real chunks are shorter and will be faster.
