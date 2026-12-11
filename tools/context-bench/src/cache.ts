/** Provider-neutral append-only cache simulation over reconstructed requests. */

import type { CacheBreak, CacheBreakCause, ReplayRequest } from './types.ts'

export interface CacheSimulation {
  sharedTokens: number
  requestTokens: number
  share: number
  pairedRequests: number
  breaks: Record<CacheBreakCause, number>
  breakDetails: CacheBreak[]
}

function emptyBreaks(): Record<CacheBreakCause, number> {
  return {
    compaction: 0,
    'checkpoint replace': 0,
    'tool schema change': 0,
    'system section change': 0,
    other: 0,
  }
}

/** Longest common prefix over serialized parts, priced in part tokens. */
export function commonPrefixTokens(
  previous: readonly { key: string; tokens: number }[],
  current: readonly { key: string; tokens: number }[],
): { tokens: number; divergedAt: number | undefined } {
  const limit = Math.min(previous.length, current.length)
  let tokens = 0
  for (let index = 0; index < limit; index += 1) {
    if (previous[index]!.key !== current[index]!.key) {
      return { tokens, divergedAt: index }
    }
    tokens += current[index]!.tokens
  }
  return { tokens, divergedAt: previous.length > limit ? limit : undefined }
}

interface AttributionFacts {
  readonly compaction: boolean
  readonly checkpointReplace: boolean
  readonly toolsChanged: boolean
  readonly systemChanged: boolean
  readonly surfaceReplace: boolean
}

/** Describe the events between two requests for break attribution. */
export function attributionFacts(
  previous: ReplayRequest,
  current: ReplayRequest,
  eventsBetween: readonly { type: string; data?: { source?: { kind?: string } } }[],
): AttributionFacts {
  const previousSystem = previous.parts.filter(part => part.kind === 'system').map(part => part.key).join('\u0000')
  const currentSystem = current.parts.filter(part => part.kind === 'system').map(part => part.key).join('\u0000')
  const previousTools = previous.parts.find(part => part.kind === 'tools')?.key
  const currentTools = current.parts.find(part => part.kind === 'tools')?.key
  return {
    compaction: eventsBetween.some(event => event.type === 'compaction/summary' || event.type === 'compaction/prune'),
    checkpointReplace: eventsBetween.some(event => (
      event.type === 'user/message' && event.data?.source?.kind === 'compact-checkpoint'
    )),
    toolsChanged: previousTools !== currentTools,
    systemChanged: previousSystem !== currentSystem,
    surfaceReplace: false,
  }
}

/** Attribute one detected prefix break using the strongest detectable cause. */
export function attributeBreak(facts: AttributionFacts): CacheBreakCause {
  if (facts.compaction) return 'compaction'
  if (facts.checkpointReplace) return 'checkpoint replace'
  if (facts.toolsChanged) return 'tool schema change'
  if (facts.systemChanged) return 'system section change'
  return 'other'
}

/**
 * Simulate an append-only provider cache across consecutive requests. Each
 * pair's reusable prefix is the longest common serialized prefix; a break is
 * any pair whose previous request is not a strict prefix of the current one.
 */
export function simulateCache(
  requests: readonly ReplayRequest[],
): CacheSimulation {
  const breaks = emptyBreaks()
  const breakDetails: CacheBreak[] = []
  let sharedTokens = 0
  let requestTokens = 0
  let pairedRequests = 0
  for (let index = 1; index < requests.length; index += 1) {
    const previous = requests[index - 1]!
    const current = requests[index]!
    const { tokens, divergedAt } = commonPrefixTokens(previous.parts, current.parts)
    sharedTokens += tokens
    requestTokens += current.tokens
    pairedRequests += 1
    if (divergedAt === undefined) continue
    const between = current.sincePrevious.map(event => ({
      type: event.type,
      ...event.sourceKind === undefined ? {} : { data: { source: { kind: event.sourceKind } } },
    }))
    const cause = attributeBreak(attributionFacts(previous, current, between))
    breaks[cause] += 1
    breakDetails.push({
      requestIndex: current.index,
      commonTokens: tokens,
      requestTokens: current.tokens,
      cause,
    })
  }
  return {
    sharedTokens,
    requestTokens,
    share: requestTokens === 0 ? 0 : sharedTokens / requestTokens,
    pairedRequests,
    breaks,
    breakDetails,
  }
}
