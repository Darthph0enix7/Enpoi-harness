# Hotfix: compaction collapse on high-output models

Branch: `enpoi/hotfix-compaction` (release clone `/data/enpoi-merge-20261127/work/release/harness`)
Base: `3ce59bea55` (v0.2.3 public candidate line)
Commits:

- `e1478ae889` `fix(llm-pi-ai): bound a persisted output capability as a request cap`
- `fe0787f362` `fix(compaction): keep pressure sane when the output reservation fills the window`

## Result

The Mac session compacted after every step because the routed request reserved
921,600 of a 1,024,000-token window as output, collapsing the pressure threshold
to 36,864 tokens (3.6%). The reservation originated in the stored model entry:
provider sync had written the discovered output capability into
`models[].maxTokens`, and `llm-pi-ai` promoted that capability to the adapter's
per-request default. The fix bounds the request cap at that seam while keeping the
capability on the model, and makes step pressure bound its own accounting, fail
open, and cool down instead of looping. The live scratch reproduction is 3
compactions before vs 0 after on an identical three-step turn.

## Reproduction evidence (Mac session copy)

Source: `/tmp/opencode/mac-ca5c/s.jsonl` and
`/tmp/opencode/mac-ca5c/profiles/web/cordis.patch.yml`.

- Every `request/header` for the session carries
  `config: { provider: kilo, model: baidu/ernie-5.5-flash-preview:free, chain: free, maxTokens: 921600 }`
  with `adapterDefaults: { maxTokens: true }`.
- The profile stores the model as an explicit entry:
  `contextWindow: 1024000`, `maxTokens: 921600` (ratio 0.900).
- Legacy `resolveCompactSpec` computed
  `min(0.6 * 1_024_000, 1_024_000 - 921_600 - 65_536) = 36_864`.
- Turn 4 wrote six `compaction/start` events; the first ended with
  `summary is not smaller than the shadowed content (1300 estimated framed tokens >= 42)`,
  and two later ones fell back mechanically because the free route returned 429.

## Origin

The path is exactly the adapter-default seam:

1. `profile/web/packages/enpoi-provider-sync` plans records whose `maxTokens` is
   the discovered output capability (`src/index.ts`, the listing/models.dev
   merge) and the Models page persists them (`AddProviderModal.adoptedModel`,
   `ProviderDetailPanel` refresh, `ModelListEditor.adopt`). The Mac profile shows
   the result: 463 stored entries, each with an explicit `maxTokens`.
2. `packages/llm/llm-pi-ai/src/catalog.ts` `resolveRouteModels` treated any
   non-discovered `profile.maxTokens` as an explicit request cap and populated
   `configuredMaxTokens`.
3. `packages/llm/llm-pi-ai/src/adapter.ts` exposed that map as
   `defaultMaxTokens`; `packages/llm/llm/src/index.ts` materialized it when the
   caller omitted `maxTokens`, and `agent-loop` recorded the resolved value with
   `adapterDefaults.maxTokens: true` — the header Adam's session shows.
4. `packages/compaction/compaction-basic/src/index.ts`
   `reservedCompletionTokens()` read that header cap and subtracted it whole.

We deliberately did **not** stop provider sync from persisting `maxTokens`: the
value is the model's real output capability, it sizes the pi-ai model and powers
the model UI, and removing it would silently understate models that are not in
the installed catalog. The correct seam is the request-cap materialization: the
capability stays on `Model.maxTokens`, while `requestCapTokens()` bounds what the
entry may select as a per-request default. The comment on `requestCapTokens`
records this origin so the next reader does not re-merge the two roles.

### Comparison with v0.1.7-enpoi.2.134

`v0.1.7-enpoi.2.134` has the same `configuredMaxTokens` path and the same
`resolveCompactSpec` subtraction. The difference is data, not code: the shipped
1.137 fixture had `kilo-auto/free` at `maxTokens: 32768` and no 90%-output model,
so the threshold stayed sane. The new `baidu/ernie-5.5-flash-preview:free` entry
is what exposed the latent conflation. The fix therefore belongs in `llm-pi-ai`,
not in a version-specific profile workaround.

## Changes

### `e1478ae889` — request-cap bound

- `packages/llm/llm-pi-ai/src/catalog.ts`
  - New `MAX_REQUEST_CAP_WINDOW_RATIO = 0.25`.
  - New `requestCapTokens(capability, contextWindow, routeDefault)` returns
    `min(capability, max(1, min(routeDefault, 0.25 * window)))`.
  - `resolveRouteModels` applies it when populating `configuredMaxTokens`; the
    pi-ai `Model.maxTokens` capability is unchanged.
- `packages/llm/llm-pi-ai/tests/catalog.spec.ts` pins the Mac numbers
  (1,024,000 / 921,600 → request default 128,000, capability still 921,600) and
  keeps a small explicit cap untouched.

### `fe0787f362` — pressure accounting, non-relief, fail-open

- `packages/compaction/compaction-basic/src/config.ts`
  - `MAX_PRESSURE_RESERVE_RATIO = 0.25` and `MIN_THRESHOLD_FLOOR_SHARE = 0.5`.
  - Pressure reserves `min(rawReserve, max(0.25*window, (1-thresholdRatio)*window - headroom))`,
    so the configured ratio still wins when the raw reservation would not leave
    room for it. Retention still prices the raw message budget.
  - A headroom-dominated threshold is raised to its floor (never above the
    available pressure budget).
  - `ResolvedCompactSpec` gains `reservedCompletionTokens`,
    `pressureReserveTokens`, `reservationBounded`, `thresholdClamped` for
    diagnostics.
  - The old `headroom 500/501 exhausts capacity` errors are now bounded instead
    of fatal; the tests pin the new floor behavior.
- `packages/compaction/compaction-basic/src/index.ts`
  - Emits one diagnostic per target when the reservation is bounded or the
    threshold is clamped.
  - Cool-down gate: a non-relieving selection suppresses the paid summary until
    the surface has grown by `max(retainTokens, 5% of window)`. The check runs
    after the free measure/select pass, so a materially different range that can
    relieve clears the gate and is summarized normally; the checkpoint-only and
    unchanged-proof paths keep their existing circuits.
  - `SummaryNotSmallerError` is now an exported, recognized outcome: step
    pressure records the proof, warns once, sets the cool-down, and returns
    instead of surfacing the error.
  - When retries are exhausted and the surface is still above threshold, step
    pressure fails open with one `still above threshold ... deferring until the
    surface grows` notice. A model switch (`requireBelowThreshold`) still throws,
    so `MODEL_SWITCH_COMPACTION_FAILED` semantics are unchanged.
- `packages/compaction/compaction-basic/src/region.ts` exports
  `SummaryNotSmallerError` and `isSummaryNotSmallerError`.
- `packages/client/ui-brand-enpoi/src/client/compaction-policy.ts` mirrors the
  same reservation bound and threshold floor so the Orchestration readout matches
  the backend.
- `packages/compaction/compaction-basic/tests/compaction-basic.spec.ts`:
  - Legacy threshold assertion `36_864` next to the fixed `614_400` result.
  - Engine-level Mac regression: a ~50k-token surface with the exact header is
    left alone.
  - Fail-open and cool-down coverage (one notice, second call returns null).

## Summarizer route on 429

`personas.compaction` in the Mac profile is
`{ provider: kilo, model: baidu/ernie-5.5-flash-preview:free, chain: free }`.
`resolveCompactionSeat` returns the pair plus `chain: free`; `summarize()` puts
`summarizationChain: 'free'` on the config, `summarizerInvocation` preserves it
through its max-token clamps, and `summarizeWithLlm` sends
`chain: 'free'` on the `ctx.llm.stream()` request. The existing group-failover
test (`summariser seat model groups > carries an explicit seat pair as the group
first member and fails over through the group`) exercises exactly this shape
with a `RATE_LIMIT` first link and a second link that answers. The Mac's
mechanical fallback is therefore not a dropped chain: either the free group had
only rate-limited members at that moment, or every member was cooling. No code
change was needed; the chain is honoured.

## Blast radius: models where maxTokens / contextWindow > 0.25

Read-only scans:

- serverlocal live `~/.dsh/profiles/web/cordis.patch.yml`: **1,207 models;
  579 over 0.25; 64 over 0.9; 58 at 1.0.**
  Providers affected: openrouter 226, kilo 226, huggingface 52, opencode 34,
  opencode-go 16, cliproxyapi 15, minimax 8, deepseek 2.
  Worst: `opencode-go/kimi-k3` 1,048,576→1,048,576; `opencode-go/grok-4.7`
  500,000→500,000; `opencode/nemotron-3.5-lightning-free` 262,144→262,144.
- Mac snapshot `/tmp/opencode/mac-ca5c/profiles/web/cordis.patch.yml`:
  **463 models; 226 over 0.25; 22 over 0.9; 20 at 1.0.** All 226 are on `kilo`.
  Worst: `recursive/flint-v1.1` 262,144→262,144;
  `subquadratic/subq-savant-1.4` 4,194,304→4,194,304;
  the incident model `baidu/ernie-5.5-flash-preview:free` 1,024,000→921,600.

The Mac host (`dartphoenix_mac@100.97.227.64`) was unreachable from serverlocal
during this lane (SSH timed out), so the Mac numbers come from the copied
profile snapshot above, not a fresh read.

## Verification

All commands used Node 24 from
`/data/enpoi-merge-20261127/toolchain/node-v24.22.3-linux-x64/bin`.

- `npm run typecheck`: 5/5 gates passed.
- `npm run build:official`: 10/10 gates passed.
- `packages/compaction/compaction-basic` suites: 419 tests, 1 failure
  (`runtime-context-admission.spec.ts > retains required cwd ...`) that also fails
  on the parent commit `3ce59bea55` and on the WIP commit, so it is pre-existing
  and unrelated to this change. All other compaction tests pass, including
  `compaction-loop-repro.spec.ts`.
- `packages/llm/llm`, `llm-pi-ai`, `llm-retry`: 1,444 tests passed.
- `packages/core/agent-loop`: 561 tests passed.
- `packages/client/ui-brand-enpoi/tests/compaction-policy.client.spec.ts` passes.
  The full ui-brand suite has two unrelated pre-existing failures
  (`agent-models.client.spec.tsx` translator picker and
  `permissions-defaults.client.spec.ts` creator seat count); neither file is
  touched by this hotfix.
- Mac-number unit tests:
  - `resolveCompactSpec(policy, 1_024_000, 921_600)` → threshold `614_400`,
    retain `16_384`, `reservationBounded: true`, `thresholdClamped: false`.
  - Catalog: the same entry yields request default `128_000` and model
    capability `921_600`.
  - Engine: a ~50k-token surface with that header returns `null`.

### Live scratch proof

Scratch `DSH_HOME` under `/tmp/opencode`, `dsh --profile web --patch … --no-open
--port 3190`, no service installed, mock Anthropic-Messages provider on 3191
declaring `contextWindow: 1024000` / `maxTokens: 921600`. The provider returns a
tool call plus ~135k chars of text for each of three steps, then a final answer.
Task: ~200k chars (~50k tokens). Session run via `session/create`
(`agentPreset: standard`) + `session/prompt`.

| build | header maxTokens | conversation steps | compaction/start | final surface |
|---|---|---|---|---|
| pre-fix (`3ce59bea55` sources, rebuilt) | 921,600 | 3 | **3** (one per step) | — |
| fixed (`e1478ae889` + `fe0787f362`, rebuilt) | 128,000 | 3 | **0** | 153,968 tokens |

Both runs used the same mock, task, overlay, and preset. The pre-fix build is
the same branch with only the two runtime source trees checked out from
`3ce59bea55`; the fixed build restored this hotfix. The after-run's measured
surface is more than four times the legacy 36,864 threshold, so the zero
compactions are a real relief of the bug, not a smaller session.

Scratch homes, mock, and the 3190/3191 listeners were removed/stopped after the
proof. The existing 3080 live Web service was not touched.

## Residual risks / follow-ups

- A session that persisted an **explicit** `config.maxTokens` (not
  adapter-defaulted) near the window still carries that explicit cap; the
  compaction bound keeps its own accounting sane, but an explicit request over
  the provider's real window can still be rejected by the provider. That is an
  operator choice rather than the discovery-promotion bug.
- The bound applies to every explicit model entry above 25%, including a
  deliberate operator cap of, say, 40%. It lowers the default output request
  (safe) while the capability remains available for sizing/display. If an
  operator needs a larger default, the route-level `defaultMaxTokens` and a
  dedicated per-model policy are the supported overrides.
- `MIN_THRESHOLD_FLOOR_SHARE` turns the old fatal headroom-overspend
  configuration into a working (but cramped) policy. That is intentional, but a
  deployment that relied on the error to catch a misconfiguration now sees a
  warning instead.
- The pre-existing `runtime-context-admission` failure should be triaged
  separately; it looks like a shadow-range expectation drift from the 0.2.3
  merge, not a compaction-pressure regression.
