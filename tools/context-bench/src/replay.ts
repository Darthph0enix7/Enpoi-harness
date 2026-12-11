/**
 * Memory-bounded reconstruction of the legacy model-visible request surface.
 *
 * The full session fold validates cross-event references, which requires the
 * whole log in memory. A corpus can contain an 80k-event session, so the bench
 * streams events and keeps only the active surface nodes plus the single event
 * being folded. `deriveEventMessage` is the canonical projection; replacement
 * spans are applied positionally exactly as `surfaceOp` defines them.
 */

import { deriveEventMessage } from '@deepseek-ai/dsh-session/surface'
import type { Message } from '@deepseek-ai/dsh-llm'
import { estimateMessage, estimateToolsTokens } from '@deepseek-ai/dsh-token-meter/estimate'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import type { ReplayRequest, RequestPart } from './types.ts'

/** Compact event descriptor retained between two requests for break attribution. */
export interface EventSummary {
  type: string
  sourceKind?: string
}

function systemText(message: Message): string {
  return message.content
    .map(block => block.type === 'text' ? block.text : JSON.stringify(block))
    .join('\n\n')
}

function messageKey(message: Message): string {
  return message.role === 'system'
    ? `system:${systemText(message)}`
    : `message:${message.role}:${JSON.stringify(message.content)}`
}

interface HeaderState {
  tools: readonly unknown[]
  route: { provider: string; model: string }
}

interface ActiveNode {
  seq: number
  part?: RequestPart
}

function toolPart(header: HeaderState | undefined): RequestPart | undefined {
  if (header === undefined) return undefined
  return {
    kind: 'tools',
    key: `tools:${JSON.stringify(header.tools)}`,
    tokens: estimateToolsTokens({ config: header.route, tools: header.tools } as never),
  }
}

/** Whether one event contributes a model-visible surface node. */
function isSurfaceEvent(event: SessionEvent): boolean {
  return event.type === 'system/message'
    || event.type === 'developer/message'
    || event.type === 'user/message'
    || event.type === 'assistant/message'
    || event.type === 'tool/result'
}

/** Build one active node's serialized part from its derived message. */
function nodePart(seq: number, message: Message | null): ActiveNode {
  if (message === null) return { seq }
  return {
    seq,
    part: {
      kind: message.role === 'system' ? 'system' : 'message',
      key: messageKey(message),
      tokens: estimateMessage(message),
      seq,
    },
  }
}

/** Apply one surface replacement positionally; return the replacement insert index. */
function replaceRange(
  nodes: ActiveNode[],
  event: SessionEvent,
  shadowed: Map<number, ActiveNode>,
): number | undefined {
  const op = event.surfaceOp
  if (op === undefined || op === 'append') return undefined
  const start = nodes.findIndex(node => node.seq === op.startSeq)
  const end = nodes.findIndex(node => node.seq === op.endSeq)
  if (start === -1 || end === -1 || start > end) {
    throw new Error(`surface replace targets a missing range at seq ${event.seq}`)
  }
  const removed = nodes.splice(start, end - start + 1)
  for (const node of removed) shadowed.set(node.seq, node)
  return start
}

/**
 * Apply a `revert/branch` switch: shadow the named current span and re-activate
 * the previously shadowed events it lists. A streaming fold keeps removed nodes
 * in `shadowed`, which is what a branch restores by identity.
 */
function branchRange(
  nodes: ActiveNode[],
  event: SessionEvent,
  shadowed: Map<number, ActiveNode>,
): void {
  const data = event.data as {
    startSeq?: number
    endSeq?: number
    restoredSeqs?: number[]
  }
  const start = nodes.findIndex(node => node.seq === data.startSeq)
  const end = nodes.findIndex(node => node.seq === data.endSeq)
  if (start === -1 || end === -1 || start > end) {
    throw new Error(`revert/branch targets a missing range at seq ${event.seq}`)
  }
  const removed = nodes.splice(start, end - start + 1)
  for (const node of removed) shadowed.set(node.seq, node)
  const restored: ActiveNode[] = []
  for (const seq of data.restoredSeqs ?? []) {
    const node = shadowed.get(seq)
    if (node === undefined) {
      throw new Error(`revert/branch restores seq ${seq} which is not a known shadowed node`)
    }
    restored.push(node)
  }
  nodes.splice(start, 0, ...restored)
}

/** One compact event descriptor for between-request attribution. */
function summaryOf(event: SessionEvent): EventSummary {
  if (event.type === 'user/message') {
    const kind = (event.data as { source?: { kind?: string } }).source?.kind
    return kind === undefined ? { type: event.type } : { type: event.type, sourceKind: kind }
  }
  return { type: event.type }
}

/** Replay every completed request from a streaming session event source. */
export function replayRequests(events: Iterable<SessionEvent>): ReplayRequest[] {
  const nodes: ActiveNode[] = []
  const shadowed = new Map<number, ActiveNode>()
  const requests: ReplayRequest[] = []
  let header: HeaderState | undefined
  let pending: EventSummary[] = []

  for (const event of events) {
    if (event.type === 'request/header') {
      const data = event.data as { header?: { config?: { provider?: string; model?: string }; tools?: unknown[] } }
      const route = data.header?.config
      if (route?.provider !== undefined && route.model !== undefined) {
        header = {
          tools: data.header?.tools ?? [],
          route: { provider: route.provider, model: route.model },
        }
      }
    }

    if (event.type === 'assistant/message') {
      const parts: RequestPart[] = []
      const systemParts: RequestPart[] = []
      const messageParts: RequestPart[] = []
      for (const node of nodes) {
        if (node.part === undefined) continue
        if (node.part.kind === 'system') systemParts.push(node.part)
        else if (node.part.kind === 'message') messageParts.push(node.part)
      }
      parts.push(...systemParts)
      const tools = toolPart(header)
      if (tools !== undefined) parts.push(tools)
      parts.push(...messageParts)
      requests.push({
        index: requests.length,
        answeredAtSeq: event.seq,
        answeredAtEventIndex: requests.length,
        tokens: parts.reduce((total, part) => total + part.tokens, 0),
        parts,
        sincePrevious: pending,
        ...header === undefined ? {} : { route: header.route },
      })
      pending = []
    }

    if (event.type === 'revert/branch') {
      branchRange(nodes, event, shadowed)
      pending.push(summaryOf(event))
      continue
    }

    if (isSurfaceEvent(event)) {
      const insertAt = replaceRange(nodes, event, shadowed)
      const message = deriveEventMessage(event)
      const node = nodePart(event.seq, message)
      if (insertAt === undefined) nodes.push(node)
      else nodes.splice(insertAt, 0, node)
    } else {
      pending.push(summaryOf(event))
      continue
    }
    if (event.type !== 'assistant/message') pending.push(summaryOf(event))
  }
  return requests
}
