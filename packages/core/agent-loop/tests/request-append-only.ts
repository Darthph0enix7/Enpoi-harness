/**
 * Prompt-cache prefix assertion utility for agent-loop harnesses.
 *
 * Providers cache a request's system + tools + messages prefix. Within one
 * compaction epoch every later request must be a byte-identical extension of
 * the previous one (same system, the previous `tools[]` as a prefix, the
 * previous messages as a prefix). A compaction/fold is the only allowed break:
 * it replaces history at a cut, so the cache must be rebuilt from there.
 *
 * The harness records every `GenerateOptions` the mock adapter receives and
 * this module compares consecutive serialized requests.
 *
 * @module
 */

import type { GenerateOptions } from '@deepseek-ai/dsh-llm'

/** The model-visible, cache-relevant part of one request. */
export interface SerializedRequest {
  readonly system: string | undefined
  readonly tools: readonly unknown[]
  readonly messages: readonly unknown[]
}

/** Detached snapshot of a request; safe to hold after the session mutates. */
export function serializeRequest(options: GenerateOptions): SerializedRequest {
  return {
    system: options.system,
    tools: JSON.parse(JSON.stringify(options.tools ?? [])) as unknown[],
    messages: JSON.parse(JSON.stringify(options.messages)) as unknown[],
  }
}

function isPrefix(previous: readonly unknown[], next: readonly unknown[]): boolean {
  if (next.length < previous.length) return false
  for (let index = 0; index < previous.length; index += 1) {
    if (JSON.stringify(previous[index]) !== JSON.stringify(next[index])) return false
  }
  return true
}

/** Whether `next` extends `previous` byte-for-byte (system, tools, messages). */
export function isAppendExtension(previous: SerializedRequest, next: SerializedRequest): boolean {
  if (previous.system !== next.system) return false
  // `tools[]` may grow but the prior schemas must keep their exact positions.
  if (!isPrefix(previous.tools, next.tools)) return false
  return isPrefix(previous.messages, next.messages)
}

/**
 * Indices of requests that are NOT append extensions of their predecessor.
 * `requests[0]` is never a break (nothing precedes it).
 * @param requests - serialized requests in model-call order.
 */
export function findCacheBreaks(requests: readonly SerializedRequest[]): number[] {
  const breaks: number[] = []
  for (let index = 1; index < requests.length; index += 1) {
    if (!isAppendExtension(requests[index - 1]!, requests[index]!)) breaks.push(index)
  }
  return breaks
}

/** Tool names in a serialized request. */
export function toolNames(request: SerializedRequest): string[] {
  return request.tools.map(tool => (tool as { name?: unknown }).name).filter((name): name is string => typeof name === 'string')
}
