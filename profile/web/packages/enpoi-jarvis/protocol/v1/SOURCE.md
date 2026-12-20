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

## PROVISIONAL additions (enpoi fork, lane w88, 2026-12-17; doc 107/108)

Pending hub adoption of the proposed schemas written verbatim in
`/home/adam/dsh-migration/108-jarvis-reply-to-107.md`:

- `job-inspect.schema.json` (new) + vectors `job-inspect-45-valid`,
  `job-inspect-46-valid`, `job-inspect-47-invalid`.
- `job-inspection.schema.json` (new) + vectors `job-inspection-48-valid`,
  `job-inspection-49-invalid`.
- `job-question.schema.json` (new, optional; the plugin currently refuses it
  with a rejected ack whose reason starts `job.question is not supported`) +
  vectors `job-question-50-valid`, `job-question-51-invalid`.
- `job-submit.schema.json`: optional `context.serialKey` (same-key jobs run
  one after another) + vector `job-submit-54-valid`.
- `job-activity.schema.json`: kind `steer.received` and optional `requestId`
  + vector `job-activity-52-valid`.
- `status.schema.json`: optional `sessionId` on queued/running rows + vector
  `status-53-valid`.

Requests stay strict (`additionalProperties: false`). Re-vendor from the hub
contract once it publishes these schemas, then remove this section.

## PROVISIONAL additions (enpoi fork, lane w91, 2026-12-18; doc 113)

Pending hub adoption of the proposed schemas written verbatim in
`/home/adam/dsh-migration/113-jarvis-self-admin-reply.md`:

- `job-result.schema.json`: optional `changes[]` (`kind`, `action`, `target`,
  `summary`, `at`) - what Jarvis created/changed/enabled/deleted this job - and
  optional `suggestions[]` (`kind`, `summary`, `evidence`, optional `payload`)
  - proposed learning notes/skills/tools/automations with evidence.
- vectors `job-result-55-valid.json` (both arrays present) and
  `job-result-56-invalid.json` (unknown suggestion kind).

Requests stay strict (`additionalProperties: false`). Re-vendor from the hub
contract once it publishes these fields, then remove this section.

## PROVISIONAL additions (enpoi fork, lane w95, 2026-12-18; doc 113 §3–§6)

Pending hub adoption of the proposed schemas written verbatim in
`/home/adam/dsh-migration/114-harness-reply-to-113.md`:

- `job-result.schema.json`: `usage` gains optional PROVISIONAL bucket/route
  members `input`, `output`, `cacheRead`, `cacheWrite`, `reasoning`,
  `provider`, `model` (emitted only behind `protocolExtensions.resultUsageDetail`);
  optional `trace[]` (`tool`, `context[{kind,value}]`, `outcome
  ok|error`, `durationMs`; max 200; emitted only behind
  `protocolExtensions.resultTrace`); `suggestions[]` gains kind `fact` and
  optional `title`, `body`, `trigger`, `confidence` (kept alongside
  `summary`/`evidence`/`payload`; emitted behind `protocolExtensions.resultLearning`).
- `status.schema.json`: optional `notes` (`available|unavailable|disabled`,
  emitted only behind `protocolExtensions.statusNotes`) and optional
  `mcp.notes` (same value inside the additive `mcp` block; accepted by older
  strict decoders that decode `mcp` as raw JSON).
- vectors `job-result-60..63` are not used; see `job-result-80-valid`,
  `job-result-81-invalid`, `job-result-82-valid`, `job-result-83-invalid`,
  `status-80-valid`, `status-81-invalid`.

Requests stay strict (`additionalProperties: false`). Re-vendor from the hub
contract once it publishes these fields, then remove this section.

## PROVISIONAL additions (enpoi fork, lane w94, 2026-12-18; doc 113 §1–§2)

- NEW `tools.list` / `tool.call` / `tool.result` (doc 113 §2):
  - `tools-list.schema.json` + `tools-list-result.schema.json`
    (vectors `tools-list-57-valid`, `tools-list-58-invalid`,
    `tools-list-result-59-valid`, `tools-list-result-60-invalid`).
  - `tool-call.schema.json` (`jobId`+`fence` in-job OR `automationId`+`runId`
    jobless; `timeoutMs` default 30 s, max 600 s).
    Vectors `tool-call-61-valid` (in-job), `tool-call-62-valid` (jobless),
    `tool-call-63-invalid`, `tool-call-64-invalid`.
  - `tool-result.schema.json` (bounded content, images as references, optional
    `usage`, `duplicate`, `error`). Vectors `tool-result-65-valid`,
    `tool-result-66-invalid` (raw base64 image property rejected).
- NEW local embedding endpoint (doc 113 §1, on the same authenticated port):
  - `embed.schema.json` (POST /v1/embed body) + vectors `embed-67-valid`,
    `embed-68-valid`, `embed-69-invalid`, `embed-70-invalid`.
  - `embed-response.schema.json` + vectors `embed-response-71-valid`,
    `embed-response-72-invalid`.
  - `embed-status.schema.json` (GET /v1/embed/status; also the optional
    `status.embed` extension on `status.schema.json`) + vectors
    `embed-status-73-valid`, `embed-status-74-invalid`, `status-77-valid`.
  - `embed-changed.schema.json` (stream event when the active fingerprint
    changes) + vectors `embed-changed-75-valid`, `embed-changed-76-invalid`.

Requests stay strict (`additionalProperties: false`). Re-vendor from the hub
contract once it publishes these schemas, then remove this section.

## PROVISIONAL additions (enpoi fork, lane w110, 2026-12-19; doc 120)

Pending hub adoption of the fields requested in doc 120:

- `job-submit.schema.json`: `goal.maxLength` raised to 32768 (configurable as
  `limits.goalMaxChars`; the structured refusal body is
  `{code:"invalid_request", field:"goal", reason:"too long", limit}`) and
  optional `context.targets: ["harness"]` (doc 114 §7 prompt rule).
- `job-result.schema.json`: optional `effectUnknownReason` (behind
  `protocolExtensions.resultEffectsDetail`), optional `outcome`/`reason`
  (behind `protocolExtensions.resultOutcome`; `incomplete`/`wall_budget`,
  `provider_unavailable` with the chain/pool failure summary).
- `embed-status.schema.json`: optional `lastCrashReason`, `crashCount`,
  `circuitOpenUntil` (and legacy `circuitUntil`) diagnostics.
- `tools-list-result.schema.json`: every entry carries `readOnly` and, when a
  declaration exists, `readOnlyHint`.

Requests stay strict (`additionalProperties: false`).

## PROVISIONAL additions (enpoi fork, lane w116, 2026-12-20; doc 122/123)

Pending hub adoption of the capability manifest, trace completeness and status
advertisement described in doc 123 §1/§3/§5:

- NEW `capabilities.get` (`{type, requestId, depth? 1..5}`; default depth 1)
  and `capabilities.result` (`{type, requestId, depth, capabilities}`), where
  `capabilities` is the revisioned effective manifest (groups, MCP, skills,
  persistent/session tools with readOnly, permissions, host, model route/group,
  protocol switches). Vectors `capabilities-get-99-valid`,
  `capabilities-get-100-invalid`, `capabilities-result-101-valid`,
  `capabilities-result-102-invalid`. The request is read-only and never cached.
- `job-result.schema.json`: optional `traceCompleteness`
  (`totalSeen/dropped/pending/returned/complete/coverage`; emitted only behind
  `protocolExtensions.resultTraceCompleteness`) and optional
  `trace[].context[].source` provenance label. Vectors `job-result-97-valid`,
  `job-result-98-invalid`.
- `status.schema.json`: optional `capabilities` (depth 1 manifest), `limits`
  (`{goalMaxChars, unit:"characters"}`) and flat `protocolExtensions` switch
  map, all emitted only behind `protocolExtensions.statusCapabilities`; vectors
  `status-95-valid`, `status-96-invalid`. The worker-facing `jarvis_capabilities`
  tool exposes the same manifest with `depth` (1 summary <= ~800 tokens,
  2..5 details) and passes `tests/tool-output-schema.ts`.

Requests stay strict (`additionalProperties: false`). New status/result fields
remain default-off until the hub decoder accepts them; `capabilities.get` is a
new request the hub may call on demand.

## PROVISIONAL additions (enpoi fork, lane w120; W117 leftovers, 2026-12-20)

Additive optional fields requested by W117's leftovers:

- `job-submit.schema.json` `context`: optional `urls[]` (http/https, max 32),
  `paths[]` (max 64), `project`, `automation`, `workspace` (strings) and the
  explicit `routeFallback: boolean` authorization flag. All are validated,
  stored on the job, forwarded into the job brief and read by the known-context
  preflight (`job-goal`/`job-context` provenance). Only `routeFallback: true`
  (or a policy `allow`) lets a refused hub-requested route fall back to the
  configured/default route. Vectors `job-submit-103-valid`,
  `job-submit-104-invalid`.
- `job-result.schema.json`: `outcome` may be `refused` with `reason:
  "route_unavailable"` when a hub-requested route was refused before any
  prompt/model request (behind `protocolExtensions.resultOutcome`).
- `job-result.schema.json`: `suggestions[].context[]` (bounded `{kind, value,
  source?}`) mirrors the compatibility copy in `payload.observedContext`; it is
  emitted only behind the new `protocolExtensions.resultSuggestionContext`
  switch. Vectors `job-result-105-valid`, `job-result-106-invalid`.

`notes.tlds` (shipped default common + reserved TLD list) backs the domain
scanner's known-TLD check so dotted file names (`foo.txt`, `package.json`) are
never reported as domains.

Requests stay strict (`additionalProperties: false`). Re-vendor from the hub
contract once it publishes these fields, then remove this section.
