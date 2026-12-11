/**
 * Replay the v2 policy (turn digests + L5 in-turn stubbing) over a recorded
 * session.
 *
 * The legacy structural surface is reconstructed exactly as the live
 * `SurfaceManager` does. A digest is a *policy overlay*: it never removes the
 * underlying surface nodes, because a later recorded event (a Keeper
 * checkpoint chain or an image-offload rewrite) may still target an original
 * seq. Only the shadowed nodes are hidden from the emitted request and the
 * turn's live K/X nodes stay in place. Tail stubs are recomputed per request;
 * the planner is deterministic and idempotent, so a result stays stubbed once
 * it falls outside the newest `tailToolKeep` results.
 */

import { deriveEventMessage } from '@deepseek-ai/dsh-session/surface'
import type { Message } from '@deepseek-ai/dsh-llm'
import { SessionSeq, type SessionEvent } from '@deepseek-ai/dsh-session'
import { estimateMessage, estimateToolsTokens } from '@deepseek-ai/dsh-token-meter/estimate'
import {
  classifyEvent,
  classifySessionEvents,
  collectRecorderFacts,
  renderRecorderFacts,
  planDigest,
  planTailStub,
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
  /** Number of digest batches applied (one apply call = one batch). */
  digestCount: number
  /** Number of turns folded into digests. */
  digestedTurns: number
  /** Number of L5 stub batches applied (a request that stubbed new results). */
  stubBatches: number
  /** Distinct tool results replaced by an L5 stub. */
  stubbedResults: number
  /** Total raw tokens replaced by stubs, at the last request that stubbed. */
  stubTokens: number
  /** Working-set curve for the requests. */
  curve: number[]
  /** Window used for the budget. */
  window: number
  /** Resolved soft limit for that window. */
  soft: number
  /** Resolved hard limit for that window. */
  hard: number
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

interface DigestOverlay {
  messageParts: RequestPart[]
  /** Nodes the digest hides from the emitted request. */
  shadowed: Set<SessionSeq>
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

function replaceRange(nodes: ActiveNode[], event: SessionEvent): { insertAt: number; removed: ActiveNode[] } | undefined {
  const op = event.surfaceOp
  if (op === undefined || op === 'append') return undefined
  const start = nodes.findIndex(node => node.seq === op.startSeq)
  const end = nodes.findIndex(node => node.seq === op.endSeq)
  if (start === -1 || end === -1 || start > end) {
    throw new Error(`surface replace targets a missing range at seq ${event.seq}`)
  }
  const removed = nodes.splice(start, end - start + 1)
  return { insertAt: start, removed }
}

function branchRange(
  nodes: ActiveNode[],
  event: SessionEvent,
  shadowed: Map<SessionSeq, ActiveNode>,
): { insertAt: number; removed: ActiveNode[]; restored: ActiveNode[] } {
  const data = event.data as {
    startSeq?: SessionSeq
    endSeq?: SessionSeq
    restoredSeqs?: SessionSeq[]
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
  return { insertAt: start, removed, restored }
}

function eventSummary(event: SessionEvent): { type: string; sourceKind?: string } {
  if (event.type === 'user/message') {
    const kind = event.data.source.kind
    return kind === undefined ? { type: event.type } : { type: event.type, sourceKind: kind }
  }
  return { type: event.type }
}

/**
 * Replay one session with the v2 digest + L5 stub policy.
 *
 * Requests before a turn's digest remain byte-identical to the legacy
 * reconstruction; a digested turn is replaced at its original surface
 * position. L5 stubbing is evaluated on the visible surface at each request.
 */
export function replayDigest(events: Iterable<SessionEvent>, options: DigestReplayOptions = {}): DigestReplayResult {
  const settings = options.settings ?? defaultContextSettings()
  const nodes: ActiveNode[] = []
  const requests: ReplayRequest[] = []
  const turnOrder: number[] = []
  const turnNodes = new Map<number, DigestNode[]>()
  const turnEvents = new Map<number, SessionEvent[]>()
  const finished = new Set<number>()
  const digested = new Map<number, DigestOverlay>()
  const shadowedNodes = new Map<SessionSeq, ActiveNode>()
  const stubbedSeqs = new Set<SessionSeq>()
  const stubParts = new Map<SessionSeq, RequestPart>()
  let header: HeaderState | undefined
  let pending: ReplayRequest['sincePrevious'] = []
  let window = options.window ?? 0
  let currentTurn = 0
  let digestBatches = 0
  let stubBatches = 0
  let stubTokens = 0
  let requestIndex = 0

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
    const eventsForTurn = turnEvents.get(turn) ?? []
    if (eventsForTurn.length === 0) return
    const classified = classifySessionEvents(eventsForTurn).flatMap(item => item.nodes)
    const bySeq = new Map(classified.map(node => [node.seq, node.class]))
    for (const node of turnNodes.get(turn) ?? []) {
      const retention = bySeq.get(node.seq)
      if (retention !== undefined) node.class = retention
    }
  }

  /** Drop removed surface nodes from their turn's planning list. */
  const forgetNodes = (removed: readonly ActiveNode[]): void => {
    if (removed.length === 0) return
    const gone = new Set(removed.map(node => node.seq))
    for (const [turn, list] of turnNodes) {
      const kept = list.filter(node => !gone.has(node.seq))
      if (kept.length !== list.length) turnNodes.set(turn, kept)
    }
  }

  const planningTurns = (): DigestTurn[] => turnOrder
    .filter(turn => !digested.has(turn))
    .map(turn => ({
      turn,
      nodes: turnNodes.get(turn) ?? [],
      finished: finished.has(turn),
      events: turnEvents.get(turn) ?? [],
    }))

  const applyDigests = (): void => {
    const plan = planDigest(planningTurns(), {
      tail: budgetFor().tail,
      digestBatch: budgetFor().digestBatch,
    })
    if (plan.selected.length === 0) return
    let applied = false
    for (const turn of plan.selected) {
      if (digested.has(turn.turn) || !turn.finished) continue
      const factsLine = renderRecorderFacts(
        collectRecorderFacts(turn.events ?? []),
        settings.compartments.factsTokens,
      ).lines.join(' · ')
      const digest = turnDigest(turn, { traceMaxChars: 600, trace: { maxChars: 600 }, factsLine })
      if (digest.messages.length === 0) continue
      const anchor = turn.nodes[0]?.seq ?? SessionSeq(turn.turn)
      const messageParts = digest.messages
        .map(message => nodePart(anchor, message))
        .filter((part): part is RequestPart => part !== undefined)
      if (messageParts.length === 0) continue
      digested.set(turn.turn, {
        messageParts,
        shadowed: new Set(digest.sourceEventSeqs),
      })
      applied = true
    }
    if (applied) digestBatches += 1
  }

  /** Emit the current request parts, hiding digested nodes and applying stubs. */
  const collectParts = (): { system: RequestPart[]; messages: RequestPart[] } => {
    const budget = budgetFor()
    const stubPlan = planTailStub(planningTurns(), {
      tailToolKeep: budget.tailToolKeep,
      digestBatch: budget.digestBatch,
    }, { stubbedSeqs })
    if (stubPlan.applied) {
      let grew = false
      for (const stub of stubPlan.stubs) {
        stubbedSeqs.add(stub.seq)
        stubTokens += stub.tokensBefore
        const part = nodePart(stub.seq, stub.message)
        if (part !== undefined) stubParts.set(stub.seq, part)
        grew = true
      }
      if (grew) stubBatches += 1
    }

    const system: RequestPart[] = []
    const messages: RequestPart[] = []
    const emitted = new Set<number>()
    const order = [...digested.keys()].sort((a, b) => a - b)
    let next = 0
    const emitDigest = (turn: number): void => {
      if (emitted.has(turn)) return
      const overlay = digested.get(turn)
      if (overlay === undefined) return
      messages.push(...overlay.messageParts)
      emitted.add(turn)
    }
    for (const node of nodes) {
      if (node.part === undefined) continue
      // A digested turn is emitted at its first surviving node; a turn whose
      // nodes all vanished is emitted before the next later turn. This keeps
      // the digest position stable across requests and later rewrites.
      while (next < order.length && order[next]! < node.turn) {
        emitDigest(order[next]!)
        next += 1
      }
      const overlay = digested.get(node.turn)
      if (overlay !== undefined) {
        emitDigest(node.turn)
        if (overlay.shadowed.has(node.seq)) continue
      }
      const part = stubParts.get(node.seq) ?? node.part
      if (part.kind === 'system') system.push(part)
      else messages.push(part)
    }
    while (next < order.length) {
      emitDigest(order[next]!)
      next += 1
    }
    return { system, messages }
  }

  const requestAt = (seq: SessionSeq): ReplayRequest => {
    const { system, messages } = collectParts()
    const parts: RequestPart[] = [...system]
    const tools = toolPart(header)
    if (tools !== undefined) parts.push(tools)
    parts.push(...messages)
    return {
      index: requestIndex,
      answeredAtSeq: seq,
      answeredAtEventIndex: requestIndex,
      tokens: parts.reduce((total, part) => total + part.tokens, 0),
      parts,
      sincePrevious: pending,
      ...header === undefined ? {} : { route: header.route },
    }
  }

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
      requests.push(requestAt(event.seq))
      requestIndex += 1
      pending = []
    }
    if (event.type === 'revert/branch') {
      const branch = branchRange(nodes, event, shadowedNodes)
      forgetNodes(branch.removed)
      const turn = turnNodes.get(currentTurn)
      if (turn !== undefined) {
        for (const node of branch.restored) {
          if (node.message !== undefined) turn.push(digestNode(node))
        }
      }
      turnEvents.get(currentTurn)?.push(event)
      pending.push(eventSummary(event))
      continue
    }
    if (isSurfaceEvent(event)) {
      ensureTurn(currentTurn)
      const replacement = replaceRange(nodes, event)
      if (replacement !== undefined) forgetNodes(replacement.removed)
      const message = deriveEventMessage(event)
      const part = nodePart(event.seq, message)
      // A replacement inherits the turn of the content it rewrites, so the
      // digest anchors stay spatially aligned with the original turn.
      const ownerTurn = replacement === undefined ? currentTurn : (replacement.removed[0]?.turn ?? currentTurn)
      const retention = classifyEvent(event)
      const node: ActiveNode = {
        seq: event.seq,
        turn: ownerTurn,
        ...retention === undefined ? {} : { retention },
        ...part === undefined ? {} : { part },
        ...message === null ? {} : { message },
        event,
      }
      if (replacement === undefined) nodes.push(node)
      else {
        const overlay = digested.get(ownerTurn)
        if (replacement.removed.some(removed => overlay?.shadowed.has(removed.seq) === true)
          && retention !== 'K' && retention !== 'X') {
          overlay?.shadowed.add(event.seq)
        }
        nodes.splice(replacement.insertAt, 0, node)
      }
      if (message !== null) {
        turnNodes.get(ownerTurn)?.push(digestNode(node))
        turnEvents.get(currentTurn)?.push(event)
      }
    } else {
      turnEvents.get(currentTurn)?.push(event)
      if (event.type !== 'assistant/message') pending.push(eventSummary(event))
    }
  }

  const curve = requests.map(request => request.tokens)
  const effectiveWindow = window > 0 ? window : 1_000_000
  const budget = budgetFor()
  return {
    requests,
    digestCount: digestBatches,
    digestedTurns: digested.size,
    stubBatches,
    stubbedResults: stubbedSeqs.size,
    stubTokens,
    curve,
    window: effectiveWindow,
    soft: budget.soft,
    hard: budget.hard,
    ...header === undefined ? {} : { route: header.route },
    digestSeqs: digested.size,
  }
}

function digestNode(node: ActiveNode): DigestNode {
  return {
    seq: node.seq,
    class: node.retention ?? 'T',
    ...node.message === undefined ? {} : { message: node.message },
    tokens: node.part?.tokens ?? (node.message === undefined ? 0 : estimateMessage(node.message)),
    ...node.event === undefined ? {} : { event: node.event },
  }
}
