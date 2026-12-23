---
description: "The provider-neutral model-call service for users and maintainers streaming requests, registering provider adapters, or resolving model metadata."
kind: "package-reference"
---

# @deepseek-ai/dsh-llm

English | [中文](README.zh.md)

## Summary

Use `@deepseek-ai/dsh-llm` to stream model calls through configured provider adapters, discover models, and resolve model capabilities and call defaults. Callers must keep all model-visible input reconstructable from the session log. Loop-built requests arrive deep-frozen, so extensions and adapters cannot rewrite them. Each stream is one provider attempt: provider-specific translation stays with its adapter, while the optional `@deepseek-ai/dsh-llm-retry` package re-runs failed requests. Streams always end with a terminal result, so callers can handle success, failure, and cancellation consistently.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Further Exploration](#further-exploration)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="use-this-package"></a>
## Use this package

`listModels` describes models offered by catalog-driven interfaces. Core resolution and streaming can still accept unlisted ids. The GUI requires catalog membership for selection and submission; adapters intended for GUI use must implement `listModels` and advertise their available models. The base implementation returns an empty list and therefore offers no GUI models. An entry's optional `badge` holds selector text (one literal, or translations keyed by lowercase language id that include `en`) and a `neutral`, `info`, `success`, or `warning` tone; `resolveModelInfo` omits it, and no model request carries it. Providers publish `llm/models-updated(provider)` when their advertised catalog changes; clients reload the complete catalog, including omitted badges.

Any composition that calls a model provider — an agent loop, a session-title generator, a compaction summarizer — streams its requests through this service. Mount it together with at least one provider adapter; the service itself has no configuration and no provider wire code.

Import message, tool-call, provider-request, attempt, and reasoning-effort identifier types from `@deepseek-ai/dsh-llm/types` or the package root using `import type`. Brand strings with `brandString<IdentifierType>(value)` from `@deepseek-ai/dsh-brand`; branding preserves the string without validation.

### When to choose it

Choose this package whenever a plugin or composition needs to call a model: it is the only supported path into provider adapters, and it keeps one vocabulary across the loop, the session log, and every consumer. Do not reach for it when you need provider-specific wire behavior (that belongs in an adapter such as `dsh-llm-deepseek` or `dsh-llm-pi-ai`) or retry execution (that belongs in `dsh-llm-retry`).

### Minimal composition

Mount the service and at least one adapter, then select the provider by name in every request. The DeepSeek route below also requires [`dsh-deepseek-auth`](../../account/deepseek-auth/README.md), which releases its API key:

```yaml
- name: '@deepseek-ai/dsh-llm'
- name: '@deepseek-ai/dsh-deepseek-auth'
- name: '@deepseek-ai/dsh-llm-deepseek-api-key'
  config:
    apiKeyEnv: DEEPSEEK_API_KEY
```

A stream returns token-level chunks and always ends with one terminal `finish` chunk. `BlockAssembler` turns the chunks into content blocks and messages; `AssistantStreamAccumulator` preserves their exact timestamps and token boundaries in a compact representation that the loop embeds in one durable attempt settlement:

```text
for await (const chunk of ctx.llm.stream({
  provider: 'deepseek-official',
  model: 'deepseek-v4-flash',
  messages: [{ role: 'user', content: [{ type: 'text', text: 'Hello' }] }],
})) {
  // chunks: block-start, text-delta, ..., usage, finish
}
```

After a successful mount, `ctx.llm.listProviders()` reports the registered routes in registration order.

Auxiliary request producers declare their `purpose` in `LlmRequestPurposeMap` through module augmentation of `@deepseek-ai/dsh-llm/types`; each key maps to `true`. `GenerateOptions.purpose` accepts the declared keys, while ordinary conversation requests omit it. Import the producer package or its public types before constructing that auxiliary request. Adapters carry the purpose as model-hidden transport metadata and handle unfamiliar purposes without rejecting the request.

`GenerateOptions.messages` accepts durable `Message` values and request-only `RequestUserInput` values. Request-only inputs carry user-role content with no `id` or `source`; Session writes and Agent delivery still require durable messages. Callers keep auxiliary inputs unchanged until the stream settles. A caller that records its exact request, such as session-title generation, must use durable messages.

`prepareCall(config, signal, configure?)` accepts concrete `LlmCallConfig` values. The optional synchronous, pure `ConfigureCall` function receives detached, deeply frozen `LlmCallControls` and model metadata from the captured adapter generation. Callers can compose ordinary functions to choose concrete controls; later writes replace earlier ones. Preparation retains the captured route, applies defaults to omitted controls, validates the result, and returns a frozen configuration for recording and dispatch. Callback failures or cancellation reject before dispatch. Preparation requires a registered adapter.

Configuration functions select controls before adapter defaults are materialized. For example, combine least-effort selection with an explicit output cap, then pass `configure(maxTokens)` as the third argument:

```ts
import type { ConfigureCall } from '@deepseek-ai/dsh-llm'

const leastReasoning: ConfigureCall = (controls, model) => {
  const first = model.reasoning?.efforts[0]
  return first === undefined ? controls : { ...controls, reasoningEffort: first.id }
}

const outputLimit = (maxTokens: number): ConfigureCall =>
  controls => ({ ...controls, maxTokens })

const configure = (maxTokens: number): ConfigureCall =>
  (controls, model) => outputLimit(maxTokens)(leastReasoning(controls, model), model)
```

### What you can do

- **Extract content text** — `extractTextContent(content, options?)` from `@deepseek-ai/dsh-llm/message` joins only `text` blocks in order, preserving whitespace and empty text blocks while omitting all other block types without placeholders. The optional `options.separator` defaults to `''`. `options.trim` instead trims each text block and omits blocks left empty, so they add no separator. It accepts read-only content and returns `''` when no text blocks exist.
- **Stream one model call** — `ctx.llm.stream(options)` yields raw chunks (token-level deltas) for any registered provider and model; consumers assemble them with `BlockAssembler`.
- **Register provider adapters** — an adapter owns one or more provider routes, and its registration captures that route's immutable retry policy; registering the same route twice fails with `DUPLICATE_ADAPTER`.
- **Resolve provider retry policy** — `resolveRetryPolicy()` validates and freezes a route's normal or always configuration, defaults normal mode to five retries, and defaults the guard to 600,000 ms of attempts and waits plus 300,000 ms of failed no-work elapsed; `POLICY_REFUSAL` and `MODEL_CHAIN_EXHAUSTED` are terminal in both modes, and normal-mode configuration rejects either as retryable.
- **Expose and activate providers through configuration** — adapters declare configurable-provider routes plus a settings namespace, so configuration surfaces can activate dormant providers and edit connection facts without a restart. `LlmConfigurableProvider.error` reports a configuration diagnostic for repair; unaffected models can remain serviceable.
- **Discover and resolve models** — List the models an adapter advertises, interrogate an endpoint for the models it serves (candidates carry only what the listing stated: capacities, a separate input-only cap, input modalities, tool and reasoning claims, and the advertised effort ladder; absence means undisclosed, and each row names whether the endpoint or the installed catalog answered), and resolve one exact model's combined context window with its provenance, a separate input-only cap, output capability and request default, reasoning efforts, advertised and effective input modalities, and system prompt update mode: `LlmResolvedModelInfo.systemPromptUpdate` is `'in-history'` when the model reads the latest `system` message at any position as the effective system prompt and absent when only a leading system message is read; `normalizeModelInfo` rejects any other value with `INVALID_MODEL_INFO`.
- **Register provider adapters** — an adapter owns one or more provider routes, and its registration captures that route's retry policy; registering the same route twice fails with `DUPLICATE_ADAPTER`.
- **Expose and activate providers through configuration** — adapters declare configurable-provider routes plus a settings namespace, so configuration surfaces can activate dormant providers and edit connection facts without a restart. `LlmConfigurableProvider.error` reports a configuration diagnostic for repair; unaffected models can remain serviceable. An entry can also carry `defaultBaseURL`, the endpoint the adapter uses when the profile sets none, and `nativeAuth`, the environment variables and OAuth sign-in that the adapter's authentication reads when the profile names no credential reference; `baseURLEnv` lists environment variables used to configure the endpoint. Configuration UIs read these fields from the directory without calling the adapter.
- **Discover and resolve models** — List the models an adapter advertises, interrogate an endpoint for the models it serves (candidates carry optional `inputModalities`; absence means unknown), and resolve one exact model's context window, output default, reasoning efforts, input modalities, and system prompt update mode: `LlmResolvedModelInfo.systemPromptUpdate` is `'in-history'` when the model reads the latest `system` message at any position as the effective system prompt and absent when only a leading system message is read; `normalizeModelInfo` rejects any other value with `INVALID_MODEL_INFO`.
- **Validate call config** — an explicit or configured reasoning effort is checked against the exact model before any provider I/O, and an adapter-configured output cap is materialized when the request omits one. For a model-group request the effort rule is per member and per attempt: the operator's chosen effort when that member offers it, otherwise the link's own effort when offered, otherwise the member's default; an unsupported effort never fails a group request, while a concrete single model without a group keeps the clear error.
- **Read an embedded Assistant stream without expanding it** — `assistantStreamFirstTokenTime` (first token), `assistantStreamHasVisibleContent` (any visible content), and `assistantStreamHasVisibleText` (any visible text) answer their questions from the compact records with early exit; `lastAssistantStreamChunk` scans backward to the last raw chunk of one type, `assistantStreamChunks` and `joinAssistantStreamText` scan the whole stream, and `assembleAssistantStream` feeds a `BlockAssembler` one joined delta per run with the same blocks, usage, and replay state as the per-member expansion. `runFirstTokenTime` and `runFirstVisibleTime` do the early-exit scan for one packed run, and `isTokenDelta`, `isVisibleChunk`, and `chunkHasVisibleText` define the token and visibility rules for a single chunk. `expandAssistantStream` remains the validating path for records read at a durable boundary; it is not memoized, because a retained expansion costs roughly ten times the compact stream for as long as the event lives.

### Wire diagnostics

This fork writes diagnostics beside the harness home; they are never model input and never change a request. By default `wire-last.json` holds the most recent main (non-auxiliary) request and `wire-sessions/<sessionId>.json` holds each Session's most recent main request; both are bounded, atomically replaced summary-or-bodies files. The root is `$DSH_HOME/logs`, or `~/.dsh/logs` when `DSH_HOME` is unset. `DSH_WIRE_LOG` keeps its path behavior: that exact file receives the last request, and its directory owns the Session store.

Per-call historical archiving is OFF by default, and `DSH_WIRE_LOG` does not enable it. `DSH_WIRE_HISTORY=1` (or `true`) opts in; every captured call, auxiliary included, then writes `wire-<timestamp>-<pid>-<uuid>.json`. Retention is applied on each opted-in capture, not by a timer, so an idle directory never prunes. Limits are `DSH_WIRE_HISTORY_MAX_FILES` (default 100), `DSH_WIRE_HISTORY_MAX_BYTES` (64 MiB total, exact UTF-8 bytes including JSON wrappers), and `DSH_WIRE_HISTORY_MAX_AGE_MS` (86,400,000). A single capture larger than the total budget is rejected instead of evicting the archive, and expired files wait for the next capture. Cleanup deletes only owned regular files whose names match the current or retired `wire-<digits>.json` forms; unrelated JSON, the Session store, and symlinks are left alone.

`wire-last.json` is capped by `DSH_WIRE_LAST_MAX_BYTES` (default 16 MiB); an oversized request stores only its identity and `summary` with `truncated: true` (visible through `ds wire --json`), and if even that summary exceeds the cap the write is skipped and the previous file stays in place. The Session inspector is capped by `DSH_WIRE_SESSION_MAX_BYTES` (default 16 MiB, summary only over the cap) and keeps `DSH_WIRE_SESSION_RETAIN` files (default 100). The Session summary must fit the same cap; when it cannot, that write is skipped and the prior Session capture remains with its older `capturedAt` — a stale snapshot, never relabelled as the current request. The reader rejects a symlink or a file above the configured cap instead of reading it unbounded.

Writes are fire-and-forget and serialized per process. Every destination and cap setting is read once when a dispatch is accepted; queued writes use that snapshot. The last-request and Session views coalesce to the newest request, so a chain's answered link replaces an earlier failed link; historical writes keep dispatch order, but a bounded backlog drops further captures with one stderr warning instead of retaining every request. Pending request contexts are bounded by item count (16 historical, 16 Sessions, one last request), not by a byte budget, so RAM use scales with request size within those small caps. Concurrent processes share the directory without a lock: each settled historical capture reserves the just-written file before pruning older files, so count, total bytes, and age hold after that write, but processes can transiently exceed a cap between writes and a crash or filesystem failure can leave extra files until the next successful opted-in capture. No instantaneous cross-process bound is claimed. New directories are mode 0700 and new files 0600 on POSIX; Windows ignores those modes and uses inherited ACLs. An invalid value writes one stderr warning and keeps the finite default, and an invalid `DSH_WIRE_HISTORY` value keeps history off.

### Failures and recovery

Every stream ends in exactly one terminal `finish` chunk: `{ kind: 'error', failure }` on failure, `{ kind: 'aborted', failure }` on cancellation. Failures carry stable codes such as `NO_ADAPTER`, `MISSING_CREDENTIAL`, `AUTH`, `RATE_LIMIT`, and `CONTEXT_WINDOW_EXCEEDED`; consumers route on the code, never on message text. `QUOTA` is provider-neutral exhaustion, while `ACCOUNT_QUOTA` is reserved for a first-party account balance that the current product can replenish. Every failure also names the `provider` and `model` route it ran on, so a caller can attribute and act on it without re-deriving the route. A request naming an unregistered provider fails with `NO_ADAPTER`, and a malformed credential fails with `INVALID_CREDENTIAL` instead of surfacing as an opaque fetch error. This service never re-runs a request: retrying is the job of `dsh-llm-retry` at the agent's failed-step extension point.

Two codes terminate before any recovery. `POLICY_REFUSAL` describes a request the provider refused under its content, safety, or usage policy, and `MODEL_CHAIN_EXHAUSTED` reports a chain that already tried every eligible link; retry policy treats both as terminal in every mode, and normal-mode configuration rejects either as retryable because reissuing cannot produce a different outcome.

A model-group request may try its links in order. The first semantic non-usage chunk — text, reasoning, a block start, or a structural tool-call identity — commits the link: it streams immediately and ends internal failover, because reissuing after live output would duplicate a generation or merge two models' blocks. Only a link that produced no semantic chunk may escalate. A usage chunk is held until the chain's single terminal `finish`, so one cumulative report covers every attempted link; an optional counter survives only when every contributing link reported it, because an aggregate cannot recover a missing component and per-route costs remain the provider bill's fact. Link progress — a semantic chunk or an adapter-reported raw activity pulse, such as response-body keepalives or empty provider updates — restarts the link's silence budget; only commit stops it.

An attempt that fails before commit and is left behind appends one durable `llm/attempt-failed` record through `appendAttemptFailedRecord()`, naming the failed attempt and the attempt it makes way for; an adapter that retries across its own credentials appends the same record. The record carries the envelope's `ignorable` marker, so a reader that does not know the type skips it.
Every stream ends in exactly one terminal `finish` chunk: `{ kind: 'error', failure }` on failure, `{ kind: 'aborted', failure }` on cancellation. Failures carry stable codes such as `NO_ADAPTER`, `MISSING_CREDENTIAL`, `AUTH`, `RATE_LIMIT`, and `CONTEXT_WINDOW_EXCEEDED`; consumers route on the code, never on message text. `LLM_FAILURE_CODES` defines every code the built-in providers and this runtime raise; `new LlmError` accepts only those codes or `HTTP_<status>`, and `LlmError.fromFailure` re-raises an observed failure whose code another provider chose. Codes marked `retryChoice` are the choices a provider `retryPolicy.retryableCodes` schema publishes to settings forms; being a choice does not add a code to the default retried set. `QUOTA` is provider-neutral exhaustion, while `ACCOUNT_QUOTA` is reserved for a first-party account balance that the current product can replenish. A request naming an unregistered provider fails with `NO_ADAPTER`, and a malformed credential fails with `INVALID_CREDENTIAL` instead of surfacing as an opaque fetch error. This service never re-runs a request: retrying is the job of `dsh-llm-retry` at the agent's failed-step extension point.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

This section explains the design behind the service; the observable behavior is fully covered in [Use this package](#use-this-package).

### Design philosophy

The service is built on one separation: **the logical contract is provider-neutral, adapters own the wire.** It defines the canonical message, content-block, and stream-chunk vocabulary once, and every provider adapter translates only its own wire format into that vocabulary. The registry is the topology owner — adapter routes, configurable-provider entries, and discovery offers all register here and are disposed with their fiber — while an agent-loop request stays a pure function of the session log: loop-built requests arrive deep-frozen, so listeners and adapters read them and never rewrite them.

### Source map

| File | Role |
|---|---|
| [`src/index.ts`](src/index.ts) | The `LlmRuntime` service: adapter registry, configurable-provider directory, model discovery, call preparation, and the streaming boundary |
| [`src/types.ts`](src/types.ts) | The `StreamChunk` protocol, content-block map, finish reasons, and shared vocabulary |
| [`src/message.ts`](src/message.ts) | Content text extraction and immutable message constructors shared by delivery, history, and requests |
| [`src/assembler.ts`](src/assembler.ts) | `BlockAssembler`: incremental chunk-to-block assembly |
| [`src/assistant-stream.ts`](src/assistant-stream.ts) | Compact timed Assistant stream accumulation, strict validation, exact expansion, and record-level readers |
| [`src/call-config.ts`](src/call-config.ts) | Call-config validation, adapter-default materialization, and request freezing |
| [`src/retry-policy.ts`](src/retry-policy.ts) | Provider-owned retry policy resolution (normal and always modes) |
| [`src/attempt-activity.ts`](src/attempt-activity.ts) | Process-local attempt-activity notifications keyed by the attempt's `AbortSignal`; a pulse never becomes a chunk, session event, request field, or cache byte |
| [`src/route-health.ts`](src/route-health.ts) | In-memory per-route cooldown ledger used to reorder model-group attempts |
| [`src/error.ts`](src/error.ts) | `HarnessError`/`LlmError` taxonomy and provider-neutral failure codes |
| [`src/content.ts`](src/content.ts) | File and image handle text and request-history projections |
| [`src/adapter-failure.ts`](src/adapter-failure.ts) | Failure normalization into terminal finish chunks |

### Main flow

A request is validated against its exact model's capability — context window, output default, reasoning efforts, input modalities, and `systemPromptUpdate` mode — and any adapter-configured defaults are materialized. The runtime preserves freezing for already-frozen input; hand-built callers own input immutability. `prepareCall()` binds those facts, detached context, and retry policy to the exact adapter generation that performs terminal dispatch, so HMR or dynamic settings cannot combine one generation's image capability with another generation's endpoint. An image-capable adapter projects durable references into route-specific request versions; `resolveImageAttachmentAccess()` separately maps an attachment provider's optional host object into the current tool execution world without changing the request image or its `variantId`. A text-only route receives deterministic per-image placeholders, including tool-role result images, without rewriting append-only session history. Durable `FileBlock` references never reach any adapter: request assembly replaces each one, including tool-role result occurrences, with deterministic handle text naming the file and its saved read-only path, resolved through the mounted attachment and filesystem providers. `ctx.llm.fileRequestText(ref)` exposes that exact synchronous projection to request measurement. An image occurrence derived with `offloaded: true` reaches every route as placeholder text through `projectOffloadedImages()`. An image-capable route whose retained occurrences exceed its `LlmImageRequestBudget` at their exact bytes fails with `IMAGE_OFFLOAD_REQUIRED` naming the additional oldest occurrences (`requiredImageOffload()`), never with an unlogged projection; `dsh-compaction-image-offload` logs the selected occurrences in one `image/offload` event and retries. Adapters that charge visual tokens declare per-route `imageRequestPricing`, which `ctx.llm.imageRequestPricing(provider, model)` resolves synchronously for the token meter. Dispatch goes through the `llm/stream` waterfall, then chunks return as token-level deltas and every adapter outcome reaches the consumer as one terminal `finish` chunk. `imageRequestTarget(provider, model, image)` exposes maximum dimensions and byte budgets; screenshot consumers use the actual dimensions returned by `readImageRequest` after byte-limit resizing.

File detection reads current content, including tool-role result content, on every request without caching message identities or freeze state. The [archived file-scan decision](../../../.agents/notes/archived/simplification/2026-09-07-file-content-scan.md) records the measured traversal cost.

`uniqueRequestImageRefs()` from `@deepseek-ai/dsh-llm/message` returns one reference per retained attachment. Each adapter supplies its model's dimensions and byte limits to `AttachmentStore.readImageRequest()`. Once the wire representation is selected, `requestImageBudgetFailure()` counts the actual encoded size of every retained occurrence, including repeats.

### Invariants

- **Model-visible ⟺ logged** — callers must keep every provider request's model-visible input reconstructable from the session log; loop-built requests arrive deep-frozen and cannot be rewritten.
- **Replay state travels only within one adapter** — assistant replay state rides along only when the same adapter instance owns the historical and target routes; otherwise it is dropped before dispatch.
- **Prepared calls are one-shot** — a prepared call can be dispatched exactly once, and its call-config fields must match the prepared config.
- **Image projection follows the captured route** — durable `ImageBlock` references become route-specific request versions only for image-capable models; text-only models receive stable placeholders.
- **File projection follows the captured route** — a `FileBlock` becomes a native part only for a user occurrence the exact route's explicit `nativeFileInputs` descriptor admits; every other occurrence receives one deterministic handle line, so no file is silently dropped.
- **Protocol ordering** — `usage` precedes `finish`, tool arguments stay raw JSON strings, and nothing follows the terminal `finish`; a model chain reports one cumulative `usage` immediately before its single terminal `finish`.
- **Attempt activity is process-local** — a raw provider pulse only restarts a live silence clock; it is never persisted, serialized, sent on the wire, or added to a request or cache.
- **Registry mutations are atomic** — route and directory registration validates the whole candidate set before anything moves, so a refused change leaves the previous state serving.

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

Read these pages when the package-level contract is not enough. They move from the shared types to the concrete adapters, the retry executor, and the measurement service.

- [LLM streaming subsystem](../../../docs/subsystems/llm-streaming.md) — the message and block types, compact Assistant stream records, the `StreamChunk` protocol, and the adapter contract.
- [llm-deepseek adapter](../llm-deepseek/README.md) — the direct DeepSeek Messages implementation.
- [llm-pi-ai adapter](../llm-pi-ai/README.md) — the pi-ai-backed multi-provider implementation.
- [llm-retry](../llm-retry/README.md) — the retry executor that re-runs failed model requests.
- [Token meter](../token-meter/README.md) — replay-aware request and context pressure measurement.
- [Twin LLM adapters](../../../.agents/notes/implemented/architecture/2026-06-13-twin-llm-adapters.md) — why the DeepSeek route ships two structurally different adapters.
- [Terminal LLM stream failures](../../../.agents/notes/implemented/architecture/2026-07-29-terminal-llm-stream-failures.md) — the service boundary between model-request outcomes and plugin failures.

-----

<a id="model-experience"></a>
## Model Experience

None, as the LLM service adds no content; adapters choose when to add the shared image descriptors and per-image placeholders exported by this package. A route that declares native file inputs sends admitted user attachments as provider-native parts instead of handle text, and the descriptor — never the content — is what makes that difference.

#### KV Cache effect

Reasoning-effort materialization preserves the assembled request prefix. Image identity and request-preview text are deterministic, while an optional execution-world path is resolved for each request; a changed path or an offload decision can prevent reuse from that image.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>


These limits define where this service stops and other packages or future work begin. They are current package constraints, not a task backlog.

- **No retry execution, caching, or rate limiting ships in this service** — provider registration stores the retry policy, but a stream remains a single provider attempt; `@deepseek-ai/dsh-llm-retry` executes the policy at durable agent-step boundaries.
- **The retry quota guard bounds failures only** — its elapsed and no-work limits are checked before a failure-triggered reissue, so a healthy long generation is never cut by them.
- **Chain failover ends at the first semantic chunk** — the first semantic non-usage chunk, including reasoning, a block start, or a tool-call identity, streams live and commits the link; a committed generation runs to its end even when it later ends empty or cut, and every attempted link reports into one cumulative usage aggregate whose optional counters survive only when every link that reported usage supplied them.
- **Only `attributionHeaders()` carries the `DSH_USER_AGENT_SUFFIX` token** — DeepSeek web search and web API plugins send their own fixed `User-Agent`, so the profile suffix does not reach those requests.
- **`GenerateOptions` sampling is `temperature`/`maxTokens`/`stop` only** — no `tool_choice`, `top_p`, or penalty fields; the vocabulary grows when a producer lands ([dropped inert knobs](../../../.agents/notes/archived/simplification/2026-07-04-drop-inert-request-knobs.md)).
- **Variants normally require a producer** — `prefill`, per-tool `strict`, block `cache` hints, and the `agent` message-source variant have no producer ([Agent Note](../../../.agents/notes/archived/simplification/2026-07-04-prune-producerless-vocabulary-variants.md)).
- **`BlockAssembler` handles core block kinds only** — a plugin-added block type whose stream is never closed by `block-end` makes `blocks()` throw.
- **`GenerateOptions.sessionId` is a locally-declared brand** — importing dsh-session's `SessionId` would create a dependency cycle.
- **Prompt budgets use declared capacity only** — the model-group prefilter and `@deepseek-ai/dsh-compaction` both bind on `min(contextWindow, maxInputTokens)` when an adapter declares those values; a `default`-source window or input cap is an execution fallback and never filters a chain link or lowers a compaction threshold.
- **Native file media is opt-in and adapter-owned** — request assembly preserves a user file only when the exact route declares a `nativeFileInputs` descriptor whose MIME map covers the filename suffix; every shipped route and discovered model defaults to handle text. The descriptor is policy-only in `request/context` and carries no bytes, filenames, sentinels, or attachment ids.
- **`openai-responses` native media is refused** — no encoder/transport pairing exists for Responses part semantics, so validation rejects it before any file is read.
- **A native-file token reserve is a meter estimate** — the descriptor's `tokenReserve` prices compaction pressure synchronously before the adapter reads bytes; it is not provider billing, and the adapter's byte, magic, sentinel, and payload checks happen during dispatch.
- **Tool updates require session history** — `GenerateOptions.tools` contains active definitions. `toolHistory` supplies the initial declarations and historically resolved additions from `Session.toolHistory()`. At adapter dispatch, `projectToolUpdates` constructs deferred declarations and retains removed definitions for `in-history`; `addition-only` omits removed definitions and removal messages. Unsupported routes receive active tools without developer messages or `deferLoading`. A route whose model declares `tools: false` receives no schemas and no `toolHistory`; prior assistant `tool-call` blocks and tool-role results are projected as ordered text messages so the provider never sees an undeclared tool grammar. Missing history or a request prefix omitting recorded updates falls back to current declarations without developer messages. Explicitly deferred baseline tools remain deferred until their first retained addition block; declaring a deferred tool does not activate it.
- **Tool updates require session history** — `GenerateOptions.tools` contains active definitions. `toolHistory` supplies the initial declarations and historically resolved additions from `Session.toolHistory()`. At adapter dispatch, `projectToolUpdates` constructs deferred declarations and retains removed definitions for `in-history`; `addition-only` omits removed definitions and removal messages. Removing any tool or adding tools to an empty set on an addition-only route rebuilds the baseline from the declarations available after that update. Deferred declarations count as existing tools. Superseded tool blocks are omitted while unrelated content survives; subsequent additions remain deferred. Unsupported routes receive active tools without developer messages or `deferLoading`. Missing history or a request prefix omitting recorded updates falls back to current declarations without developer messages. Explicitly deferred tools become immediate during a rebuild only if an addition has already activated them; unactivated declarations remain deferred.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

This Dev Note is non-authoritative working context: open questions and undecided directions. Shipped behavior and accepted rationale live in the sections above, the package code, and the linked Agent Notes.

#### Open items

- `GenerateOptions.sessionId` is a locally-declared brand because importing dsh-session's `SessionId` would create a dependency cycle; a future ids-owning package could dissolve the workaround.
- Reasoning-effort identifiers are adapter-owned opaque strings resolved only against each adapter's advertised set; a shared cross-adapter effort vocabulary is not decided.
- The `llm/adapters-updated` event is payload-free by design; consumers re-read the registries instead of receiving the new topology in the event.

</details>
