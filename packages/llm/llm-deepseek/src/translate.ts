/** Translate Messages events while preserving block order and cumulative usage. */

import { brandString } from '@deepseek-ai/dsh-brand'
import { STREAM_CLOSED_CODE, LlmError, POLICY_REFUSAL_CODE, type ToolCallId } from '@deepseek-ai/dsh-llm'
import type { ContentBlock, FinishReason, LlmFailure, StreamChunk, TokenUsage } from '@deepseek-ai/dsh-llm'
import { object, replayState } from './replay.ts'
import type { ReplayBlock } from './replay.ts'
import { providerError, providerRefusal } from './transport.ts'

interface Block {
  index: number
  content: Extract<ContentBlock, { type: ReplayBlock['type'] }>
  replay: ReplayBlock
  closed: boolean
  json: string
}

/** Decode a required string from provider JSON.
 * @param value - provider field.
 * @returns the validated string.
 */
export function string(value: unknown): string {
  if (typeof value !== 'string') throw new LlmError('DeepSeek Messages expected a string field', 'MALFORMED_RESPONSE')
  return value
}

function malformed(detail: string): never {
  throw new LlmError(`DeepSeek Messages stream: ${detail}`, 'MALFORMED_RESPONSE')
}

function indexOf(event: Record<string, unknown>): number {
  if (!Number.isSafeInteger(event.index) || (event.index as number) < 0) return malformed('invalid block index')
  return event.index as number
}

function updateUsage(usage: Partial<TokenUsage>, raw: unknown): void {
  const fields = object(raw)
  const keys = { input_tokens: 'inputTokens', output_tokens: 'outputTokens', cache_read_input_tokens: 'cacheReadTokens', cache_creation_input_tokens: 'cacheWriteTokens' } as const
  for (const [wire, local] of Object.entries(keys)) {
    const value = fields[wire]
    if (value === undefined) continue
    if (!Number.isSafeInteger(value) || (value as number) < 0) return malformed(`invalid ${wire}`)
    usage[local] = value as number
  }
}

/** Read one optional JSON object without treating arrays as records. */
function recordOf(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

/** Absorb usage reported by the event or its message/error envelope. */
function absorbUsage(usage: Partial<TokenUsage>, event: Record<string, unknown>): void {
  if (event.usage !== undefined) updateUsage(usage, event.usage)
  const message = recordOf(event.message)
  if (message?.usage !== undefined) updateUsage(usage, message.usage)
  const error = recordOf(event.error)
  if (error?.usage !== undefined) updateUsage(usage, error.usage)
}

/** Complete the reported usage and emit it as the protocol's one usage chunk. */
function usageChunk(usage: Partial<TokenUsage>): StreamChunk {
  const { inputTokens = 0, outputTokens = 0 } = usage
  const totalTokens = inputTokens + outputTokens + (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0)
  return { type: 'usage', usage: { ...usage, inputTokens, outputTokens, totalTokens } }
}

/** Build the terminal refusal chunk for structured provider evidence. */
function refusalFinish(evidence: { readonly reason: string; readonly explanation?: string }): StreamChunk {
  const failure: LlmFailure = {
    message: evidence.explanation ?? `DeepSeek Messages refused the request (${evidence.reason})`,
    code: POLICY_REFUSAL_CODE,
  }
  return { type: 'finish', reason: { kind: 'error', failure } }
}

/** Map an upstream `refusal` stop's details onto the field-agnostic refusal evidence. */
function refusalEvidence(details: unknown): { readonly reason: string; readonly explanation?: string } {
  const explanation = typeof details === 'object' && details !== null && 'explanation' in details ? details.explanation : undefined
  return {
    reason: 'content safety review',
    ...typeof explanation === 'string' && explanation.length > 0 ? { explanation } : {},
  }
}

function startBlock(event: Record<string, unknown>, index: number): Block {
  const native = object(event.content_block)
  let content: Block['content']
  let replay: ReplayBlock
  switch (native.type) {
    case 'text': content = { type: 'text', text: string(native.text) }; replay = { type: 'text' }; break
    case 'thinking':
      content = { type: 'reasoning', text: string(native.thinking) }
      replay = { type: 'reasoning', ...native.signature === undefined ? {} : { signature: string(native.signature) } }
      break
    case 'tool_use':
      content = { type: 'tool-call', id: brandString<ToolCallId>(string(native.id)), name: string(native.name), arguments: JSON.stringify(object(native.input)) }
      if (!content.id || !content.name) return malformed('empty tool identity')
      replay = { type: 'tool-call' }
      break
    default: throw new LlmError(`DeepSeek Messages does not support response block ${String(native.type)}`, 'UNSUPPORTED_CONTENT')
  }
  return { index, content, replay, closed: false, json: '' }
}

function deltaChunk(block: Block, raw: unknown): StreamChunk | undefined {
  const delta = object(raw)
  const content = block.content
  if (delta.type === 'text_delta' && content.type === 'text') {
    const text = string(delta.text)
    content.text += text
    return { type: 'text-delta', index: block.index, text }
  }
  if (delta.type === 'thinking_delta' && content.type === 'reasoning') {
    const text = string(delta.thinking)
    content.text += text
    return { type: 'reasoning-delta', index: block.index, text }
  }
  if (delta.type === 'signature_delta' && content.type === 'reasoning') {
    block.replay.signature = (block.replay.signature ?? '') + string(delta.signature)
    return undefined
  }
  if (delta.type === 'input_json_delta' && content.type === 'tool-call') {
    const argumentsDelta = string(delta.partial_json)
    block.json += argumentsDelta
    return { type: 'tool-call-delta', index: block.index, id: content.id, argumentsDelta }
  }
  return malformed(`unsupported delta ${String(delta.type)} for ${content.type}`)
}

function stopReason(raw: unknown): FinishReason {
  switch (raw) {
    case 'end_turn': case 'stop_sequence': return { kind: 'stop' }
    case 'tool_use': return { kind: 'tool-calls' }
    case 'max_tokens': return { kind: 'max-tokens' }
    default: return malformed(`unsupported stop reason ${String(raw)}`)
  }
}

/** Translate decoded SSE data into the Harness stream protocol.
 * @param events - framed, decoded provider events in arrival order.
 * @param model - requested model id stored in durable replay state.
 * @param cancellation - caller or consumer cancellation, excluding transport deadlines.
 * @returns blocks and one final usage sample before settlement. If EOF or a
 * transport failure interrupts the stream, emit a sample only when known, then
 * throw the original failure. Cancellation does not emit an interruption sample.
 */
export async function* translate(
  events: AsyncIterable<Record<string, unknown>>, model: string, cancellation?: AbortSignal,
): AsyncGenerator<StreamChunk> {
  const blocks = new Map<number, Block>()
  const usage: Partial<TokenUsage> = {}
  let usageEmitted = false
  const finalUsage = (reported = usage): StreamChunk => {
    usageEmitted = true
    return usageChunk(reported)
  }
  let started = false
  let reason: FinishReason | undefined
  let refusal: { readonly reason: string; readonly explanation?: string } | undefined
  try {
    for await (const event of events) {
      if (event.type === 'error') {
        const failure = providerError(event, undefined)
        let reported = { ...usage }
        try { absorbUsage(reported, event) } catch (error) {
          // Invalid usage on a non-refusal error must not replace the provider's failure code.
          if (failure.code === POLICY_REFUSAL_CODE || !(error instanceof LlmError) || error.code !== 'MALFORMED_RESPONSE') throw error
          reported = usage
        }
        yield finalUsage(reported)
        if (failure.code !== POLICY_REFUSAL_CODE) throw failure
        yield { type: 'finish', reason: { kind: 'error', failure: failure.failure } }
        return
      }
      // Structured refusal evidence is terminal before any stop-reason mapping.
      // The translator owns this chunk so accumulated provider usage survives.
      const structuredRefusal = providerRefusal(event)
      if (structuredRefusal !== undefined) {
        absorbUsage(usage, event)
        yield finalUsage()
        yield refusalFinish(structuredRefusal)
        return
      }
      if (event.type === 'message_start') {
        if (started) return malformed('duplicate message_start')
        updateUsage(usage, object(event.message).usage)
        started = true
        continue
      }
      if (!['content_block_start', 'content_block_delta', 'content_block_stop', 'message_delta', 'message_stop'].includes(String(event.type))) {
        // Anthropic permits additional event types; content-bearing events remain validated below.
        continue
      }
      if (!started) return malformed('event precedes message_start')
      if (event.type === 'content_block_start') {
        const wireIndex = indexOf(event)
        if (blocks.has(wireIndex) || reason !== undefined) return malformed('block starts after settlement or repeats an index')
        const block = startBlock(event, blocks.size)
        blocks.set(wireIndex, block)
        yield { type: 'block-start', index: block.index, blockType: block.content.type }
        if (block.content.type === 'text' || block.content.type === 'reasoning') {
          if (block.content.text) yield { type: block.content.type === 'text' ? 'text-delta' : 'reasoning-delta', index: block.index, text: block.content.text }
        } else {
          yield { type: 'tool-call-delta', index: block.index, id: block.content.id, name: block.content.name, argumentsDelta: '' }
        }
      } else if (event.type === 'content_block_delta' || event.type === 'content_block_stop') {
        const block = blocks.get(indexOf(event))
        if (block === undefined || block.closed) return malformed('delta/stop without an open block')
        if (event.type === 'content_block_delta') {
          const chunk = deltaChunk(block, event.delta)
          if (chunk !== undefined) yield chunk
        } else {
          block.closed = true
          if (block.content.type === 'tool-call' && block.json.length > 0) block.content.arguments = block.json
          yield { type: 'block-end', index: block.index, block: { ...block.content } }
        }
      } else if (event.type === 'message_delta') {
        const delta = object(event.delta)
        if (delta.stop_reason === 'refusal') refusal = refusalEvidence(delta.stop_details)
        else if (delta.stop_reason != null) reason = stopReason(delta.stop_reason)
        if (event.usage !== undefined) updateUsage(usage, event.usage)
      } else {
        // A `refusal` stop is Enpoi's terminal policy refusal: report the billed
        // usage, then settle with the refusal finish instead of a new retry.
        if (refusal !== undefined) {
          yield finalUsage()
          yield refusalFinish(refusal)
          return
        }
        if (reason === undefined || [...blocks.values()].some(block => !block.closed)) return malformed('message_stop without settled blocks and stop reason')
        // A completed response must carry something a consumer can retain:
        // non-empty text or a tool call. Reasoning and usage do not count, so an
        // empty text block or a thinking-only reply is EMPTY_RESPONSE. Tool-call
        // and text-only steps remain successful. A length-capped step keeps its
        // truncation result, which the loop already handles.
        const hasAnswer = [...blocks.values()].some(({ content }) =>
          content.type === 'tool-call' || (content.type === 'text' && content.text.length > 0))
        if (reason.kind === 'stop' && !hasAnswer) {
          throw new LlmError('DeepSeek Messages returned no content', 'EMPTY_RESPONSE')
        }
        // Truncated tool JSON is retained in the stream, then pruned by the shared assembler.
        if (reason.kind !== 'max-tokens') {
          for (const { content } of blocks.values()) {
            if (content.type !== 'tool-call') continue
            let parsed: unknown
            try { parsed = JSON.parse(content.arguments) } catch (_invalidProviderToolJson) { return malformed('tool input is invalid JSON') }
            object(parsed)
          }
        }
        yield finalUsage()
        yield { type: 'finish', reason, replayState: replayState(model, [...blocks.values()].map(block => block.replay)) }
        return
      }
    }
    throw new LlmError('DeepSeek Messages stream ended before message_stop', STREAM_CLOSED_CODE)
  } catch (error) {
    // The adapter classifies raw response-body rejections as transport failures or timeouts.
    const interrupted = !(error instanceof LlmError) || error.code === STREAM_CLOSED_CODE
    if (!usageEmitted && interrupted && !cancellation?.aborted && Object.keys(usage).length > 0) yield finalUsage()
    throw error
  }
}
