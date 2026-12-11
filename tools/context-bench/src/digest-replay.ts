/**
 * Replay the v2 digest policy over a recorded session.
 *
 * The legacy replay reconstructs the exact surface. This replay additionally
 * groups the surface by turn, applies `planDigest`/`turnDigest` at turn
 * boundaries, and keeps the original repair semantics for `surfaceOp:
 * 'replace'`.
 */

import { deriveEventMessage } from '@deepseek-ai/dsh-session/surface'
import type { Message } from '@deepseek-ai/dsh-llm'
import { SessionSeq, type SessionEvent } from '@deepseek-ai/dsh-session'
import { estimateMessage, estimateToolsTokens } from '@deepseek-ai/dsh-token-meter/estimate'
import {
  classifySessionEvents,
  planDigest,
  resolveBudget,
  turnDigest,
  type DigestNode,
  type DigestTurn,
  type RetentionClass,
} from '@deepseek-ai/dsh-context-engine'
import { defaultContextSettings } from '@deepseek-ai/dsh-context-engine'
import type { ReplayRequest, RequestPart } from './types.ts'

export interface DigestReplayOptions {
  /** Force a window; otherwise the recorded route window is used. */
  window?: number
  /** Settings override for the budget curve. */
  settings?: ReturnType<typeof defaultContextSettings>
}

export interface DigestReplayResult {
  requests: ReplayRequest[]
  /** Number of digest batches applied. */
  digestCount: number
  /** Number of turns folded into digests. */
  digestedTurns: number
  /** Working-set curve for the requests. */
  curve: number[]
  /** Window used for the budget. */
  window: number
  route?: { provider: string; model: string }
  /** Total source seqs covered by the digest map. */
  digestSeqs: number
}

interface HeaderState {
  tools: readonly unknown[]
  route: { provider: string; model: string }
}

interface ActiveNode {
  seq: SessionSeq
  turn: number
  part?: RequestPart
  message?: Message
  retention?: RetentionClass
  event?: SessionEvent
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

function nodePart(seq: SessionSeq, message: Message | null): RequestPart | undefined {
  if (message === null) return undefined
  return {
    kind: message.role === 'system' ? 'system' : 'message',
    key: messageKey(message),
    tokens: estimateMessage(message),
    seq,
  }
}

function toolPart(header: HeaderState | undefined): RequestPart | undefined {
  if (header === undefined) return undefined
  return {
    kind: 'tools',
    key: `tools:${JSON.stringify(header.tools)}`,
    tokens: estimateToolsTokens({ config: header.route, tools: header.tools } as never),
  }
}

function isSurfaceEvent(event: SessionEvent): boolean {
  return event.type === 'system/message'
    || event.type === 'developer/message'
    || event.type === 'user/message'
    || event.type === 'assistant/message'
    || event.type === 'tool/result'
}

function replaceRange(nodes: ActiveNode[], event: SessionEvent): number | undefined {
  const op = event.surfaceOp
  if (op === undefined || op === 'append') return undefined
  const start = nodes.findIndex(node => node.seq === op.startSeq)
  const end = nodes.findIndex(node => node.seq === op.endSeq)
  if (start === -1 || end === -1 || start > end) {
    throw new Error(`surface replace targets a missing range at seq ${event.seq}`)
  }
  nodes.splice(start, end - start + 1)
  return start
}

function requestAt(nodes: readonly ActiveNode[], header: HeaderState | undefined, index: number, seq: SessionSeq, pending: ReplayRequest['sincePrevious']): ReplayRequest {
  const systemParts: RequestPart[] = []
  const messageParts: RequestPart[] = []
  for (const node of nodes) {
    if (node.part === undefined) continue
    if (node.part.kind === 'system') systemParts.push(node.part)
    else if (node.part.kind === 'message') messageParts.push(node.part)
  }
  const parts: RequestPart[] = [...systemParts]
  const tools = toolPart(header)
  if (tools !== undefined) parts.push(tools)
  parts.push(...messageParts)
  return {
    index,
    answeredAtSeq: seq,
    answeredAtEventIndex: index,
    tokens: parts.reduce((total, part) => total + part.tokens, 0),
    parts,
    sincePrevious: pending,
    ...header === undefined ? {} : { route: header.route },
  }
}

function eventSummary(event: SessionEvent): { type: string; sourceKind?: string } {
  if (event.type === 'user/message') {
    const kind = event.data.source.kind
    return kind === undefined ? { type: event.type } : { type: event.type, sourceKind: kind }
  }
  return { type: event.type }
}

/**
 * Replay one session with the v2 digest policy. Requests before a turn's digest
 * remain byte-identical to the legacy reconstruction; only a selected finished
 * turn is replaced, at its original surface position.
 */
export function replayDigest(events: Iterable<SessionEvent>, options: DigestReplayOptions = {}): DigestReplayResult {
  const settings = options.settings ?? defaultContextSettings()
  const nodes: ActiveNode[] = []
  const requests: ReplayRequest[] = []
  const turnOrder: number[] = []
  const turnNodes = new Map<number, DigestNode[]>()
  const turnEvents = new Map<number, SessionEvent[]>()
  const finished = new Set<number>()
  const digested = new Set<number>()
  let header: HeaderState | undefined
  let pending: ReplayRequest['sincePrevious'] = []
  let window = options.window ?? 0
  let currentTurn = 0

  const ensureTurn = (turn: number): void => {
    if (turnNodes.has(turn)) return
    turnOrder.push(turn)
    turnNodes.set(turn, [])
    turnEvents.set(turn, [])
  }

  const budgetFor = (): ReturnType<typeof resolveBudget> => {
    const effective = window > 0 ? window : 1_000_000
    return resolveBudget({
      window: effective,
      outputReserve: Math.min(128_000, Math.round(effective * 0.125)),
      settings,
    })
  }

  const classifyTurn = (turn: number): void => {
    const nodesForTurn = turnNodes.get(turn) ?? []
    const eventsForTurn = turnEvents.get(turn) ?? []
    if (eventsForTurn.length === 0) return
    const classified = classifySessionEvents(eventsForTurn).flatMap(item => item.nodes)
    const bySeq = new Map(classified.map(node => [node.seq, node.class]))
    for (const node of nodesForTurn) {
      const retention = bySeq.get(node.seq)
      if (retention !== undefined) node.class = retention
    }
  }

  const applyDigests = (): void => {
    const surfaceTurns: DigestTurn[] = turnOrder.map(turn => ({
      turn,
      nodes: turnNodes.get(turn) ?? [],
      finished: finished.has(turn),
      events: turnEvents.get(turn) ?? [],
    }))
    const budget = budgetFor()
    const plan = planDigest(surfaceTurns, { tail: budget.tail, digestBatch: budget.digestBatch })
    if (plan.selected.length === 0) return
    for (const turn of plan.selected) {
      if (digested.has(turn.turn)) continue
      const digest = turnDigest(turn, { traceMaxChars: 600, trace: { maxChars: 600 } })
      if (digest.messages.length === 0) continue
      const firstIndex = nodes.findIndex(node => node.turn === turn.turn)
      if (firstIndex === -1) continue
      const replacement: ActiveNode[] = digest.messages.map((message, index) => {
        const pseudoSeq = turn.nodes[0]?.seq ?? SessionSeq(turn.turn)
        const part = nodePart(pseudoSeq, message)
        return {
          seq: pseudoSeq,
          turn: -1 - index,
          ...part === undefined ? {} : { part },
          message,
          retention: 'R' as const,
        }
      }).filter(node => node.part !== undefined)
      nodes.splice(firstIndex, nodes.filter(node => node.turn === turn.turn).length, ...replacement)
      digested.add(turn.turn)
      // The replacement is not part of any raw turn: remove the source nodes.
      turnNodes.set(turn.turn, [])
      turnOrder.splice(turnOrder.indexOf(turn.turn), 1)
    }
  }

  let requestIndex = 0
  for (const event of events) {
    if (event.type === 'request/context') {
      const contextWindow = (event.data as { contextWindow?: number }).contextWindow
      if (typeof contextWindow === 'number' && contextWindow > 0) window = contextWindow
      continue
    }
    if (event.type === 'request/header') {
      const data = event.data as { header?: { config?: { provider?: string; model?: string }; tools?: unknown[] } }
      const route = data.header?.config
      if (route?.provider !== undefined && route.model !== undefined) {
        header = { tools: data.header?.tools ?? [], route: { provider: route.provider, model: route.model } }
      }
      continue
    }
    if (event.type === 'turn/start') {
      currentTurn = event.data.turn
      ensureTurn(currentTurn)
      turnEvents.get(currentTurn)!.push(event)
      continue
    }
    if (event.type === 'turn/end') {
      ensureTurn(currentTurn)
      turnEvents.get(currentTurn)!.push(event)
      finished.add(currentTurn)
      classifyTurn(currentTurn)
      applyDigests()
      continue
    }
    if (event.type === 'assistant/message') {
      requests.push(requestAt(nodes, header, requestIndex++, event.seq, pending))
      pending = []
    }
    if (isSurfaceEvent(event)) {
      ensureTurn(currentTurn)
      const insertAt = replaceRange(nodes, event)
      const message = deriveEventMessage(event)
      const part = nodePart(event.seq, message)
      const node: ActiveNode = {
        seq: event.seq,
        turn: currentTurn,
        ...part === undefined ? {} : { part },
        ...message === null ? {} : { message },
        event,
      }
      if (insertAt === undefined) nodes.push(node)
      else nodes.splice(insertAt, 0, node)
      const top = turnNodes.get(currentTurn)
      if (top !== undefined && message !== null) top.push({ seq: event.seq, class: 'T', message, tokens: estimateMessage(message), event })
      turnEvents.get(currentTurn)?.push(event)
    } else {
      turnEvents.get(currentTurn)?.push(event)
      if (event.type !== 'assistant/message') pending.push(eventSummary(event))
    }
  }

  const curve = requests.map(request => request.tokens)
  return {
    requests,
    digestCount: digested.size === 0 ? 0 : countBatches(digested),
    digestedTurns: digested.size,
    curve,
    window: window > 0 ? window : 1_000_000,
    ...header === undefined ? {} : { route: header.route },
    digestSeqs: digested.size,
  }
}

function countBatches(digested: Set<number>): number {
  // One apply call can digest several adjacent turns; the bench reports turn
  // count separately, so the batch count is the number of non-empty runs.
  const turns = [...digested].sort((a, b) => a - b)
  let batches = 0
  let previous: number | undefined
  for (const turn of turns) {
    if (previous === undefined || turn !== previous + 1) batches += 1
    previous = turn
  }
  return batches
}
