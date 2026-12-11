#!/usr/bin/env bash
# Portable embedding bench runner. Requires Node >= 22 (Node 24 recommended).
#   ./run.sh [--profile server|mac] [--corpus DIR] [--out PREFIX]
# Model weights are downloaded on first run into ~/.cache/enpoi-embed-bench (override
# with ENPOI_EMBED_BENCH_CACHE). Hugging Face token: set HF_TOKEN for gated/rate-limited access.
set -euo pipefail
cd "$(dirname "$0")"
NODE="${NODE:-node}"
if ! command -v "$NODE" >/dev/null 2>&1; then echo "error: node >= 22 is required" >&2; exit 1; fi
if [ ! -d node_modules ]; then
  echo "[run.sh] installing bench-only devDependencies (onnxruntime-node, @huggingface/transformers)…" >&2
  npm install --no-audit --no-fund
fi
ARCH="$("$NODE" -p 'process.arch')"
PROFILE="server"
ARGS=()
for a in "$@"; do ARGS+=("$a"); done
# default profile is mac on arm64 (excludes the AVX2-only Granite quint8 artifact)
if [ "$ARCH" = "arm64" ]; then PROFILE="mac"; fi
CORPUS="${CORPUS:-corpus}"
OUT="${OUT:-embed-bench-$PROFILE}"
"$NODE" src/download-models.mjs
"$NODE" src/run-bench.mjs --profile "$PROFILE" --corpus "$CORPUS" --out "$OUT" "${ARGS[@]}"
