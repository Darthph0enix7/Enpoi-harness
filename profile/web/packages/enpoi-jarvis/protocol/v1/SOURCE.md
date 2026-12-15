# Vendored contract source

This directory is a verbatim copy of the hub's canonical Jarvis worker
protocol v1:

- Repository: `~/Jarvis_V2`
- Path: `contracts/jarvis-worker-protocol/v1`
- Hub commit: `5d5c497` (new `tools-refresh.schema.json`, vectors
  `tools-refresh-43-valid.json` / `tools-refresh-44-invalid.json`, updated
  `README.md`); earlier baseline was hub commit `3d7c2aa` ("Let the worker
  plugin call hub tools for its live jobs and bridge the plugin's protocol
  version field") plus the uncommitted acceptance-lane README clarification
  of 2026-12-14 (optional `seq`, `ask.closed` outcome vocabulary)

It replaces the plugin-local protocol/v1 that shared the same version number
but was incompatible. Do not edit these files here; change them in the hub
contract and re-vendor.
