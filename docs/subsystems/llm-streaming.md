# LLM Streaming

English | [中文](llm-streaming.zh.md)

The conversation and streaming types from [`packages/llm`](../../packages/llm/README.md): durable `Message` values, request-only user inputs, shared `ContentBlock` variants, the fully assembled model request, the raw `StreamChunk` protocol, the adapter contract every adapter must implement, and the shared assembler. The [core packages](core.md) hold and log these values on every turn; this page declares them.

Source: [`packages/llm/llm/src/types.ts`](../../packages/llm/llm/src/types.ts)

<a id="content-blocks-and-messages"></a>

## Content blocks and messages

A conversation is `Message`s; a message is an array of typed **content blocks**. The block union derives from `ContentBlockMap`.

Source: [`packages/llm/llm/src/types.ts`](../../packages/llm/llm/src/types.ts)

```ts type-equiv
/**
 * Merge-extensible content blocks keyed by `type`. New core blocks must land
 * with adapter, UI, and compaction support. Tool-change blocks belong to
 * developer messages; `projectToolUpdates` selects what each route receives.
 */
interface ContentBlockMap {
  'text': TextBlock
  'reasoning': ReasoningBlock
  'image': ImageBlock
  'file': FileBlock
  'tool-call': ToolCallBlock
  'tool-addition': ToolAdditionBlock
  'tool-removal': ToolRemovalBlock
}
```

The block interfaces (full fields in source): `TextBlock` (`text`), `ReasoningBlock` (thinking, distinct from visible text), `ImageBlock` (a durable [image attachment](attachment.md)), `FileBlock` (a durable verbatim [file attachment](attachment.md) that request assembly projects to handle text unless the exact route declares a native-file descriptor admitting its suffix), and `ToolCallBlock` (`id: ToolCallId`, `name`, raw-JSON `arguments`). Tool results are first-class `ToolResultMessage` values with `toolCallId`, result `content`, and optional `isError`; they are not content blocks. `ContentBlock = ContentBlockMap[ContentBlockType]`. A new modality belongs in the merge-extensible map only when its adapter, UI, compaction, and durable replay paths honor it. Developer tool-change blocks are projected according to the resolved route capability.

Image access belongs to request serialization rather than the durable attachment or deterministic request-image version. `resolveImageAttachmentAccess()` combines the attachment provider's optional host object path with a mapping supplied by the consumer for the current tool execution filesystem. The result is available only for that request and does not participate in `variantId`.

Source: [`packages/llm/llm/src/content.ts`](../../packages/llm/llm/src/content.ts)

```ts type-equiv
/** Execution-world path that model tools can use to read one normalized attachment. */
interface ImageAttachmentAccess {
  /** Absolute path to immutable normalized bytes; callers must treat it as read-only. */
  readonlyPath: string
}
```

Source: [`packages/llm/llm/src/message.ts`](../../packages/llm/llm/src/message.ts)

A `Message` is one identified, immutable role/source/content value. Model-produced assistant messages name the provider and model that produced them and carry optional adapter-private replay data in their source:

```ts type-equiv
/** Provider/model identity and adapter-private replay data for an assistant message. */
interface AssistantProviderMetadata {
  /** Provider route that produced the message. */
  provider: string
  /** Provider model id that produced the message. */
  model: string
  /**
   * Model group (failover chain) the selection carried, when the answer came
   * from a grouped assignment. Set together with the ANSWERING link's
   * provider/model, so a reader can attribute `group (link)`.
   */
  chain?: string
  /**
   * Lossless-JSON adapter state needed to replay the provider response.
   * `LlmRuntime` exposes it to a target adapter only when that adapter instance
   * currently owns both this historical provider and the target provider.
   */
  replayState?: unknown
}
```

```ts type-equiv
/** Any persisted conversation message, discriminated by its `role`. */
type Message = MessageRoleMap[keyof MessageRoleMap]
```

`DeveloperMessage` records incremental agent session changes in conversation order with the `developer` role. `ToolAdditionBlock.toolName` activates the definition selected by the containing Session event's historical header reference; `ToolRemovalBlock.toolName` removes the active definition. Both blocks are rejected in other message roles. `deferLoading` independently requests deferred definition loading without requiring an addition record. See [Session](../../packages/core/session/README.md) for header binding and the [LLM package](../../packages/llm/llm/README.md#known-limitations-and-deferred-work) for provider support limits. `ToolUpdate` is `in-history` or `addition-only` on resolved and prepared model metadata. `GenerateOptions.toolHistory` carries `ToolHistory`: initial `tools` and ordered `updates`, each binding a developer `messageId` to its historically resolved `additions`. The runtime projects this state into provider declarations; it does not change the active tool list in logged headers.

`SystemPromptMessageSource.sections` associates active instructions and transition notices with named sources. Active records identify canonical text through `contentIndex`; source-owned notices use `noticeIndex`, including retirement notices whose record has no canonical text. The [system-prompt package](../../packages/core/system-prompt/README.md) owns index rules and committed-state reconstruction.

Where a message came from is itself a merge-extensible sum type:

```ts type-equiv
interface MessageSourceMap {
  user: { kind: 'user'; participant?: ParticipantTag }
  model: ModelMessageSource
  tool: ToolMessageSource
  'system-prompt': SystemPromptMessageSource
}
```

Producer identity and presentation form are independent. `kind` answers *who produced this*; the optional `form` answers *what kind of information this is*, and consumers decide how to present it. Several producers may share one form, and one producer may emit more than one form over a session. The values are semantic and grow one at a time; an absent or unrecognized value uses the documented default and is presented as opaque content:

```ts type-equiv
/**
 * The kind of information in producer-supplied context, declared by the
 * producer in the same `MessageSource`.
 *
 * `MessageSource.kind` answers *who produced this*; `form` answers *what kind
 * of thing it is*, and the two axes are deliberately independent — several
 * producers share one form, and one producer may emit more than one form over
 * a session.
 *
 * The vocabulary is SEMANTIC, never visual: a value states that the content is
 * a file's instructions or a catalog of available items, and a consumer decides
 * what that looks like. Colors, icons, ordering, and collapse defaults are the
 * consumer's business and must not enter this union. It grows one value at a
 * time as producers gain the structured fields their form needs; an absent or
 * unknown value is the documented default, presented as opaque content.
 */
type ContextForm =
  /** Instructions read out of workspace files the model is expected to follow. */
  | 'instructions'
  /** A catalog of items available in this session, republished as it changes. */
  | 'catalog'
  /** Current state, where a later snapshot from the same producer supersedes an earlier one. */
  | 'snapshot'
  /** A one-off account of something that just happened; it supersedes nothing. */
  | 'notice'
  /** A message another agent addressed to this one. */
  | 'relay'
  /** Material lifted out of another session's log, possibly reduced on the way in. */
  | 'recall'
```

```ts type-equiv
/** One named contribution to a `snapshot`-form context, in assembly order. */
interface ContextSnapshotSection {
  /** The contributing subsystem's name. */
  readonly name: string
  /** That contribution's model-facing text, exactly as assembled. */
  readonly text: string
}
```

```ts type-equiv
/**
 * Producer-declared {@link ContextForm} and the fields that form requires,
 * mixed into the source types that carry one.
 *
 * Discriminated by `form` so a producer cannot select a form without the
 * fields needed to present it: a `notice` must record its one-line
 * account, a `snapshot` its sections. Omitting `form` stays valid — an
 * undeclared context is the documented default.
 */
type ContextFormed =
  | { readonly form?: never }
  | { readonly form: 'instructions' }
  | { readonly form: 'catalog' }
  | {
    readonly form: 'snapshot'
    /** The named contributions this snapshot assembled, in order. */
    readonly sections: readonly ContextSnapshotSection[]
  }
  | {
    readonly form: 'notice'
    /** One-line account of what happened, shown without expanding the row. */
    readonly summary: string
  }
  | { readonly form: 'relay' }
  | { readonly form: 'recall' }
```

<a id="streamchunk--the-raw-protocol"></a>

## `StreamChunk` — the raw protocol

A streaming response interleaves several typed blocks (text, reasoning, multiple tool calls). `index` ties each delta to its block; `block-end` carries the fully-assembled `ContentBlock` so consumers don't have to re-assemble deltas themselves. It is a **closed** discriminated union — a `switch` over `type` ends with `assertNever`, so adding a variant breaks compilation at every consumer that must handle it.

```ts type-equiv
/**
 * Adapter-private lossless-JSON state for replaying a successful response,
 * carried by a terminal `finish` chunk and stored on the assembled assistant
 * message's model source. Both halves stay opaque to the harness; only the
 * split is shared vocabulary, so assembly can keep stored metadata aligned
 * with stored content without reading either half.
 */
interface ReplayEnvelope {
  /** Response-level adapter-private metadata (ids, native stop reason). */
  response: unknown
  /**
   * Per-block adapter-private metadata, one entry per emitted block in
   * first-seen stream order. When assembly drops a block it drops the entry at
   * the same position; entries whose length does not match the emitted block
   * count discard the whole envelope. An adapter whose metadata is independent
   * of block structure omits this field and the envelope passes through
   * assembly unchanged.
   */
  blocks?: readonly unknown[]
}
```

```ts type-equiv
/**
 * Raw streaming protocol emitted by adapters.
 * Block indexes correlate interleaved deltas, and `block-end` carries the
 * assembled block. Adapters emit usage before the terminal finish and nothing
 * afterward; tool arguments remain raw JSON strings. An adapter implementation
 * may throw, but `LlmRuntime.stream()` normalizes that failure to a terminal
 * `error` or `aborted` finish before exposing it to consumers.
 */
type StreamChunk =
  | { type: 'block-start'; index: number; blockType: ContentBlockType }
  | { type: 'text-delta'; index: number; text: string }
  | { type: 'reasoning-delta'; index: number; text: string }
  | { type: 'tool-call-delta'; index: number; id: ToolCallId; name?: string; argumentsDelta: string }
  | { type: 'block-end'; index: number; block: ContentBlock }
  | { type: 'usage'; usage: TokenUsage }
  | {
    type: 'finish'
    reason: FinishReason
    /** Replay metadata for a successful response; see {@link ReplayEnvelope}. */
    replayState?: ReplayEnvelope
    /**
     * Enpoi Harness model-group provenance: the link that produced this
     * terminal outcome when the runtime escalated away from the request's own
     * route. Absent on every single-model request and whenever the request's
     * own route answered, so consumers that ignore it behave exactly as before.
     */
    answeringLink?: AnsweringLink
  }
```

<a id="compact-assistant-streams"></a>

## Compact Assistant streams

`AssistantStreamAccumulator` pairs each `StreamChunk` with its original safe-integer timestamp and produces `AssistantStreamRecord[]`. Consecutive text, reasoning, or tool-argument deltas for the same block become one record with `time0`, exact timestamp gaps, and one array entry per original delta; every other chunk stays a timestamped raw record. This representation removes repeated event envelopes without joining token boundaries or dropping terminal, usage, block, failure, or replay facts.

`snapshot()` returns a detached immutable stream. `expandAssistantStream()` strictly checks record keys, member counts, indexes, timestamps, tool-call identity, and lossless JSON before recreating the exact timed chunk sequence. The Session log embeds this stream in `assistant/message` for a surface result or `assistant/attempt` for an attempt with no surface message.

Process-local `agent/assistant-stream` frames carry live presentation. Durable replay and restore validation still expand the embedded settlement; telemetry, token accounting, and Host folds read the compact records directly. Record-level readers (`assistantStreamFirstTokenTime`, `assistantStreamHasVisibleContent`, `assistantStreamHasVisibleText`, `lastAssistantStreamChunk`, `assistantStreamChunks`, `joinAssistantStreamText`, `assembleAssistantStream`, and the per-run `runFirstTokenTime` and `runFirstVisibleTime`) answer consumer questions in one pass over the records with early exit, so a large history costs O(records) per settlement instead of O(members) expansion ([fold reference](../../packages/llm/llm/README.md)). `expandAssistantStream()` remains the validating path for records read at a durable boundary and for consumers that need every member.

<a id="llmfailure"></a>

## `LlmFailure`

Every thrown or in-band final-adapter failure normalizes to one serializable provider-neutral payload. `providerRetryAfterMs` is a validated positive delay requested by the provider, not a retry decision; `ProviderRequestId` is an opaque branded string for diagnostics.

```ts type-equiv
/** Serializable provider or transport failure facts; policy decides whether they are retryable. */
interface LlmFailure {
  /** Human-readable provider or transport failure. */
  readonly message: string
  /** Stable provider-neutral machine-routing code. */
  readonly code: string
  /** HTTP status returned by the provider, when available. */
  readonly status?: number
  /** Provider-requested delay in milliseconds, when valid and available. */
  readonly providerRetryAfterMs?: number
  /** Opaque provider-issued request identifier for diagnostics. */
  readonly requestId?: ProviderRequestId
  /**
   * Registered provider route the failure came from, when the raiser knows it.
   * Set by the LLM seam, which resolves the route every attempt runs on.
   */
  readonly provider?: string
  /**
   * Provider-owned model id the failure came from, when the raiser knows it.
   * Set by the LLM seam, after model-group escalation has picked the link.
   */
  readonly model?: string
  /**
   * With code `IMAGE_OFFLOAD_REQUIRED`: how many more of the oldest retained
   * image occurrences the route needs offloaded before the same request fits
   * its exact byte accounting. `dsh-compaction-image-offload` records the
   * selected occurrences in an `image/offload` event and retries the step.
   */
  readonly offloadImages?: number
}
```

## Request-image pricing

An adapter whose provider charges visual tokens for request images declares per-route pricing by overriding `LlmAdapter.imageRequestPricing`, and `ctx.llm.imageRequestPricing(provider, model)` resolves it synchronously for consumers. The token meter resolves the routed model's pricing on every measurement so compaction pressure, retention, and range selection price image history as the routed request actually sends it; the DeepSeek adapter prices each retained occurrence at its per-model request target with the published vision accounting and each occurrence selected by a logged image-offload decision as its placeholder text, while provider usage remains the authoritative anchor for completed requests.

```ts type-equiv
/**
 * Request price of one ordered image occurrence under one exact model route's
 * request projection. Every occurrence resolves to the pair the wire actually
 * carries: provider visual tokens for a retained image, plus the model-visible
 * text sent with or instead of it (request-preview handle, offload placeholder,
 * or text-only substitution). The caller prices `text` with its own text
 * estimator so provider pricing never fixes a text tokenization.
 */
interface LlmImageRequestPrice {
  /** Provider visual tokens for the retained request image; 0 when only text represents this occurrence. */
  visualTokens: number
  /** Model-visible text sent for this occurrence, to be priced by the caller's text estimator. */
  text: string
}
```

```ts type-equiv
/**
 * Provider-side request-image pricing for one exact model route. Implemented
 * by adapters whose provider charges visual tokens; consumers (the token
 * meter) resolve it synchronously per measurement, so implementations must not
 * perform I/O.
 */
interface LlmImageRequestPricing {
  /**
   * Price every image occurrence of one request projection.
   * @param images - surface image blocks in request order, one entry per occurrence; an `offloaded` block
   *   is priced as its placeholder text.
   * @returns one price per occurrence, aligned by index with `images`.
   */
  priceImages(images: readonly ImageBlock[]): readonly LlmImageRequestPrice[]
}
```

## Request-file policy

Request assembly keeps a user-role `FileBlock` structured only when the exact route declares `nativeFileInputs` and the filename suffix maps to one of its encoders; every other occurrence becomes the same deterministic handle text a non-native route receives. A preserved block reaches only that adapter, which verifies the durable byte count, filename MIME, magic signature, exact serialized native part, aggregate encoded size, and standalone sentinel placement before the provider stream exists. A file is never silently dropped: without an admitting descriptor it is handle text, and a structured block the adapter cannot plan rejects the request with `UNSUPPORTED_CONTENT`. The descriptor is policy and fixed token reserve only — no filenames, bytes, or sentinels enter `request/context`. `openai-responses` has no verified native part and is rejected during configuration resolution, before any file is read.

## The adapter contract

Every adapter MUST obey these, and every consumer may rely on them:

- **`usage` before `finish`, nothing after `finish`.** Defer both to the provider's end-of-stream marker so a trailing usage-only chunk can't violate the ordering.
- **Tool-call `arguments` stay raw JSON strings end-to-end.** Partial fragments stream via `argumentsDelta`; a provider that hands back parsed objects re-stringifies at `block-end`.
- **Two sanctioned error paths, one `LlmFailure` type.** A failure may either THROW from `stream()` (transport/protocol errors) **or** end the stream with `finish {kind:'error'|'aborted', failure}` (provider in-band errors, for adapters that can't throw mid-stream). `LlmError.failure` carries the same `LlmFailure`. After the call selects its adapter, the stream preserves the exact thrown `Error` object and associates immutable facts plus the serving registration's immutable retry policy with that call; the agent loop commits the attempt stream as `assistant/attempt`, closes the failed step, and offers the error, facts, immutable prior-retried facts, serving policy, and turn signal to `agent/request-error`. A handling listener returns `{ kind: 'retry' }` after its awaited repair; absent recovery the structured failure becomes the turn error, and no surface Assistant message or tool side effect is committed for that attempt.
- **One adapter call is one provider attempt.** Adapters disable library retries. Agent-level recovery opens another durable numbered turn; direct `ctx.llm.stream()` callers remain single-attempt.
- **Provider stalls are bounded at the transport.** Both shipping remote adapters expose positive finite `streamIdleTimeoutMs` with a five-minute default. The watchdog arms only while iterator `next()` is outstanding, response-body bytes reset it, it uses one stable signal for the whole request, maps its own expiry to `TIMEOUT`, and keeps an earlier caller abort as `ABORTED`.
- **Context overflow has one canonical code.** Both DeepSeek adapters classify explicit provider detail through `isContextWindowExceededError()` and surface `CONTEXT_WINDOW_EXCEEDED`, whether the failure arrives as a thrown HTTP `LlmError` or an in-band finish error. Consumers route on the code, never provider text.
- **An empty completion is a retryable error, not a silent success.** Both adapters map a terminal `stop` finish that carried no content blocks to `finish {kind:'error'}` with the canonical `EMPTY_RESPONSE` code, and `dsh-llm-retry` retries it by default.
- **Every provider HTTP request carries the app-attribution header.** Adapters send `attributionHeaders()` (below) - the `User-Agent` baseline - and prove it with a wire-level test.
- **Replay state is adapter-owned; its split is shared.** A successful `finish` may carry a `ReplayEnvelope`: opaque response-level metadata plus optional per-block entries aligned with the emitted block sequence. The alignment is the harness's vocabulary — when assembly drops a block it drops the entry at the same position, so stored metadata always describes stored content. The loop stores the pruned envelope with the assembled assistant message. On a later request, `LlmRuntime` passes the state only when the historical provider and target provider are currently registered to the exact same adapter instance. That adapter validates the state and owns any cross-model or cross-provider conversion; other adapters receive the provider-neutral content plus provider/model fields without the private state. Durable content stays authoritative: a stored state the reading adapter cannot use degrades that one message to provider-neutral conversion with a diagnostic instead of failing the request.

## `ResolvedRetryPolicy`

Retry configuration resolves before route registration into an immutable discriminated union. Normal mode carries `mode: 'normal'`, finite `maxRetries`, `retryableCodes`, and required `initialDelayMs`, `maxDelayMs`, and `jitterRatio`; always mode carries `mode: 'always'` and the same required backoff fields without a finite maximum. Both modes also carry a resolved `guard`: 600,000 ms of attempt-plus-wait elapsed and 300,000 ms of failed no-work elapsed by default, either disabled by 0, plus terminal codes that must not be reissued. Omitting a provider policy uses the normal default of five retries. Normal-mode configuration rejects terminal `POLICY_REFUSAL` and `MODEL_CHAIN_EXHAUSTED` in `retryableCodes`. Layered settings may retain normal-only `maxRetries` or `retryableCodes` after switching to always mode; the resolver ignores those inactive fields and captures the pure always policy. `LlmRuntime.providerRetryPolicy(provider)` returns the registered value, and `llmRetryPolicyOf(stream)` returns the value captured from the serving registration after the call selects it, so later route disposal or replacement cannot change an in-flight failure's recovery policy. The [generated config catalog](../config-catalog.md) lists the optional input fields.

## `AppIdentity` — app attribution

The static public application identity every adapter sends to providers ([`packages/llm/llm/src/attribution.ts`](../../packages/llm/llm/src/attribution.ts)). `attributionHeaders(identity?)` maps it to the standard `User-Agent` header only; OpenRouter-specific app attribution headers are intentionally not supported by this contract. The default `APP_IDENTITY` sources its version from the package manifest; every field is a public product fact - no secrets, paths, session ids, or per-user identifiers, and nothing per-request may influence the values. `APP_IDENTITY.suffix` reads `DSH_USER_AGENT_SUFFIX` on each use, and `userAgent()` appends it after the comment; a value that is not an RFC 9110 product token fails the request. The `dsh` launcher sets it to `dsh-profile/<profile>` before any plugin loads, percent-encoding profile-name bytes outside `tchar` and `%` itself, so Desktop sends `deepseek-harness/<version> (+<url>) dsh-profile/desktop` and a profile named `my web` sends `dsh-profile/my%20web`. A dsh subagent child reports its own profile, because child processes do not inherit `DSH_*` variables.

```ts type-equiv
/**
 * Static public application identity sent to LLM providers.
 *
 * Every field is a public product fact, safe on every request: no secrets,
 * local paths, session ids, prompt text, or per-user identifiers belong here,
 * and nothing per-request may influence the values.
 */
interface AppIdentity {
  /** `User-Agent` product token (lowercase, hyphenated). */
  product: string
  /** Product version; sourced from package metadata, never hand-copied. */
  version: string
  /** Repository home URL of the app, used as the `User-Agent` comment. */
  url: string
  /** RFC 9110 product token appended after the comment, such as `dsh-profile/web`. */
  suffix?: string | undefined
}
```

<a id="tokenusage"></a>

## `TokenUsage`

Per-call token accounting. Counts are **disjoint**: `inputTokens` is uncached input only; cached input is reported separately, and billed input is the sum of the three. Adapters whose providers fold cache hits into a single prompt total (DeepSeek's `prompt_tokens`) subtract them back out. Optional `totalTokens` is an exact aggregate prompt-plus-output count preserved from the provider or reconstructed from authoritative aggregate counters; adapters omit it when unavailable or inconsistent. `reasoningTokens`, when present, is informational detail already included in `outputTokens`; totals must not add it again.

```ts type-equiv
/**
 * Token accounting for one model call (cache fields are optional).
 *
 * Counts are DISJOINT: `inputTokens` is uncached input only; cached input is
 * reported separately as `cacheReadTokens`/`cacheWriteTokens` (billed input =
 * sum of the three). Adapters whose providers fold cache hits into a total
 * prompt count (DeepSeek's `prompt_tokens`) subtract them out.
 */
interface TokenUsage {
  inputTokens: number
  outputTokens: number
  /**
   * Exact full-call total including aggregate prompt and output tokens.
   *
   * Adapters preserve a provider total or derive it from authoritative
   * aggregate prompt/output counters; they omit it when unavailable or
   * inconsistent.
   */
  totalTokens?: number
  cacheReadTokens?: number
  cacheWriteTokens?: number
  reasoningTokens?: number
}
```

<a id="blockassembler"></a>

## `BlockAssembler`

`BlockAssembler` ([`packages/llm/llm/src/assembler.ts`](../../packages/llm/llm/src/assembler.ts)) is the single shared implementation that folds a `StreamChunk` stream back into `ContentBlock`s, usage, finish reason, and replay state. The loop logs the raw chunks while feeding the same chunks through an assembler, then stores the assembled assistant content with the provider and model that produced it. A consumer that needs the assembled result without re-implementing the fold uses this.

One keep/drop decision covers content and metadata together: a `max-tokens` finish drops every tool call because a truncated call is unsafe to execute, and the same decision prunes the replay envelope's per-block entry at each dropped position. `blocks()` and `replayState` therefore cannot disagree, whatever assembly removes.

```ts public-api
/**
 * Incrementally assembles raw {@link StreamChunk}s into complete
 * {@link ContentBlock}s and a final assistant {@link Message}.
 *
 * The agent loop feeds it while logging raw chunks for replay fidelity, then
 * reads `blocks()` / `message()` / `usage` / `finish` once the stream ends,
 * or `interruptedBlocks()` when cancellation cut the stream short.
 *
 * Tolerant of delta-only protocols (no block-start/end); deltas arriving for
 * an index already closed by `block-end` are ignored (malformed stream) so a
 * misbehaving adapter cannot grow memory or corrupt a completed block.
 */
declare class BlockAssembler {
  /**
     * Feed one chunk into the assembly state.
     * @param chunk - the next raw chunk, in stream order.
     */
  push(chunk: StreamChunk): void;
  /**
     * Assemble all blocks seen so far, in stream order.
     * @returns one block per seen index, except that max-token truncation and a
     *   stream cut drop tool calls that cannot be executed safely; an open block
     *   assembles from its accumulated deltas (an unknown block type never closed
     *   by `block-end` throws).
     */
  blocks(): ContentBlock[];
  /**
     * Assemble the prefix an interrupted stream can safely finalize: closed and
     * open text/reasoning blocks with non-whitespace content, in stream order.
     * Tool calls are omitted because interruption precedes dispatch; retaining
     * one would require a fabricated result. Open unknown blocks are also omitted.
     * @returns the kept blocks; empty when nothing streamed before the interruption.
     */
  interruptedBlocks(): ContentBlock[];
  /** Usage from the `usage` chunk; undefined until one arrives. */
  get usage(): TokenUsage | undefined;
  /**
     * Finish reason from the `finish` chunk; `{kind: 'stop'}` when the stream
     * ended without one. A stream that terminates with unparseable tool-call
     * arguments is classified as a `STREAM_CUT` error instead of a successful
     * finish, so no malformed tool call is ever committed. An explicit
     * error/aborted failure keeps its own cause, and max-tokens keeps its kind
     * because its tool calls are dropped during assembly.
     */
  get finish(): FinishReason;
  /**
     * Replay metadata from the terminal finish chunk, if any, with per-block
     * entries pruned in step with {@link blocks}. Undefined when the envelope's
     * entries do not align with the emitted blocks.
     */
  get replayState(): ReplayEnvelope | undefined;
  /**
     * The assembled assistant message.
     * @param source - provider/model attribution (without the `kind` tag) for the assembled message.
     * @returns a frozen assistant-role message over `blocks()` (same open-block assembly rules).
     */
  message(source: Omit<ModelMessageSource, 'kind'>): AssistantMessage;
}
```

<a id="the-model-request-and-result"></a>

## The model request

One model call is a fully-assembled `GenerateOptions`. The adapter answers with a raw [`StreamChunk`](#streamchunk--the-raw-protocol) stream; the consumer assembles it with [`BlockAssembler`](#blockassembler).

Source: [`packages/llm/llm/src/types.ts`](../../packages/llm/llm/src/types.ts)

Provider and model discovery uses small provider-neutral descriptors. A model catalog is advisory: routing still keys on a registered provider.

Registering an adapter returns a handle: the disposer, plus the atomic route replacement a plugin whose route set is user-configurable needs.

```ts type-equiv
/**
 * What {@link LlmRuntime.registerAdapter} returns: the disposer, plus an
 * atomic route replacement for the same adapter instance.
 */
interface AdapterRegistrationHandle {
  /** Release every route this registration currently holds. */
  (): void
  /**
   * Replace this registration's routes with `providers`, keeping the same
   * adapter instance. The candidate set is validated in full first — a
   * conflict with another adapter, an invalid name, or bad provider metadata
   * throws and leaves the current routes untouched — and the swap itself is
   * one synchronous section, so no request can observe a gap. An empty array
   * is legal here (a settings section that emptied holds zero routes while
   * staying registered), unlike an empty initial registration.
   *
   * Throws `LlmError` with code `REGISTRATION_DISPOSED` once the registration
   * has been released: its routes are gone and its disposer has already run,
   * so anything registered afterwards would have no owner left to release it.
   * @param providers - the complete next route set for this registration.
   */
  replace(providers: string[]): void
}
```

```ts type-equiv
/** Display metadata for one registered provider route. */
interface LlmProviderInfo {
  /** Provider route key used by {@link GenerateOptions.provider}. */
  id: string
  /** Human-readable provider name for selectors and diagnostics. */
  name: string
}
```

Adapter plugins additionally declare which routes *could* run through `registerConfigurableProviders()`, addressing each one's user-settings section, so configuration surfaces can offer dormant providers before any route registers.

```ts type-equiv
/**
 * One provider route an adapter plugin can activate through configuration,
 * whether or not the route is currently registered. Configuration surfaces
 * merge this directory with `listProviders()` to offer every configurable
 * provider alongside its live/dormant state.
 */
interface LlmConfigurableProvider {
  /** Provider route key this entry activates when configured. */
  provider: string
  /** Human-readable provider name for configuration surfaces. */
  displayName: string
  /** User-settings namespace whose section configures this provider. */
  settingsNs: string
  /**
   * Path from that namespace's section root to this provider's profile
   * object; empty when the whole section is the profile.
   */
  settingsPath: readonly string[]
  /**
   * Whether the owning adapter knows this route only because configuration
   * declared it — a gateway or self-hosted server it ships nothing about.
   * Absent means the adapter draws no such distinction; false means it does
   * and this route is one of its own. Only the adapter can answer: a stored
   * profile is how a user-added route AND a corrected shipped one both look
   * from outside.
   */
  declared?: boolean
  /**
   * Route endpoint the adapter uses when the profile sets no `baseURL`; the
   * adapter may still send an individual model to that model's own endpoint.
   * Absent when the route has no fixed endpoint.
   */
  defaultBaseURL?: string
  /** Environment variables used to construct a provider endpoint; absent when none are reported. */
  baseURLEnv?: readonly string[]
  /** Authentication the adapter performs when the profile names no credential reference; absent when it reports none. */
  nativeAuth?: LlmNativeAuth
  /** Configuration diagnostic for repair; unaffected models may remain serviceable. */
  error?: string
}
```

A settings editor shows `defaultBaseURL`, endpoint configuration variables from `baseURLEnv`, and `nativeAuth` for a profile that leaves the endpoint or the credential reference unset. Both variable lists contain names, never values.

```ts type-equiv
/** Authentication a provider route performs without a credential reference in its profile. */
interface LlmNativeAuth {
  /** Environment variables the route's authentication reads, in lookup order; empty when it reads none. */
  env: readonly string[]
  /** Whether a stored OAuth sign-in can authenticate the route. */
  oauth: boolean
}
```

A catalog entry may carry a provider-authored `badge` that selectors show beside the model name. It is display data: `resolveModelInfo` omits it, and no model request carries it.

```ts type-equiv
/**
 * Emphasis of a model badge: `neutral` states a plain fact, `info` highlights
 * the model, `success` marks a benefit, and `warning` asks for attention.
 */
type LlmModelBadgeTone = 'neutral' | 'info' | 'success' | 'warning'
```

```ts type-equiv
/** Short provider-authored label a selector shows beside one advertised model name. */
interface LlmModelBadge {
  /** One literal, or translations keyed by lowercase language id with a required English entry. */
  text: LocalizedText
  /** Emphasis of the label. */
  tone: LlmModelBadgeTone
}
```

```ts type-equiv
/** One adapter-discovered model; catalog membership is advisory, not request validation. */
interface LlmModelInfo {
  /** Provider route that owns this model entry. */
  provider: string
  /** Model id passed to {@link GenerateOptions.model}. */
  id: string
  /** Human-readable model name for selectors. */
  name: string
  /** Optional user-facing distinction from otherwise similar models. */
  description?: string
  /** Accepted request modalities; absent means unknown, while an explicit omission is negative capability. */
  inputModalities?: readonly ModelModality[]
  /**
   * Input types a catalog, configuration, or listing advertised, including
   * tokens (`audio`, `video`, `pdf`) no native request encoding carries yet.
   * {@link inputModalities} stays the effective set the adapter sends.
   */
  advertisedInputModalities?: readonly ModelModality[]
  /** Whether a source stated tool-call support; absent means undisclosed. */
  tools?: boolean
  /**
   * Effort identifiers a source advertised that no selectable level accepts,
   * preserved for diagnostics. They never appear in a materialized ladder.
   */
  unsupportedReasoningEfforts?: readonly string[]
  /**
   * Selector label advertised by catalog discovery; exact-route resolution
   * omits it, and no model request or Session event carries it.
   */
  badge?: LlmModelBadge
}
```
Correctness-sensitive metadata is resolved separately from the advisory catalog and is owned by the adapter serving the exact route. Context capacity (including an input-only cap), output capability, adapter call defaults, reasoning choices, and the system prompt update mode share one exact-model result so consumers do not repeat authoritative model resolution. `context.source` and `maxOutputTokensSource` distinguish a stated capacity from the route fallback an adapter assumed for execution; `defaultMaxTokens` is only a request default the deployment configured, never the model's capability. The effective `inputModalities` list is what the adapter can encode now, while `advertisedInputModalities` keeps disclosure-only input types. `SystemPromptUpdate` has the single value `'in-history'`: the model reads the latest `system` message at any position of `messages` as the complete effective system prompt, so the agent loop can append a changed prompt after the cached history instead of rewriting message 0 ([decision rule](../../packages/core/agent-loop/README.md#understand-the-implementation)); an absent mode means only a leading system message is read and the adapter represents updates through its supported prompt or reminder format, while system admission appends section changes independently of this capability so each update adds instructions or explicitly supersedes earlier ones rather than implicitly replacing the whole prompt. `normalizeModelInfo` rejects any other value with `INVALID_MODEL_INFO`.

```ts type-equiv
/** Provider-owned context capacity for one exact provider/model route. */
interface LlmModelContext {
  /** Maximum combined request and response context in tokens. */
  contextWindow: number
  /**
   * Maximum input (prompt-side) tokens when configuration or discovery stated
   * it separately; never derived from {@link contextWindow} and never
   * defaulted beside it. Absent means no source stated an input-only cap.
   */
  maxInputTokens?: number
  /**
   * Provenance of {@link contextWindow}; `default` means no source stated this
   * capacity and the route fallback stands in for execution.
   */
  source?: LlmModelCapacitySource
  /**
   * Provenance of {@link maxInputTokens}; `default` means no source stated the
   * input-only cap and no prompt-side budget may bind on it.
   */
  maxInputTokensSource?: LlmModelCapacitySource
}
```

Reasoning effort is another exact-route capability. The core brands identifiers but does not enumerate their values; each adapter owns the choices in increasing effort order, display names, and optional deployment default. Ordering compares selectable controls, not predicted token use, cost, or latency.

```ts type-equiv
/** Adapter-owned identifier for one model's selectable reasoning effort. */
type ReasoningEffortId = Branded<'ReasoningEffortId'>
```

```ts type-equiv
/** Display metadata for one adapter-owned reasoning effort. */
interface LlmReasoningEffortInfo {
  /** Opaque stable value accepted by {@link GenerateOptions.reasoningEffort}. */
  id: ReasoningEffortId
  /** Human-readable effort name for selectors and diagnostics. */
  name: string
  /** Optional user-facing distinction from otherwise similar efforts. */
  description?: string
}
```

```ts type-equiv
/** Selectable reasoning efforts for one exact provider/model route. */
interface LlmModelReasoningInfo {
  /** Supported efforts from least to greatest selectable reasoning effort, not predicted token use or latency. */
  efforts: readonly LlmReasoningEffortInfo[]
  /**
   * Adapter-configured default materialized into requests when callers omit
   * an effort. Absence preserves the provider's own default.
   */
  defaultEffort?: ReasoningEffortId
}
```

```ts type-equiv
/** Exact-route model metadata resolved by its owning adapter. */
interface LlmResolvedModelInfo extends LlmModelInfo {
  /** Provider-owned context capacity when known. */
  context?: LlmModelContext
  /**
   * Output-token capability the route resolved for the model. An adapter that
   * requires such a field (pi-ai's `Model.maxTokens`) always reports one, so a
   * value labelled `default` by {@link maxOutputTokensSource} is the execution
   * fallback rather than a disclosed cap.
   */
  maxOutputTokens?: number
  /** Provenance of {@link maxOutputTokens}; same vocabulary as {@link LlmModelContext.source}. */
  maxOutputTokensSource?: LlmModelCapacitySource
  /**
   * Adapter-configured per-request output cap materialized when callers omit
   * one; distinct from {@link maxOutputTokens}, which is the model capability.
   */
  defaultMaxTokens?: number
  /** Adapter-owned selectable reasoning levels when exposed. */
  reasoning?: LlmModelReasoningInfo
  /** Declared mid-conversation system prompt handling; absent means only a leading system message is read. */
  systemPromptUpdate?: SystemPromptUpdate
  /** Declared mid-conversation tool declaration handling; absent means every request declares the complete tool list. */
  toolUpdate?: ToolUpdate
  /** Explicit native-file admission and pricing policy for this exact route; absent keeps every file as handle text. */
  nativeFileInputs?: LlmNativeFileInputs
}
```

Auxiliary callers can provide user content without a durable identity or source. Existing `Message[]` histories remain valid request inputs. Session writes, Agent delivery, and recorded title requests continue to require durable messages.

```ts type-equiv
/** User input for one LLM request; it has no durable Session identity or source. */
interface RequestUserInput {
  readonly role: 'user'
  readonly content: UserMessage['content']
  readonly id?: never
  readonly source?: never
}
```

```ts type-equiv
/** A durable conversation message or a user input used only for one request. */
type RequestMessage = Message | RequestUserInput
```

```ts type-equiv
/** Auxiliary request purposes declared by their producer packages. */
interface LlmRequestPurposeMap {}
```

```ts type-equiv
/** Declared auxiliary request purpose; ordinary conversation requests leave it absent. */
type LlmRequestPurpose = Extract<keyof LlmRequestPurposeMap, string>
```

```ts type-equiv
/**
 * A single model request, fully assembled.
 * @typeParam Purpose - declared purpose keys for callers; forwarding adapters may accept `string`.
 */
interface GenerateOptions<Purpose extends string = LlmRequestPurpose> {
  /** Registered provider route selecting the adapter instance. */
  provider: string
  model: string
  /**
   * Enpoi Harness model-group id. When set, {@link LlmRuntime.stream} resolves
   * the group through the optional `modelChains` service and re-issues the
   * request on the next link after a retryable pre-commit failure. Unset,
   * unknown, or link-less group ids keep today's single-model dispatch.
   */
  chain?: string
  /** Adapter-owned reasoning effort selected for this exact model. */
  reasoningEffort?: ReasoningEffortId
  /**
   * Ordered conversation messages, exactly as the provider sees them. A
   * loop-built request passes the derived history (dsh-agent-loop), whose
   * leading system-role message carries the system prompt; a hand-built
   * one-shot may include identity-free user inputs.
   */
  messages: RequestMessage[]
  /**
   * System prompt text for one-shot callers; adapters map it to the provider's
   * system slot ahead of `messages`. Loop-built requests leave it undefined.
   */
  system?: string
  /** Tool schemas (adapters map to the provider's `tools` field). */
  tools?: ToolSchema[]
  /** Session-folded tool history used for route projection; omission sends complete declarations without tool updates. */
  toolHistory?: ToolHistory
  temperature?: number
  maxTokens?: number
  /**
   * Stop sequences: generation halts as soon as the model produces any one of
   * these strings (adapters map to the provider's stop field, e.g. OpenAI
   * `stop`). The stop string itself is not included in the output.
   */
  stop?: string[]
  signal?: AbortSignal
  /**
   * Session identity stamped by the loop for request routing. Replay uses it
   * to separate cursors; adapters may map it to model-hidden transport metadata.
   */
  sessionId?: Branded<'SessionId'>
  /**
   * Provider-neutral classification for an auxiliary model call. Adapters may
   * map the purpose to model-hidden transport metadata. Ordinary conversation
   * requests leave it unset.
   */
  purpose?: Purpose
}
```

Why a model response stopped is a merge-extensible reason. Terminal provider failures carry the streaming contract's [`LlmFailure`](#llmfailure):

```ts type-equiv
/**
 * Why a model response stopped.
 * Merge-extensible so adapters can surface provider-specific reasons.
 */
interface FinishReasonMap {
  'stop': { kind: 'stop' }
  'tool-calls': { kind: 'tool-calls' }
  'max-tokens': { kind: 'max-tokens' }
  'aborted': { kind: 'aborted'; failure: LlmFailure }
  'error': { kind: 'error'; failure: LlmFailure }
}
```

`FinishReason = FinishReasonMap[keyof FinishReasonMap]`. `TokenUsage` (per-call accounting with disjoint cache fields) is detailed [below](#tokenusage).

`GenerateOptions.tools` carries `ToolSchema` — the JSON-schema description of a tool, as sent to the model. It is declared in dsh-llm (not dsh-tools) precisely because it is part of the request the loop assembles every step:

```ts type-equiv
/**
 * JSON-schema description of a tool, as sent to the model.
 *
 * Declared here (not in dsh-tools) because it is part of {@link GenerateOptions};
 * dsh-tools' ToolDefinition and dsh-system-prompt's PromptAssembly both import
 * it from this package.
 */
interface ToolSchema {
  /**
   * Requests deferred loading of the tool definition into model context,
   * independently of whether a tool-addition block records the tool.
   * Uses Anthropic's defer_loading terminology.
   */
  deferLoading?: true
  name: string
  description: string
  /** JSON Schema object for the arguments. */
  parameters: Record<string, unknown>
}
```

The model-facing `ToolSchema` is the wire type; the registered `ToolDefinition` that produces it (schema + `execute`) is on [tools.md](tools.md).

A provider a surface is still drafting has no route and no catalog, so interrogation is described separately: the request carries the draft the user is editing, and the reply is candidates a surface may adopt rather than a catalog it must serve. Each candidate carries only what the listing stated: capacities, a separate input-only cap, input modalities, tool and reasoning claims, the advertised effort ladder, and effort identifiers no configured level accepts. An undisclosed field stays absent, while a stated `false` and an explicitly empty effort ladder are preserved as answers.

```ts type-equiv
/**
 * One interrogation of a provider endpoint that configuration has not stored
 * yet. Configuration surfaces send the draft a user is still editing, so the
 * request carries the endpoint and credential directly instead of naming a
 * route: a provider being added has no route to name.
 */
interface LlmModelDiscoveryRequest {
  /**
   * Route the draft is editing, when it edits an existing one. A route whose
   * adapter already knows its models answers from that knowledge instead of
   * asking the endpoint — the adapter's own registry is the better answer, and
   * it costs no network call.
   */
  provider?: string
  /**
   * Endpoint to interrogate. Optional because a route the adapter already
   * describes needs none; a route it does not must supply one.
   */
  baseURL?: string
  /** Wire protocol the endpoint speaks, when the draft names one. */
  api?: string
  /** Credential for this interrogation alone; the harness never stores it. */
  apiKey?: string
}
```

```ts type-equiv
/**
 * One model an endpoint reports about itself. Every field but the id is
 * optional because most provider listings disclose an id and nothing else;
 * a surface adopting one of these still owes the capacities its adapter needs.
 */
interface LlmDiscoveredModel {
  /** Model id the endpoint accepts. */
  id: string
  /** Human-readable name when the endpoint supplies one. */
  name?: string
  /** Maximum combined request and response context, when disclosed. */
  contextWindow?: number
  /** Maximum output tokens, when disclosed. */
  maxTokens?: number
  /** Accepted input types when disclosed by the catalog or endpoint; absent means unknown. */
  inputModalities?: readonly ModelModality[]
  /**
   * Maximum input (prompt-side) tokens when the endpoint discloses one
   * separately from {@link contextWindow}; never derived from it.
   */
  maxInputTokens?: number
  /** Whether the endpoint stated tool-call support; absent means undisclosed. */
  tools?: boolean
  /** Whether the endpoint stated reasoning support; absent means undisclosed. */
  reasoning?: boolean
  /**
   * Selectable reasoning levels (picker id → wire value) when the endpoint
   * advertises them; absent means undisclosed, never "does not reason".
   */
  reasoningEfforts?: Readonly<Record<string, string>>
  /**
   * Effort identifiers the endpoint advertised that no configured level
   * accepts, preserved for diagnostics. They are never selectable and never
   * renamed to a canonical level.
   */
  unsupportedReasoningEfforts?: readonly string[]
  /**
   * Where this row's metadata came from. `catalog` means the endpoint probe
   * failed or was not attempted and the installed catalog answered; `endpoint`
   * means the live listing answered. Absent on rows from adapters that do not
   * distinguish the two.
   */
  source?: 'endpoint' | 'catalog'
  /**
   * Why the installed catalog answered instead of the endpoint, when
   * {@link source} is `catalog` and a probe was attempted and failed.
   */
  fallbackReason?: string
}
```

### The request envelope: `LlmCallConfig` and the logged header

The loop builds each request from logged state. `EpochHeader` records call config, marks the fields supplied by adapter defaults, and records the authoritative returned tool order (configured by `toolOrder`, or lexicographic when unset) through full `request/header` snapshots. The system prompt is derived history: the initial `system/message` and subsequent section updates in surface order. Together, the header and derived history make the request reconstructable from the session log. See [session.md](session.md#the-request-header-event-requestheader) and the [reconstructability Agent Note](../../.agents/notes/implemented/architecture/2026-07-05-reconstructable-requests.md).

The deprecated `agent/request` hook remains available to existing listeners. New code selects models and reasoning effort through [Session model selection](../../packages/core/agent/README.md#use-this-package). The hook receives a frozen call-config seed based on the step's captured model selection and may replace controls such as sampling. A replacement must preserve provider, model, and the optional explicit reasoning effort; record a new Session selection before the next step to change them. Before the waterfall, the loop removes values marked as adapter defaults so exact-model preparation materializes the selected route's current values; unmarked explicit settings remain in the proposal. After the waterfall, preparation rejects unsupported explicit effort ids without clamping and logs the effective config plus the fields supplied by adapter defaults under the turn signal. On step admission, this waterfall and preparation run after assembly and `step/start` but before the system prompt and accepted user batch are committed; cancellation during either commits neither. System admission uses the assembled section deltas without consulting the prepared capability, and the call keeps one adapter registration through dispatch. Requests reaching `llm/stream` are deep-frozen, so mutation throws, and carry a process-local loop identity so observers do not confuse separately logged frozen auxiliary calls with conversation requests.

At the adapter boundary, a loop-built request carries the derived history in `messages`; its `system` field is unset. `GenerateOptions.system` serves direct one-shot callers such as title providers. Section changes and retirement notices append system messages without deleting earlier instructions from history; their text tells the model which instructions remain applicable. An empty initial system node stays in the log but contributes no model message.

Adapters own separators in provider requests. The DeepSeek and pi-ai adapters trim each system text block, discard empty blocks, and join the remaining blocks with blank lines. DeepSeek merges leading system messages into its top-level `system` field and sends later updates natively when supported; otherwise it combines all system text in history order. pi-ai merges leading system messages into `systemPrompt` and represents later updates as native system messages or user-role system reminders. See [DeepSeek serialization](../../packages/llm/llm-deepseek/README.md) and [pi-ai history conversion](../../packages/llm/llm-pi-ai/README.md).

FIXME(call-config-shape): revisit which remaining fields are genuinely epoch-level for cache purposes (`model` and the model-owned reasoning effort are explicit; the sampling scalars sit here out of caution).

```ts type-equiv
/** Concrete generation settings; omitted controls use the selected route's defaults. */
interface LlmCallControls {
  reasoningEffort?: ReasoningEffortId
  temperature?: number
  maxTokens?: number
  stop?: string[]
}
```

```ts type-equiv
/**
 * Provider, model, reasoning effort, and sampling scalars of one conversation's
 * requests. Every field maps 1:1 onto the same-named `GenerateOptions` field;
 * the loop builds requests from the logged header rather than accepting these
 * per call.
 */
interface LlmCallConfig extends LlmCallControls {
  provider: string
  model: string
}
```

```ts type-equiv
/**
 * Synchronous, pure configuration of one call before defaults and validation.
 * Compose functions in the desired order; later writes replace earlier ones.
 * The returned controls cannot change the captured route. Errors reject
 * preparation before dispatch; only the resolved configuration is recordable.
 * @param controls - detached, deeply frozen proposed controls, without defaults.
 * @param model - detached, deeply frozen metadata from the captured adapter generation.
 * @returns concrete controls; omitted fields receive the route's defaults.
 */
type ConfigureCall = (
  controls: Readonly<LlmCallControls>,
  model: Readonly<LlmResolvedModelInfo>,
) => LlmCallControls
```

```ts type-equiv
/**
 * Effective config fields supplied by exact-model adapter resolution rather
 * than by the caller's request proposal.
 */
interface LlmCallConfigAdapterDefaults {
  reasoningEffort?: true
  maxTokens?: true
}
```

## Official DeepSeek request extensions

`ctx.deepseekLlmApiExtensions` is the provider-specific registry for additive top-level fields on `deepseek-official` requests. Contributor plugins use `register(field, provider)` to claim one field; the adapter calls `prepare(request)` after serializing its base body and merges the returned fields before HTTP. The prepared `accept()` transaction runs after 2xx, so a contributor can commit delivery state without treating a transport or provider rejection as acceptance. A contributor whose preparation throws is logged and omitted from that request, and an acceptance failure is logged without failing the request; a base-field collision uses `REQUEST_EXTENSION` and fails the model request. A merged body that fails to serialize is sent without extension fields; acceptance is skipped and the provider plugin logs the omitted field names.

The [wire reference](../deepseek-llm-api-wire-extensions.md) defines the exact request headers, extension transaction, field versions, and receiver obligations. The shipped composition registers [`dsh_session_log`](../../packages/session/session-log-deepseek/README.md) as a lossless incremental canonical-log suffix and [`dsh_plugin_packages`](../../packages/llm/plugin-package-inventory-deepseek/README.md) as the complete active Loader-backed package set. These fields remain outside model messages and are absent from the pi-ai adapter path.

## Pi-ai request headers

`PiAiRequestHeaderContext` contains the prepared call's provider, model, resolved model `baseURL`, and optional Session id and auxiliary purpose. It is immutable, contains no messages or authentication fields, and accompanies a request-owned `Headers` object in the synchronous `llm-pi-ai/request-headers` waterfall. The [adapter's request-header documentation](../../packages/llm/llm-pi-ai/README.md#request-headers) defines contribution ownership, attribution precedence, and failure behavior. This extension point is specific to pi-ai inference requests.

## Service and provider contracts

`LlmAdapter` is the provider contract: subclass, implement `stream()`, and register one adapter instance with `ctx.llm.registerAdapter(providers, adapter)`. `GenerateOptions.provider` selects the registered adapter; `GenerateOptions.model` is passed to that adapter and need not be registered at lifecycle start. Duplicate provider routes fail atomically. Optional `providerRetryPolicy()` is captured per route with normal defaults, while `providerInfo()` and asynchronous `listModels()` feed `LlmRuntime.listProviders()` / `listModels()` with detached selector metadata. That catalog is advisory rather than a request whitelist: the adapter remains authoritative and may accept unlisted model ids. One asynchronous `resolveModel()` query returns exact model identity plus optional correctness-sensitive context capacity (combined window, separate input-only cap, and its provenance), output capability with its provenance, an adapter-configured `defaultMaxTokens`, effective and advertised input types, tool and unsupported-effort disclosures, and ordered model-owned reasoning ids with an optional deployment default; absent fields mean unavailable metadata or provider-owned behavior, not invalid catalog membership. The resolver receives optional cancellation and must settle promptly after abort. `LlmRuntime.resolveModelInfo()` validates and detaches the aggregate. At the final adapter boundary, `resolveCallConfig()` materializes the output default only when `maxTokens` is absent and validates and materializes reasoning, so direct calls cannot bypass either configured behavior; direct dispatch captures one registration before awaiting that resolution. The agent loop instead uses `prepareCall()` to keep the same registration across model resolution, durable header logging, and dispatch, retain detached context metadata from that exact lookup, and report which config fields the adapter defaulted. Adapter lookup happens at the terminal continuation of the `llm/stream` waterfall, so a listener may short-circuit the call or route a mutable one-shot request before lookup. AgentLoop observes a request attempt once the outer waterfall returns a stream handle; that limited boundary does not prove a lazy terminal adapter was constructed or began provider I/O. The `block-start` / `block-end` `index` correlation and the assembler together mean an adapter only has to emit well-formed chunks — block reassembly is not each adapter's problem. [architecture.md](../architecture.md#turn-flow) shows where `ctx.llm.stream()` and the `llm/stream` waterfall sit in one turn.

```ts type-equiv
/** One model call whose config and adapter registration were resolved together. */
interface PreparedLlmCall {
  /** Detached, deep-frozen config with any adapter-owned default materialized. */
  readonly config: LlmCallConfig
  /** Immutable retry policy captured with the adapter registration. */
  readonly retryPolicy: ResolvedRetryPolicy
  /** Detached context metadata resolved with the registration-bound call. */
  readonly context?: LlmModelContext
  /** Exact model modalities captured with the adapter dispatch generation. */
  readonly inputModalities?: readonly ModelModality[]
  /** Disclosure-only advertised input types captured with the adapter dispatch generation. */
  readonly advertisedInputModalities?: readonly ModelModality[]
  /** Exact output-token capability captured with the adapter dispatch generation. */
  readonly maxOutputTokens?: number
  /** Whether the exact route accepts tool declarations, when a source stated it. */
  readonly tools?: boolean
  /** Advertised effort identifiers outside the selectable ladder, captured for diagnostics. */
  readonly unsupportedReasoningEfforts?: readonly string[]
  /** Exact model system prompt update mode captured with the adapter dispatch generation. */
  readonly systemPromptUpdate?: SystemPromptUpdate
  /** Exact model tool update mode captured with the adapter dispatch generation. */
  readonly toolUpdate?: ToolUpdate
  /** Native-file policy copied from the adapter generation that will dispatch this call. */
  readonly nativeFileInputs?: LlmNativeFileInputs
  /** Config fields materialized by the captured adapter rather than proposed by the caller. */
  readonly adapterDefaults: LlmCallConfigAdapterDefaults
  /**
   * Dispatch this call once through the registration captured during
   * preparation. The request's call-config fields must match {@link config};
   * reuse or mismatch fails with `INVALID_PREPARED_CALL`.
   * @param options - fully assembled request carrying the prepared config.
   * @returns the chunk stream, including the `llm/stream` waterfall.
   */
  stream(options: GenerateOptions): AsyncIterable<StreamChunk>
}
```

```ts public-api
/**
 * Provider-wire adapter for the harness message and stream vocabulary. Register implementations
 * with `ctx.llm.registerAdapter(providers, adapter)`. Every provider HTTP request must include
 * `attributionHeaders()`; prove the headers are added in the wire request or library header hook. The direct-fetch
 * DeepSeek and library-backed pi-ai adapters meet this contract through different internals.
 */
declare abstract class LlmAdapter {
  /**
   * Describe one provider route owned by this adapter.
   * @param provider - a route passed to `registerAdapter()` for this instance.
   * @returns detached display metadata whose id must equal `provider`.
   */
  providerInfo(provider: string): LlmProviderInfo;
  /**
   * Return the provider-owned retry policy captured with this route.
   * @param _provider - a route passed to `registerAdapter()` for this instance.
   * @returns a resolved policy, or `undefined` to use the normal defaults.
   */
  providerRetryPolicy(_provider: string): ResolvedRetryPolicy | undefined;
  /**
   * Resolve provider-side request-image pricing for one exact model route.
   * The default declares none, so consumers fall back to their own neutral
   * estimate. Implementations must answer synchronously without I/O; the
   * token meter resolves this per measurement.
   * @param _provider - a route passed to `registerAdapter()` for this instance.
   * @param _model - exact model id passed to {@link GenerateOptions.model}.
   * @returns route-owned image pricing, or `undefined` when the route declares none.
   */
  imageRequestPricing(_provider: string, _model: string): LlmImageRequestPricing | undefined;
  /**
   * Resolve the maximum image dimensions and byte budgets this adapter uses for the model.
   * The default preserves normalized images; adapters that resize must override it.
   * @param _provider - registered provider route.
   * @param _model - exact model id.
   * @param image - normalized image whose request projection is being resolved.
   * @returns the target used by request serialization; encoded images can be smaller to satisfy the hard byte limit.
   */
  imageRequestTarget(_provider: string, _model: string, image: ImageAttachmentRef): ImageRequestTarget;
  /**
   * Resolve this route's explicit native-file policy synchronously. The default
   * declares none, so request assembly keeps every file as handle text.
   * Implementations must not perform I/O; the token meter resolves this per
   * measurement.
   * @param _provider - a route passed to `registerAdapter()` for this instance.
   * @param _model - exact model id passed to {@link GenerateOptions.model}.
   * @returns the route's descriptor, or `undefined` when media is not enabled.
   */
  nativeFileInputs(_provider: string, _model: string): LlmNativeFileInputs | undefined;
  /**
   * Synchronous native-file request pricing for one exact route. The descriptor
   * carries the explicit token reserve; routes that override only
   * {@link nativeFileInputs} inherit this alias unchanged.
   * @param provider - a route passed to `registerAdapter()` for this instance.
   * @param model - exact model id passed to {@link GenerateOptions.model}.
   * @returns the route's descriptor, or `undefined` when media is not enabled.
   */
  nativeFileRequestPricing(provider: string, model: string): LlmNativeFileInputs | undefined;
  /**
   * List models this adapter can currently advertise for one owned provider.
   * Core routing accepts unlisted model ids; catalog-driven entry points such
   * as the GUI may require membership. Adapters used there must advertise
   * their available models; the base empty catalog offers no GUI selection.
   * @param _provider - one provider route owned by this adapter.
   * @returns discoverable models in adapter-preferred order.
   */
  listModels(_provider: string): Promise<readonly LlmModelInfo[]>;
  /**
   * Resolve all metadata available for one exact model. This query is
   * independent of the advisory catalog and does not validate request routing.
   * @param provider - one provider route owned by this adapter.
   * @param model - exact model id passed to {@link GenerateOptions.model}.
   * @param _signal - cancellation for this exact-model lookup; asynchronous
   *   implementations must settle promptly after it aborts.
   * @returns provider/model identity plus any context, call-default, and reasoning metadata.
   */
  resolveModel(
    provider: string,
    model: string,
    _signal?: AbortSignal,
  ): Promise<LlmResolvedModelInfo>;
  /**
   * Bind exact model metadata and the eventual request dispatch to one adapter generation.
   * Dynamic adapters override this so settings changes between preparation and
   * dispatch cannot combine one generation's capabilities with another's endpoint.
   * @param provider - registered provider route.
   * @param model - exact model id.
   * @param signal - cancellation for model resolution.
   * @returns model metadata and a one-generation stream entry point.
   */
  async prepareCall(provider: string, model: string, signal?: AbortSignal): Promise<PreparedAdapterCall>;
  /**
   * Stream one model call as raw chunks. The only required method.
   * @param options - the fully-assembled request; implementations must honor `options.signal`.
   * @returns the chunk stream, obeying the adapter contract documented on `StreamChunk`.
   */
  abstract stream(options: GenerateOptions): AsyncIterable<StreamChunk>;
}
```

`ContentBlockType` (the key set the `index`-correlated blocks carry) derives from [`ContentBlockMap`](#content-blocks-and-messages) above.

<!-- BEGIN GENERATED cordis-surface (gen-cordis-catalog.ts) — do not edit between markers -->

<a id="cordis-surface"></a>

## Cordis API

Generated from source by `scripts/gen-cordis-catalog.ts` (verified fresh by `pnpm run verify-cordis-catalog` in doc-sync; regenerate with `pnpm run gen-cordis-catalog`) — the language sides differ only in locale-specific paired document paths. Signature blocks use a `ts cordis-catalog` fence and keep the original source JSDoc; dispatch modes are defined in the [primer](../cordis-primer.md#dispatch-modes), and the framework-inherited `ctx` API lives in [cordis-api/inherited.md](../cordis-api/inherited.md).

<a id="ctxdeepseekllmapiextensions--deepseekllmapiextensionregistry"></a>

### `ctx.deepseekLlmApiExtensions` — `DeepSeekLlmApiExtensionRegistry`

Registry of independently owned top-level fields for official DeepSeek requests.

```ts cordis-catalog
/**
 * Register the sole provider of one top-level request field. Registration is effect-scoped.
 * @param field - declaration-merged field owned by the provider.
 * @param provider - request-time field preparation and optional acceptance behavior.
 * @returns disposer that releases the field.
 */
register<K extends keyof DeepSeekLlmApiExtensionMap>( field: K, provider: DeepSeekLlmApiExtensionProvider<DeepSeekLlmApiExtensionMap[K]>, ): () => Promise<void>

/**
 * Prepare every currently registered field from one immutable base request.
 * A provider whose preparation throws, or whose value cannot be cloned, is omitted
 * from this request; the first such failure per field is logged. Only cancellation rejects. Field values are cloned
 * and frozen; providers retain no mutable alias to the outgoing request.
 * @param request - exact serialized request facts before extension fields.
 * @returns detached fields and their idempotent joint acceptance transaction.
 */
async prepare(request: DeepSeekLlmApiExtensionRequest): Promise<PreparedDeepSeekLlmApiExtensions>
```

Source: [`packages/llm/deepseek-llm-api-extensions/src/index.ts`](../../packages/llm/deepseek-llm-api-extensions/src/index.ts)

<a id="ctxllm--llmruntime"></a>

### `ctx.llm` — `LlmRuntime`

The abstract `llm` service: an adapter registry plus a streaming model-call API, interceptable via the `llm/stream` waterfall.

```ts cordis-catalog
/**
 * The in-memory route-health view: every `provider/model` whose latest
 * failures still hold a cooldown, sorted by route. It is the status surface
 * a host artifact projects (the model-chains plugin publishes it as
 * `llm/route-health`); reading it performs no settings write.
 * @returns the frozen cooling entries, empty when every route is healthy.
 */
routeHealth(): readonly RouteHealthEntry[]

/**
 * Register an adapter for the given provider routes. Throws `LlmError` with code
 * `DUPLICATE_ADAPTER` if any provider already has an adapter (all-or-nothing).
 * Disposed with the fiber.
 * @param providers - every provider route this adapter should serve.
 * @param adapter - the adapter that streams calls for those providers.
 * @returns the disposer, carrying {@link AdapterRegistrationHandle.replace}.
 */
registerAdapter(providers: string[], adapter: LlmAdapter): AdapterRegistrationHandle

/**
 * Describe provider routes with a registered adapter.
 * @returns detached provider metadata in registration order.
 */
@Remote listProviders(): LlmProviderInfo[]

/**
 * Declare provider routes an adapter plugin can activate through
 * configuration. Registration is all-or-nothing: an empty list, invalid
 * entry, or a provider already declared by any registration throws
 * `LlmError` without registering the rest. Disposed with the fiber.
 * @param entries - every configurable provider this plugin owns.
 * @returns a handle that withdraws all of them, and can atomically replace them.
 */
registerConfigurableProviders(entries: readonly LlmConfigurableProvider[]): DirectoryRegistrationHandle

/**
 * List every declared configurable provider, registered or dormant.
 * @returns detached directory entries in declaration order.
 */
@Remote listConfigurableProviders(): LlmConfigurableProvider[]

/**
 * Offer to interrogate provider endpoints on behalf of the settings
 * namespace this plugin owns. The namespace is the key because that is what
 * a configuration surface already holds from the configurable-provider
 * directory, and because a provider being *added* has no route to name yet.
 * Disposed with the fiber.
 * @param settingsNs - the namespace whose profiles this discovery serves.
 * @param discover - interrogates one endpoint and must honor the supplied signal.
 * @returns the disposer that withdraws the offer.
 */
registerModelDiscovery( settingsNs: string, discover: ( request: LlmModelDiscoveryRequest, signal?: AbortSignal, ) => Promise<readonly LlmDiscoveredModel[]>, ): () => void

/**
 * Interrogate one provider endpoint for the models it advertises. The
 * request describes a draft, not a stored route, so nothing here reads or
 * writes settings or credentials — the caller owns both, and the reply is
 * candidate metadata a surface may offer for adoption.
 * @param settingsNs - namespace whose registered discovery serves this draft.
 * @param request - the endpoint, protocol, and one-shot credential to use.
 * @param signal - caller cancellation.
 * @returns the advertised models, deduplicated in endpoint order.
 */
async discoverModels( settingsNs: string, request: LlmModelDiscoveryRequest, signal?: AbortSignal, ): Promise<LlmDiscoveredModel[]>

/**
 * Register provider pool management operations on behalf of a settings namespace.
 * @param settingsNs - namespace whose pool this operations set manages.
 * @param ops - pool operations implementation.
 * @returns disposer.
 */
registerPoolOperations( settingsNs: string, ops: LlmPoolOperations, ): () => void

/**
 * Get pool identities status for a provider route.
 * @param settingsNs - provider settings namespace.
 * @param provider - provider route id.
 * @returns per-identity pool status rows.
 */
@Remote async poolStatus(settingsNs: string, provider: string): Promise<LlmPoolIdentityStatus[]>

/**
 * Reset cooldowns for one identity or all identities under a provider route.
 * @param settingsNs - provider settings namespace.
 * @param provider - provider route id.
 * @param identityId - optional identity to reset; omitted resets all.
 */
@Remote async poolResetCooldown(settingsNs: string, provider: string, identityId?: string): Promise<void>

/**
 * Test an individual identity in a provider route pool.
 * @param settingsNs - provider settings namespace.
 * @param provider - provider route id.
 * @param identityId - identity to probe.
 * @param apiKey - optional override credential for the probe.
 * @returns probe outcome with status, latency, and error detail.
 */
@Remote async poolTestIdentity( settingsNs: string, provider: string, identityId: string, apiKey?: string, ): Promise<{ ok: boolean; status?: number; latencyMs?: number; error?: string; modelsCount?: number }>

/**
 * Remote adapter for one draft provider interrogation.
 * @param settingsNs - namespace whose registered discovery serves this draft.
 * @param request - endpoint, protocol, and one-shot credential to use.
 * @param signal - caller cancellation supplied by the Remote carrier.
 * @returns advertised models in endpoint order.
 * @throws RemoteError with `llm/model-discovery-rejected` when discovery refuses or fails.
 */
@Remote('discoverModels') async remoteDiscoverModels( settingsNs: string, request: LlmModelDiscoveryRequest, signal: AbortSignal, ): Promise<LlmDiscoveredModel[]>

/**
 * Resolve the retry policy captured when one provider route was registered.
 * @param provider - registered provider route to inspect.
 * @returns the provider-owned policy, with normal defaults already resolved.
 */
providerRetryPolicy(provider: string): ResolvedRetryPolicy

/**
 * Resolve provider-side request-image pricing for one exact route, or
 * `undefined` when the provider is unregistered or declares none. Unknown
 * providers degrade to `undefined` rather than throwing because callers
 * price durable history whose route may no longer be mounted.
 * @param provider - provider route named by a request header.
 * @param model - exact model id named by the same header.
 * @returns the owning adapter's image pricing for the route, when declared.
 */
imageRequestPricing(provider: string, model: string): LlmImageRequestPricing | undefined

/**
 * Resolve the image projection for an exact registered model route.
 * @param provider - registered provider route.
 * @param model - exact model id.
 * @param image - normalized image reference.
 * @returns maximum dimensions and byte budgets used by the request serializer; readImageRequest returns the actual encoded dimensions.
 */
imageRequestTarget(provider: string, model: string, image: ImageAttachmentRef): ImageRequestTarget

/**
 * Resolve the exact route's explicit native-file policy, or `undefined` when
 * the provider is unregistered or does not enable native media. Unknown
 * providers degrade to `undefined`, mirroring image pricing for durable
 * history whose route may no longer be mounted.
 * @param provider - provider route named by a request header.
 * @param model - exact model id named by the same header.
 * @returns the owning adapter's descriptor, when declared.
 */
nativeFileInputs(provider: string, model: string): LlmNativeFileInputs | undefined

/**
 * Resolve the exact route's synchronous native-file request pricing.
 * @param provider - provider route named by a request header.
 * @param model - exact model id named by the same header.
 * @returns the owning adapter's descriptor, when declared.
 */
nativeFileRequestPricing(provider: string, model: string): LlmNativeFileInputs | undefined

/**
 * Resolve the exact text one durable file occurrence contributes to every
 * provider request in the current execution environment.
 * @param ref - durable verbatim file reference from model history.
 * @returns the same deterministic handle text used at adapter dispatch.
 */
fileRequestText(ref: FileAttachmentRef): string

/**
 * Discover models advertised by one registered provider. Catalog membership
 * does not constrain core routing. Catalog-driven entry points may restrict
 * selection and submission to the advertised models.
 * @param provider - registered provider route to inspect.
 * @returns detached model metadata in adapter-preferred order.
 */
async listModels(provider: string): Promise<LlmModelInfo[]>

/**
 * Resolve and validate all metadata from the adapter that owns one exact
 * route. The result is detached from adapter-owned objects; catalog
 * membership remains advisory and does not control request routing.
 * @param provider - registered provider route to inspect.
 * @param model - exact model id passed to the adapter.
 * @param signal - optional cancellation for adapter-owned asynchronous lookup.
 * @returns exact model identity plus available context and reasoning metadata.
 */
async resolveModelInfo( provider: string, model: string, signal?: AbortSignal, ): Promise<LlmResolvedModelInfo>

/**
 * The one effective context window every surface must read for one route.
 *
 * This resolves the exact model the same way a request does and then applies
 * the canonical rule in {@link effectiveWindowOf}: a `default`-source window
 * never binds on its own, and a separately disclosed input-only cap wins over
 * the combined window. Callers that already hold a
 * {@link LlmResolvedModelInfo} should use `effectiveWindowOf(info)` directly
 * to avoid a second adapter resolution.
 * @param provider - registered provider route to inspect.
 * @param model - exact model id passed to the adapter.
 * @param signal - optional cancellation for adapter-owned asynchronous lookup.
 * @returns the route's effective window, with provenance for diagnostics.
 */
async effectiveWindow( provider: string, model: string, signal?: AbortSignal, ): Promise<LlmEffectiveWindow>

/**
 * Validate a conversation call config against its exact model capability and
 * materialize adapter-configured defaults. Unsupported explicit efforts
 * reject before provider I/O; no clamping or aliasing is performed. This
 * standalone query does not bind a later dispatch; use {@link prepareCall}
 * when logging and streaming must share one adapter registration.
 * @param config - provider/model route and optional request controls.
 * @param signal - optional cancellation for adapter-owned capability lookup.
 * @returns a detached config only when a default must be materialized.
 */
async resolveCallConfig(config: LlmCallConfig, signal?: AbortSignal): Promise<LlmCallConfig>

/**
 * Resolve one call under its current adapter registration. The returned
 * one-shot handle keeps that registration across header logging and dispatch,
 * so HMR cannot combine one adapter's capability result with another adapter.
 * An optional synchronous callback selects concrete controls using captured
 * model metadata. Defaults and validation apply to its result. Callback
 * failures and cancellation reject preparation before dispatch.
 * @param config - provider/model route and optional concrete request controls.
 * @param signal - optional cancellation for adapter-owned capability lookup.
 * @param configure - pure control selection, called once before defaults and validation.
 * @returns a prepared config and its registration-bound stream entry point.
 */
async prepareCall( config: LlmCallConfig, signal?: AbortSignal, configure?: ConfigureCall, ): Promise<PreparedLlmCall>

/**
 * Shared ledger write for a classified route failure. Interactive chain
 * attempts, single-model requests, and background helpers all funnel here,
 * so one cooldown view is read and written by every caller. The classified
 * event (`llm/route-failure`) carries the category and absolute reset epoch
 * for quota/reset parking (W103 seam).
 * @param report - route, optional category/code, and reset facts.
 * @returns the resulting cooling entry, or undefined when unclassified.
 */
reportRouteFailure(report: RouteFailureReport): RouteHealthEntry | undefined

/**
 * Shared ledger write for a recovered route: clears its cooldown and run.
 * Background helpers call this after an answer so their success also lifts
 * an interactive cooldown.
 * @param provider - provider route id.
 * @param model - model id.
 */
reportRouteSuccess(provider: string, model: string): void

/**
 * Validation-capable chain call: walk an ordered (possibly synthetic) link
 * list through the shared runtime `chainLink` attempt executor with the
 * chain deadlines and the shared route-health ledger, collect each member's
 * full text, and hand it to the caller's validator. A reply rejected after
 * commit is recorded as an `invalid` route failure and the runtime moves on
 * to the next member; the local repair callback may re-ask the same member
 * (default one repair) before it is marked invalid.
 * @param options - base request; `chainDeadlines` carries the per-member budget.
 * @param validate - caller-owned validation over the collected text/finish kind.
 * @param config - synthetic link list, chain id, and local repair callback.
 * @returns the accepted reply or a failure listing every tried member.
 */
async callValidated( options: GenerateOptions, validate: (text: string, finishKind: string) => LlmCallValidationResult | Promise<LlmCallValidationResult>, config: LlmValidatedCallOptions = {}, ): Promise<LlmValidatedCallResult>

/**
 * Stream one model call as raw chunks (token-level deltas). Replay state is
 * retained only when the same adapter instance owns its historical provider
 * and the target provider. Final adapter selection remains fixed through
 * asynchronous exact-model resolution and dispatch. Adapter selection,
 * dispatch, and iteration failures become terminal `error` or `aborted`
 * finish chunks; middleware, nested-call, cleanup, and consumer failures
 * remain thrown.
 * @param options - the full request; `options.provider` selects the adapter.
 * @returns the chunk stream, possibly wrapped by `llm/stream` listeners.
 */
stream(options: GenerateOptions): AsyncIterable<StreamChunk>
```

Types: [FileAttachmentRef](attachment.md) · [ImageAttachmentRef](attachment.md) · [ImageRequestTarget](attachment.md)

Source: [`packages/llm/llm/src/index.ts`](../../packages/llm/llm/src/index.ts)

<a id="ctxllmshared--sharedmodelbroker"></a>

### `ctx.llmShared` — `SharedModelBroker`

Owner-side shared model broker.

```ts cordis-catalog
/**
 * Stored model permissions. Throws when the permission file is damaged.
 * @returns detached permissions.
 */
listPermissions(): readonly ModelPermission[]

/**
 * Create or update one model permission.
 * @param input - grant, stick, machine, provider, model, and optional daily token limit.
 * @returns the stored permission.
 */
async setPermission(input: SetModelPermissionInput): Promise<ModelPermission>

/**
 * Remove one model permission and stop its running requests.
 * @param id - permission id.
 * @returns true when a permission was removed.
 */
async removePermission(id: string): Promise<boolean>

/**
 * Models the owner device can offer to a screen. Models received from
 * another device are excluded.
 * @param only - read just this provider.
 * @returns plain model metadata.
 */
async listOfferableModels(only?: string): Promise<readonly OfferableModel[]>

/**
 * Safe owner-side sharing status. Never includes the password hash or a resume key.
 * @returns password state, configuration, resolved models, locked sticks, and leases.
 */
async sharingStatus(): Promise<SharingStatusView>

/**
 * Set or replace the sharing password and end every lease.
 * @param password - new password, at least 8 characters.
 * @returns the new safe status.
 */
async setSharingPassword(password: string): Promise<SharingStatusView>

/**
 * Remove the sharing password and end every lease.
 * @returns the new safe status.
 */
async removeSharingPassword(): Promise<SharingStatusView>

/**
 * Change the data-driven default shared model.
 * @param selector - family, exact model, or none.
 * @returns the new safe status.
 */
async setSharingDefault(selector: SharingDefaultSelector): Promise<SharingStatusView>

/**
 * Replace the explicit shared-model list.
 * @param models - provider/model pairs.
 * @returns the new safe status.
 */
async setSharedModels(models: readonly SharedModelRef[]): Promise<SharingStatusView>

/**
 * Unlock sharing for one stick after five wrong tries.
 * @param stickId - stick device id.
 * @returns the new safe status.
 */
async unlockStickSharing(stickId: string): Promise<SharingStatusView>
```

Source: [`packages/llm/llm-shared/src/owner.ts`](../../packages/llm/llm-shared/src/owner.ts)

<a id="ctxllmsharedremote--sharedmodelremoteservice"></a>

### `ctx.llmSharedRemote` — `SharedModelRemoteService`

Host service exposing the owner-side model permission surface.

```ts cordis-catalog
/**
 * List stored model permissions. Throws a typed error when the file is damaged.
 * @returns safe permission views.
 */
@Remote listPermissions(): Promise<readonly ModelPermissionView[]>

/**
 * List models the owner device can permit for an approved PC.
 * @returns safe model views without provider configuration.
 */
@Remote async listOfferableModels(): Promise<readonly OfferableModelView[]>

/**
 * Permit one model for an approved PC.
 * @param request - grant, provider, model, and optional daily token limit.
 * @returns the stored permission view.
 */
@Remote async setPermission(request: SetModelPermissionRequest): Promise<ModelPermissionView>

/**
 * Remove one model permission.
 * @param id - permission id.
 * @returns true when a permission was removed.
 */
@Remote async removePermission(id: string): Promise<boolean>

/**
 * Read the safe sharing status: password set, default selector, shared
 * models, locked sticks, and active leases. Never returns the password hash
 * or a resume key.
 * @returns the safe sharing status.
 */
@Remote async getSharingStatus(): Promise<SharingStatusView>

/**
 * Set or replace the sharing password. Ends every active lease.
 * @param password - new password, at least 8 characters.
 * @returns the new safe status.
 */
@Remote async setSharingPassword(password: string): Promise<SharingStatusView>

/**
 * Remove the sharing password. Ends every active lease.
 * @returns the new safe status.
 */
@Remote async removeSharingPassword(): Promise<SharingStatusView>

/**
 * Change the data-driven default shared model.
 * @param selector - family, exact model, or none.
 * @returns the new safe status.
 */
@Remote async setSharingDefault(selector: SharingDefaultSelectorView): Promise<SharingStatusView>

/**
 * Replace the explicit shared-model list.
 * @param models - provider/model pairs.
 * @returns the new safe status.
 */
@Remote async setSharedModels(models: readonly SharedModelRefView[]): Promise<SharingStatusView>

/**
 * Unlock sharing for one stick after five wrong tries.
 * @param stickId - stick device id.
 * @returns the new safe status.
 */
@Remote async unlockStickSharing(stickId: string): Promise<SharingStatusView>
```

Source: [`packages/llm/llm-shared/src/remote-service.ts`](../../packages/llm/llm-shared/src/remote-service.ts)

<a id="ctxllmsharedstick--sharedmodelstickremoteservice"></a>

### `ctx.llmSharedStick` — `SharedModelStickRemoteService`

Host service exposing the stick-side sharing surface.

```ts cordis-catalog
/**
 * Read the current sharing state.
 * @returns the safe stick-side sharing state.
 */
@Remote async state(): Promise<SharingStickStateView>

/**
 * Read the sharing state from the owner device.
 * @returns the new safe stick-side sharing state.
 */
@Remote async refresh(): Promise<SharingStickStateView>

/**
 * Sign in with the sharing password.
 * @param password - sharing password.
 * @returns the new safe stick-side sharing state.
 */
@Remote async signIn(password: string): Promise<SharingStickStateView>

/**
 * End the active sharing lease from the stick page or terminal UI.
 * @returns the new safe stick-side sharing state.
 */
@Remote async endSharingLease(): Promise<SharingStickStateView>

/**
 * End the sharing lease synchronously for the launcher's finish and removal
 * path. Safe without a link.
 * @param reason - why the lease ended.
 */
endLease(reason: string): void

/**
 * Report whether an agent turn is running on the stick.
 * @param running - true while an agent turn is running.
 */
setTaskRunning(running: boolean): void
```

Source: [`packages/llm/llm-shared/src/stick-remote-service.ts`](../../packages/llm/llm-shared/src/stick-remote-service.ts)

<a id="llm-events"></a>

### `llm/*` events

<a id="llmadapters-updated--emit"></a>

#### `llm/adapters-updated` — emit

The provider topology changed: an adapter registered or unregistered routes, or the configurable-provider directory gained or lost entries. This payload-free registry notification fires at each commit point (including registration disposal); consumers re-read `listProviders()`, `listModels()`, or `listConfigurableProviders()` for the new state. Observer failures are contained and cannot veto the registry mutation.

```ts cordis-catalog
/**
 * The provider topology changed: an adapter registered or unregistered
 * routes, or the configurable-provider directory gained or lost entries.
 * This payload-free registry notification fires at each commit point
 * (including registration disposal); consumers re-read `listProviders()`,
 * `listModels()`, or `listConfigurableProviders()` for the new state.
 * Observer failures are contained and cannot veto the registry mutation.
 * @mode emit
 */
'llm/adapters-updated'(): void
```

Source: [`packages/llm/llm/src/types.ts`](../../packages/llm/llm/src/types.ts)

<a id="llmmodels-updated--emit"></a>

#### `llm/models-updated` — emit

A provider's advertised models or display metadata changed; consumers reload `listModels()`.

```ts cordis-catalog
/**
 * A provider's advertised models or display metadata changed; consumers reload `listModels()`.
 * @mode emit
 * @param provider - route whose model catalog changed.
 */
'llm/models-updated'(provider: string): void
```

Source: [`packages/llm/llm/src/types.ts`](../../packages/llm/llm/src/types.ts)

<a id="llmroute-failure--emit"></a>

#### `llm/route-failure` — emit

One classified route failure was written to the shared ledger. Consumed by quota/reset parking: `category` names the failure class and `resetAt` carries the absolute epoch (ms) when the cooldown ends, when known. Listener failures are contained and never change the request outcome.

```ts cordis-catalog
/**
 * One classified route failure was written to the shared ledger. Consumed
 * by quota/reset parking: `category` names the failure class and `resetAt`
 * carries the absolute epoch (ms) when the cooldown ends, when known.
 * Listener failures are contained and never change the request outcome.
 * @mode emit
 * @param event - the classified failure facts and optional absolute reset epoch.
 */
'llm/route-failure'(event: LlmRouteFailureEvent): void
```

Source: [`packages/llm/llm/src/types.ts`](../../packages/llm/llm/src/types.ts)

<a id="llmroute-health-updated--emit"></a>

#### `llm/route-health-updated` — emit

The in-memory route-health view moved: a `provider/model` cooled down, a consecutive run grew, or a successful attempt cleared the route. The view is process-local and never persisted, so this notification exists only for status projections; consumers re-read `ctx.llm.routeHealth()`. A listener failure is contained and cannot change a request's outcome.

```ts cordis-catalog
/**
 * The in-memory route-health view moved: a `provider/model` cooled down, a
 * consecutive run grew, or a successful attempt cleared the route. The
 * view is process-local and never persisted, so this notification exists
 * only for status projections; consumers re-read `ctx.llm.routeHealth()`.
 * A listener failure is contained and cannot change a request's outcome.
 * @mode emit
 */
'llm/route-health-updated'(): void
```

Source: [`packages/llm/llm/src/types.ts`](../../packages/llm/llm/src/types.ts)

<a id="llmstream--waterfall"></a>

#### `llm/stream` — waterfall

Waterfall around every streaming model call (retry, replay, routing). Bound to the LlmRuntime; call `next()` to reach the resolved adapter's stream, or yield your own chunks to short-circuit.

```ts cordis-catalog
/**
 * Waterfall around every streaming model call (retry, replay, routing).
 * Bound to the {@link LlmRuntime}; call `next()` to reach the resolved
 * adapter's stream, or yield your own chunks to short-circuit.
 * @param options - the full request. A LOOP-built request carries the
 *   process-local {@link markAgentLoopRequest} identity and arrives deep-frozen
 *   (mutation throws): its content is a pure function of the session log (the
 *   reconstructability Agent Note), so listeners read it, never rewrite it.
 *   Hand-built calls do not carry that marker; callers own their request
 *   inputs and must keep them unchanged until the stream settles.
 * @mode waterfall
 */
'llm/stream'(this: LlmRuntime, options: GenerateOptions, next: () => AsyncIterable<StreamChunk>): AsyncIterable<StreamChunk>
```

Source: [`packages/llm/llm/src/index.ts`](../../packages/llm/llm/src/index.ts)

<a id="llm-pi-ai-events"></a>

### `llm-pi-ai/*` events

<a id="llm-pi-airequest-headers--waterfall"></a>

#### `llm-pi-ai/request-headers` — waterfall

Prepare headers for one pi-ai inference call, excluding model discovery. Listeners run synchronously and must call next(); they may edit only the request-owned headers and must not retain them. Throws fail the call with REQUEST_HEADERS before inference I/O. Harness attribution wins afterward. Non-TypeError messages are user-visible and must exclude secrets. TypeError details and non-Error values are replaced with safe guidance.

```ts cordis-catalog
/**
 * Prepare headers for one pi-ai inference call, excluding model discovery.
 * Listeners run synchronously and must call next(); they may edit only the
 * request-owned headers and must not retain them. Throws fail the call with
 * REQUEST_HEADERS before inference I/O. Harness attribution wins afterward.
 * Non-TypeError messages are user-visible and must exclude secrets. TypeError
 * details and non-Error values are replaced with safe guidance.
 * @mode waterfall
 * @param request - immutable routing metadata from the exact prepared call.
 * @param headers - fresh profile headers, shared only within this dispatch.
 * @param next - continue header preparation through the remaining listeners.
 * @returns headers passed to pi-ai after Harness attribution is applied.
 */
'llm-pi-ai/request-headers'(request: PiAiRequestHeaderContext, headers: Headers, next: () => Headers): Headers
```

Source: [`packages/llm/llm-pi-ai/src/index.ts`](../../packages/llm/llm-pi-ai/src/index.ts)

<a id="llm-shared-events"></a>

### `llm-shared/*` events

<a id="llm-sharedchanged--emit"></a>

#### `llm-shared/changed` — emit

Shared model permissions changed. The payload carries no provider keys or addresses.

```ts cordis-catalog
/**
 * Shared model permissions changed. The payload carries no provider keys or addresses.
 * @param event - the change.
 * @mode emit
 */
'llm-shared/changed'(event: SharedModelEventView): void
```

Source: [`packages/api/remotes/src/types.ts`](../../packages/api/remotes/src/types.ts)

<a id="llm-sharedchanged--emit"></a>

#### `llm-shared/changed` — emit

Shared model permissions changed.

```ts cordis-catalog
/**
 * Shared model permissions changed.
 * @param event - the change.
 * @mode emit
 */
'llm-shared/changed'(event: SharedModelEventView): void
```

Source: [`packages/llm/llm-shared/src/remote-types.ts`](../../packages/llm/llm-shared/src/remote-types.ts)
<!-- END GENERATED cordis-surface -->
