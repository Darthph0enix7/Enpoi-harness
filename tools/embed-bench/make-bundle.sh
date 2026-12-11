#!/usr/bin/env bash
# Assemble the portable embedding-bench bundle (code + private corpus + runner).
# Model weights are NOT bundled; run.sh downloads them on the target.
set -euo pipefail
cd "$(dirname "$0")"
CACHE="${ENPOI_EMBED_BENCH_CACHE:-$HOME/.cache/enpoi-embed-bench}"
OUTDIR="${OUTDIR:-/data/enpoi-merge-20261127/work/compaction-2026-12/bench}"
STAGE="$(mktemp -d /tmp/opencode/w47c-bundle.XXXXXX)"
DEST="$STAGE/embed-bench-portable"
mkdir -p "$DEST/corpus"
cp models.json package.json package-lock.json run.sh README.md .gitignore "$DEST/"
cp -r src "$DEST/"
cp "$CACHE/corpus/embed-docs.json" "$CACHE/corpus/embed-queries.json" "$DEST/corpus/"
chmod 700 "$DEST/corpus"
chmod 600 "$DEST/corpus/"*.json
cat > "$DEST/PORTABLE-NOTES.txt" <<'NOTE'
Portable embed-bench bundle (Enpoi T4).

Run on the target:
  ./run.sh              # auto-downloads models, then benchmarks
  ./run.sh --profile mac # force arm64-safe model set

Apple Silicon / any arm64: the Granite model_quint8_avx2.onnx artifact is
AVX2-only and must NOT be used. run.sh auto-selects the mac profile on arm64,
which skips it and uses the fp32 Granite reference instead.

The corpus/ directory contains private owner session text. Keep the bundle
mode 0600 and delete it after the run. Model weights land in
~/.cache/enpoi-embed-bench (override with ENPOI_EMBED_BENCH_CACHE).
NOTE
mkdir -p "$OUTDIR"
tar czf "$OUTDIR/embed-bench-portable.tgz" -C "$STAGE" embed-bench-portable
chmod 600 "$OUTDIR/embed-bench-portable.tgz"
rm -rf "$STAGE"
echo "wrote $OUTDIR/embed-bench-portable.tgz"
ls -l "$OUTDIR/embed-bench-portable.tgz"
