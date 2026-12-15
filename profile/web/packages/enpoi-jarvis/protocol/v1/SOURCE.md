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

## Local additive extension (enpoi fork, 2026-12-15)

`status.schema.json` carries one optional, additive member the hub contract did
not yet name: `mcp` (`servers[]` with live mount state/tool count, `sessions[]`
with the visible `mcp__*` tools). It was added in lane w77 after harness 2.47
acceptance (doc 104 H3): the hub's Go decoder now accepts and ignores `mcp`,
and this schema documents the extension so strict consumers validate it
deliberately instead of failing on it. Requests stay strict
(`additionalProperties: false`) — only status admits the documented extension.
