---
description: "Enpoi Context System v2 embeddings: a data-driven model catalog, cross-OS hardware tiering, a resumable hash-verified download manager, and the ctx.embedder host service."
kind: "package-reference"
---

# @deepseek-ai/dsh-embedder

## Summary

Context embeddings for the Enpoi Context System v2: a data-driven model
catalog, a cross-OS hardware probe and tier table, a resumable hash-verified
download manager, and the `ctx.embedder` host service that owns one ONNX
Runtime sidecar process per host.

## Table of Contents

- [Summary](#summary)
- [Model catalog](#model-catalog)
- [Hardware probe and tier table](#hardware-probe-and-tier-table)
- [Downloads](#downloads)
- [Sidecar](#sidecar)
- [Status and lifecycle](#status-and-lifecycle)
- [Dev Note](#dev-note)

The service is deliberately off the turn's critical path. Callers use
`ctx.embedder.embedOptional(texts, kind)` and receive `undefined` while the
model is off, warming, downloading, or its circuit is open. `embed` surfaces
the failure to a caller that opted in.

## Model catalog

`SHIPPED_MODELS` carries Granite Embedding 97M Multilingual R2 (x64 AVX2 int8,
x64/arm64 fp32), EmbeddingGemma-300m q4 as the opt-in `quality` tier, and
MiniLM int8 as the reference/test model. Every entry pins the HF revision and
the SHA-256 + byte length of every file; `ModelManifest`, `ArtifactVariant` and
`ModelFile` describe the shape. EmbeddingGemma 2 q4 is not offered by default
because its CPU graph peaks at ~2.59 GB in the T4 bench.

Deployments override entries through `context.embeddings.models` (a partial
entry merges; `null` removes an entry) and change thresholds through
`context.embeddings.tierPolicy`. No model id or limit is hard-coded in the
engine.

## Hardware probe and tier table

`parseCpuinfo`, `parseMeminfo`, `parseDf`, `parseSysctl`, `parseMacHardware` and
`parseWindowsCim` are pure parsers with canned-output tests; `probeHardware`
wires them to the live host. `resolveTier` consumes `hardware` plus a policy
table and returns `off | light | standard | quality` with a human reason.
Install/update record the resolved choice in `install-state.json` under
`contextEmbeddings`; they never download a model.

## Downloads

`downloadModel` writes into
`$DSH_HOME/context/models/embeddings/<id>@<rev>-<quant>/`, resumes a `.part`
file with an HTTP Range request, fsyncs, verifies the pinned SHA-256, and only
then renames atomically. A mirror replaces the base URL but not the hashes.
`gcModels` removes version directories no manifest references.

## Sidecar

`SidecarSupervisor` forks `lib/sidecar.js`, sends one `init` with the model
descriptor, then bounded `embed` batches (≤16). The sidecar tokenizes, runs the
ONNX graph, applies the model's `cls`/`mean` pooling, MRL-truncates,
renormalizes and quantizes to int8 with a fixed `1/127` scale. The supervisor
enforces the request timeout, RSS ceiling, CPU watchdog, idle unload and the
three-crashes-in-ten-minutes → 30-minute circuit. `SidecarStatus` (see
`EmbedderStatus`) is what Context Insights renders.

## Status and lifecycle

`EmbedderStatus` is the lifecycle surface: `off | loading | ready | indexing |
circuit-open`, plus model, tier, reason, RSS, pid, circuit deadline, crash
count and last error. `ctx.embedder` never starts a model for an empty batch.

## Dev Note

The service never blocks a turn: `embedOptional` returns `undefined` while the
model is off, warming, downloading, or the circuit is open, and `embed` is the
opt-in failing path. Model ids, revisions, and tier thresholds are settings with
shipped defaults; do not hard-code a provider or model in the engine.
