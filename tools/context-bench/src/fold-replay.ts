/**
 * `--engine v2-fold` replay: digest + L5 stubs + deterministic folds.
 *
 * This is the Phase-3 bench path. It reuses the exact legacy structural fold
 * and the v2 digest/stub overlays, then — when the working set crosses soft —
 * plans a fold (`planFold`), chunks it for a 64k Keeper member, and replaces
 * the oldest L4 turns with deterministic compartments (`buildDeterministicCompartment`).
 * No model call is made; an optional recorded Keeper fixture can stand in.
 *
 * The bench keeps every original node so a later recorded replacement still
 * resolves. A fold is an emission overlay exactly like a digest: folded turns
 * are hidden and one compartment block is emitted at the span start.
 */

import { createUserMessage, type Message } from '@deepseek-ai/dsh-llm'
import { deriveEventMessage } from '@deepseek-ai/dsh-session/surface'
import { SessionSeq, type SessionEvent } from '@deepseek-ai/dsh-session'
import { estimateMessage, estimateToolsTokens } from '@deepseek-ai/dsh-token-meter/estimate'
import {
  buildDeterministicCompartment,
  chunkSpan,
  collectRecorderFacts,
  mergeRecorderFacts,
  renderRecorderFacts,
  classifyEvent,
  classifySessionEvents,
  defaultContextSettings,
  keeperInputBudget,
  planDigest,
  planFold,
  planTailStub,
  renderBody,
  resolveBudget,
  turnDigest,
  validateKeeperOutput,
  buildAppendix,
  planTierMerge,
  type FoldNode,
  type FoldNodeKind,
  type FoldTurn,
  type FoldChunk,
  type FoldSpan,
  type KeeperOutput,
  type MergeableCompartment,
  type RetentionClass,
} from '@deepseek-ai/dsh-context-engine'
import type { ReplayRequest, RequestPart } from './types.ts'

export interface FoldReplayOptions {
  window?: number
  settings?: ReturnType<typeof defaultContextSettings>
  /** Answering Keeper member window used for chunking (default 64k). */
  keeperWindow?: number
  /** Recorded Keeper outputs keyed `${sessionId}:${chunkIndex}`. */
  keeperFixtures?: ReadonlyMap<string, string>
  /** Session key used for keeper fixture lookup. */
  sessionKey?: string
  /** Deterministic probes measured against the final active context. */
  probes?: readonly FoldProbe[]
}

export interface FoldProbe {
  id: string
  category: 'directive' | 'commit' | 'file'
  value: string
}

export interface FoldProbeResult {
  total: number
  present: number
  byCategory: Record<'directive' | 'commit' | 'file', { total: number; present: number }>
}

export interface FoldReplayResult {
  requests: ReplayRequest[]
  digestCount: number
  digestedTurns: number
  stubBatches: number
  stubbedResults: number
  stubTokens: number
  foldCount: number
  deterministicCompartments: number
  keeperCompartments: number
  compartmentTokens: number
  /** Rendered compartment text, for recall probes. */
  compartmentTexts: string[]
  /** Concatenated text of the final active request. */
  activeText: string
  probeRecall?: FoldProbeResult
  curve: number[]
  withinSoft: number
  withinHard: number
  window: number
  soft: number
  hard: number
  route?: { provider: string; model: string }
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
  shadowed: Set<SessionSeq>
  foldNodes: FoldNode[]
}

interface FoldOverlay {
  id: string
  turns: Set<number>
  shadowed: Set<SessionSeq>
  parts: RequestPart[]
  text: string
  mergeable: MergeableCompartment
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

function factsLineFor(events: readonly SessionEvent[], budgetTokens: number): string {
  const facts = collectRecorderFacts(events)
  const appendix = renderRecorderFacts(facts, budgetTokens)
  return appendix.lines.join(' · ')
}

function factsAppendixFor(turns: readonly FoldTurn[], budgetTokens: number) {
  const facts = mergeRecorderFacts(turns.map(turn => collectRecorderFacts(turn.events ?? [])))
  const rendered = renderRecorderFacts(facts, budgetTokens)
  const trace = buildAppendix([
    ...turns.flatMap(turn => turn.nodes.filter(node => node.kind === 'trace' || node.kind === 'E').map(node => node.text)),
  ])
  return {
    facts,
    appendix: {
      files: [...new Set([...trace.files, ...facts.files.map(file => file.path)])].sort(),
      commits: [...new Set([...trace.commits, ...facts.commits.map(commit => commit.sha.toLowerCase()).filter(sha => sha.length > 0)])].sort(),
      errorCodes: trace.errorCodes,
      testCommands: [...new Set([...trace.testCommands, ...facts.tests.map(test => test.command)])].sort(),
      lines: [...rendered.lines, ...trace.lines],
    },
    factsLines: rendered.lines,
  }
}

function textOf(message: Message): string {
  return message.content
    .map(block => block.type === 'text' ? block.text : '')
    .join('\n')
}

function nodePart(seq: SessionSeq, message: Message): RequestPart {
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
    if (node === undefined) throw new Error(`revert/branch restores seq ${String(seq)} which is not a known shadowed node`)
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

function retentionKind(retention: RetentionClass | undefined): FoldNodeKind {
  return retention ?? 'T'
}

function digestFoldNode(kind: string, text: string, tokens: number, seq: SessionSeq): FoldNode {
  const mapped: FoldNodeKind = kind === 'U' ? 'U'
    : kind === 'R' ? 'R'
      : kind === 'S' ? 'S'
        : kind === 'error' ? 'E'
          : kind === 'trace' ? 'trace'
            : 'N'
  return { seq, kind: mapped, text, tokens }
}

function appendicesFor(turns: readonly FoldTurn[]): {
  directives: { seq: number; quote: string }[]
  files: string[]
  commits: string[]
} {
  const directives: { seq: number; quote: string }[] = []
  const lines: string[] = []
  for (const turn of turns) {
    for (const node of turn.nodes) {
      if (node.kind === 'U') directives.push({ seq: Number(node.seq), quote: node.text })
      if (node.kind === 'trace' || node.kind === 'E') lines.push(node.text)
    }
  }
  const appendix = buildAppendix(lines)
  return { directives, files: appendix.files, commits: appendix.commits }
}

function renderMergedCompartment(merged: { id: string; title: string; directives: readonly { seq: number; quote: string }[]; files: readonly string[]; commits: readonly string[] }): string {
  const lines: string[] = [`[compartment ${merged.id}] ${merged.title}`]
  for (const directive of merged.directives) lines.push(`U ${String(directive.seq)}: ${directive.quote}`)
  if (merged.files.length > 0) lines.push(`files: ${merged.files.join(', ')}`)
  if (merged.commits.length > 0) lines.push(`commits: ${merged.commits.join(', ')}`)
  return lines.join('\n')
}

function renderKeeperOutput(output: KeeperOutput, id: string, factsLines: readonly string[] = []): string {
  const lines: string[] = [output.title, ...output.summary.map(line => `- ${line}`)]
  for (const directive of output.userDirectives) lines.push(`U ${String(directive.seq)}: ${directive.quote}`)
  for (const change of output.changes) {
    lines.push(`change: ${change.what} · ${change.files.join(', ')}${change.commit === undefined ? '' : ` · ${change.commit}`}`)
  }
  for (const fix of output.fixes) lines.push(`fix: ${fix.error} → ${fix.fix}`)
  for (const item of output.openItems) lines.push(`open: ${item.what}`)
  if (factsLines.length > 0) lines.push('facts:', ...factsLines)
  return `[compartment ${id}]\n${lines.join('\n')}`
}

/**
 * Replay one session with the full Phase-3 deterministic fold policy.
 */
export function replayFold(events: Iterable<SessionEvent>, options: FoldReplayOptions = {}): FoldReplayResult {
  const settings = options.settings ?? defaultContextSettings()
  const keeperWindow = options.keeperWindow ?? 64_000
  const nodes: ActiveNode[] = []
  const requests: ReplayRequest[] = []
  const turnOrder: number[] = []
  const turnNodes = new Map<number, DigestNodeLike[]>()
  const turnEvents = new Map<number, SessionEvent[]>()
  const finished = new Set<number>()
  const digested = new Map<number, DigestOverlay>()
  const foldedByTurn = new Map<number, FoldOverlay>()
  const foldOverlays = new Map<string, FoldOverlay>()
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
  let foldCount = 0
  let pendingFold: { span: FoldSpan; chunks: FoldChunk[]; preparedAt: number; trigger: 'soft' | 'hard' } | undefined
  let currentTime = 0
  let deterministicCompartments = 0
  let keeperCompartments = 0
  let requestIndex = 0
  let lastRequest: ReplayRequest | undefined

  const ensureTurn = (turn: number): void => {
    if (turnNodes.has(turn)) return
    turnOrder.push(turn)
    turnNodes.set(turn, [])
    turnEvents.set(turn, [])
  }

  const budgetFor = () => {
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

  const forgetNodes = (removed: readonly ActiveNode[]): void => {
    if (removed.length === 0) return
    const gone = new Set(removed.map(node => node.seq))
    for (const [turn, list] of turnNodes) {
      const kept = list.filter(node => !gone.has(node.seq))
      if (kept.length !== list.length) turnNodes.set(turn, kept)
    }
  }

  const isTurnFolded = (turn: number): boolean => foldedByTurn.has(turn)

  const planningTurns = (): DigestTurnLike[] => turnOrder
    .filter(turn => !digested.has(turn) && !isTurnFolded(turn))
    .map(turn => ({
      turn,
      nodes: turnNodes.get(turn) ?? [],
      finished: finished.has(turn),
      events: turnEvents.get(turn) ?? [],
    }))

  const ensureDigest = (turn: DigestTurnLike): DigestOverlay | undefined => {
    const existing = digested.get(turn.turn)
    if (existing !== undefined) return existing
    if (!turn.finished) return undefined
    const digest = turnDigest(turn as never, {
      traceMaxChars: 600,
      trace: { maxChars: 600 },
      factsLine: factsLineFor(turn.events ?? [], settings.compartments.factsTokens),
    })
    if (digest.messages.length === 0) return undefined
    const anchor = turn.nodes[0]?.seq ?? SessionSeq(turn.turn)
    const messageParts: RequestPart[] = []
    const foldNodes: FoldNode[] = []
    for (const entry of digest.entries) {
      const message = entry.message
      const part = nodePart(anchor, message)
      messageParts.push(part)
      const seq = entry.sourceEventSeqs[0] ?? anchor
      foldNodes.push(digestFoldNode(entry.kind, textOf(message), part.tokens, seq))
    }
    const overlay: DigestOverlay = {
      messageParts,
      shadowed: new Set(digest.sourceEventSeqs),
      foldNodes,
    }
    digested.set(turn.turn, overlay)
    return overlay
  }

  const applyDigests = (): void => {
    const plan = planDigest(planningTurns() as never, {
      tail: budgetFor().tail,
      digestBatch: budgetFor().digestBatch,
    })
    if (plan.selected.length === 0) return
    let applied = false
    for (const turn of plan.selected) {
      if (digested.has(turn.turn) || !turn.finished) continue
      if (ensureDigest(turn as never) !== undefined) applied = true
    }
    if (applied) digestBatches += 1
  }

  /** Build the visible fold surface (digest overlays for finished turns). */
  const foldSurface = (): FoldTurn[] => {
    const surface: FoldTurn[] = []
    for (const turnNumber of turnOrder) {
      if (isTurnFolded(turnNumber)) continue
      const finishedTurn = finished.has(turnNumber)
      const digestTurn: DigestTurnLike = {
        turn: turnNumber,
        nodes: turnNodes.get(turnNumber) ?? [],
        finished: finishedTurn,
        events: turnEvents.get(turnNumber) ?? [],
      }
      const overlay = finishedTurn ? ensureDigest(digestTurn) : undefined
      const foldNodes = overlay?.foldNodes
        ?? (turnNodes.get(turnNumber) ?? []).map(node => ({
          seq: node.seq,
          kind: retentionKind(node.class),
          text: node.message === undefined ? '' : textOf(node.message),
          tokens: node.tokens,
          ...node.event === undefined ? {} : { event: node.event },
        }))
      surface.push({
        turn: turnNumber,
        nodes: foldNodes,
        finished: finishedTurn,
        events: turnEvents.get(turnNumber) ?? [],
      })
    }
    return surface
  }

  const keeperFixture = (chunkIndex: number): string | undefined =>
    options.keeperFixtures?.get(`${options.sessionKey ?? ''}:${String(chunkIndex)}`)

  const prepareFold = (now: number, trigger: 'soft' | 'hard'): boolean => {
    if (pendingFold !== undefined) return false
    const budget = budgetFor()
    const parts = collectParts()
    const messageTokens = parts.messages.reduce((total, part) => total + part.tokens, 0)
    const overheadTokens = Math.max(0, parts.total - messageTokens)
    const plan = planFold(foldSurface(), {
      target: budget.target,
      tail: budget.tail,
      soft: budget.soft,
      hard: budget.hard,
      overheadTokens,
    })
    if (plan.span === undefined) return false
    const chunks = chunkSpan(plan.span, keeperInputBudget(keeperWindow, settings.keeper.inputBudgetRatio, 2_000))
    pendingFold = { span: plan.span, chunks, preparedAt: now, trigger }
    return true
  }

  const applyFold = (): boolean => {
    const prepared = pendingFold
    if (prepared === undefined) return false
    pendingFold = undefined
    const budget = budgetFor()
    const totalNow = collectParts().total
    // M2 always runs first; if digests already brought us below soft, skip.
    if (totalNow <= budget.soft) return false
    const span = prepared.span
    if (span.turns.some(turn => isTurnFolded(turn.turn))) return false
    const chunks = prepared.chunks
    const overlayTurns = new Set<number>()
    const shadowed = new Set<SessionSeq>()
    for (const turn of span.turns) {
      overlayTurns.add(turn.turn)
      for (const node of turn.nodes) shadowed.add(node.seq)
      for (const node of turnNodes.get(turn.turn) ?? []) shadowed.add(node.seq)
      const digestOverlay = digested.get(turn.turn)
      if (digestOverlay !== undefined) {
        for (const seq of digestOverlay.shadowed) shadowed.add(seq)
      }
    }
    const parts: RequestPart[] = []
    const texts: string[] = []
    const directives: { seq: number; quote: string }[] = []
    const files = new Set<string>()
    const commits = new Set<string>()
    for (const chunk of chunks) {
      const { appendix, factsLines } = factsAppendixFor(chunk.turns, settings.compartments.factsTokens)
      const fixture = keeperFixture(chunk.index)
      let text: string
      let keeper = false
      if (fixture !== undefined) {
        const validated = validateKeeperOutput(fixture, {
          chunk: { turns: chunk.turns, fromSeq: chunk.fromSeq, toSeq: chunk.toSeq, seqs: chunk.seqs, tokens: chunk.tokens },
          appendix,
        })
        if (validated.ok && validated.value !== undefined) {
          text = renderKeeperOutput(validated.value, `k${String(foldCount)}-${String(chunk.index)}`, factsLines)
          keeper = true
        } else {
          text = renderBody(buildDeterministicCompartment(chunk.turns, {
            epoch: foldCount + 1,
            factsTokens: settings.compartments.factsTokens,
          }).body)
        }
      } else {
        text = renderBody(buildDeterministicCompartment(chunk.turns, {
          epoch: foldCount + 1,
          factsTokens: settings.compartments.factsTokens,
        }).body)
      }
      if (keeper) keeperCompartments += 1
      else deterministicCompartments += 1
      const message = createUserMessage({
        content: [{ type: 'text', text }],
        source: { kind: 'enpoi-keeper' },
      })
      const part = nodePart(chunk.fromSeq, message)
      parts.push(part)
      texts.push(text)
      const body = appendicesFor(chunk.turns)
      for (const directive of body.directives) directives.push(directive)
      for (const file of body.files) files.add(file)
      for (const commit of body.commits) commits.add(commit)
      for (const file of appendix.files) files.add(file)
      for (const commit of appendix.commits) commits.add(commit)
    }
    const id = `fold-${String(foldCount)}`
    const tokens = parts.reduce((total, part) => total + part.tokens, 0)
    const overlay: FoldOverlay = {
      id,
      turns: overlayTurns,
      shadowed,
      parts,
      text: texts.join('\n\n'),
      mergeable: {
        id,
        epoch: foldCount + 1,
        depth: 0,
        tier: 'deterministic',
        title: texts[0]?.split('\n', 1)[0] ?? id,
        seqFrom: Number(span.fromSeq),
        seqTo: Number(span.toSeq),
        createdAt: new Date(currentTime).toISOString(),
        tokens,
        directives,
        files: [...files],
        commits: [...commits],
        originalIds: [id],
        deterministic: true,
      },
    }
    for (const turn of span.turns) foldedByTurn.set(turn.turn, overlay)
    foldOverlays.set(id, overlay)
    foldCount += 1
    rebalanceCompartments()
    return true
  }

  const rebalanceCompartments = (): void => {
    const budget = budgetFor()
    const cap = Math.max(1, Math.round(budget.soft * settings.compartments.budgetRatio))
    let total = [...foldOverlays.values()].reduce((sum, item) => sum + item.mergeable.tokens, 0)
    for (let guard = 0; guard < 32 && total > cap; guard += 1) {
      const plan = planTierMerge({
        compartments: [...foldOverlays.values()].map(item => item.mergeable),
        compartmentBudget: cap,
        currentEpoch: foldCount + 1,
        tierMinAgeEpochs: settings.compartments.tierMinAgeEpochs,
        tierMaxDepth: settings.compartments.tierMaxDepth,
        pasteKeepChars: settings.compartments.pasteKeepChars,
      })
      if (plan.merges.length === 0) break
      let mergedAny = false
      for (const merged of plan.merges) {
        const [aId, bId] = merged.mergedFrom
        const a = foldOverlays.get(aId)
        const b = foldOverlays.get(bId)
        if (a === undefined || b === undefined) continue
        const text = renderMergedCompartment(merged)
        const message = createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'enpoi-keeper' } })
        const part = nodePart(SessionSeq(merged.seqFrom), message)
        const overlay: FoldOverlay = {
          id: merged.id,
          turns: new Set([...a.turns, ...b.turns]),
          shadowed: new Set([...a.shadowed, ...b.shadowed]),
          parts: [part],
          text,
          mergeable: { ...merged, tokens: part.tokens },
        }
        for (const turn of overlay.turns) foldedByTurn.set(turn, overlay)
        foldOverlays.delete(aId)
        foldOverlays.delete(bId)
        foldOverlays.set(merged.id, overlay)
        mergedAny = true
      }
      if (!mergedAny) break
      total = [...foldOverlays.values()].reduce((sum, item) => sum + item.mergeable.tokens, 0)
    }
  }

  const collectParts = (): { system: RequestPart[]; messages: RequestPart[]; total: number } => {
    const budget = budgetFor()
    const stubPlan = planTailStub(planningTurns() as never, {
      tailToolKeep: budget.tailToolKeep,
      digestBatch: budget.digestBatch,
    }, { stubbedSeqs })
    if (stubPlan.applied) {
      for (const stub of stubPlan.stubs) {
        stubbedSeqs.add(stub.seq)
        stubTokens += stub.tokensBefore
        stubParts.set(stub.seq, nodePart(stub.seq, stub.message))
      }
      stubBatches += 1
    }
    const system: RequestPart[] = []
    const messages: RequestPart[] = []
    // L2 compartments are the oldest knowledge; emit them in fold order at the
    // head of the conversation so their position never shifts as turns append.
    const foldParts = [...foldOverlays.values()]
      .sort((a, b) => a.mergeable.seqFrom - b.mergeable.seqFrom)
      .flatMap(overlay => overlay.parts)
    messages.push(...foldParts)
    const emittedDigest = new Set<number>()
    const order = [...digested.keys()].sort((a, b) => a - b)
    let next = 0
    const emitDigest = (turn: number): void => {
      if (emittedDigest.has(turn)) return
      if (isTurnFolded(turn)) {
        emittedDigest.add(turn)
        return
      }
      const overlay = digested.get(turn)
      if (overlay === undefined) return
      messages.push(...overlay.messageParts)
      emittedDigest.add(turn)
    }
    for (const node of nodes) {
      if (node.part === undefined) continue
      while (next < order.length && order[next]! < node.turn) {
        emitDigest(order[next]!)
        next += 1
      }
      if (foldedByTurn.has(node.turn)) continue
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
    const tools = toolPart(header)
    const total = system.reduce((sum, part) => sum + part.tokens, 0)
      + (tools?.tokens ?? 0)
      + messages.reduce((sum, part) => sum + part.tokens, 0)
    return { system, messages, total }
  }

  const requestAt = (seq: SessionSeq): ReplayRequest => {
    const { system, messages, total } = collectParts()
    const parts: RequestPart[] = [...system]
    const tools = toolPart(header)
    if (tools !== undefined) parts.push(tools)
    parts.push(...messages)
    const request: ReplayRequest = {
      index: requestIndex,
      answeredAtSeq: seq,
      answeredAtEventIndex: requestIndex,
      tokens: total,
      parts,
      sincePrevious: pending,
      ...header === undefined ? {} : { route: header.route },
    }
    return request
  }

  for (const event of events) {
    currentTime = event.time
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
      // Step boundary at the start of a turn: apply a held fold.
      if (pendingFold !== undefined) applyFold()
      continue
    }
    if (event.type === 'turn/end') {
      ensureTurn(currentTurn)
      turnEvents.get(currentTurn)!.push(event)
      finished.add(currentTurn)
      classifyTurn(currentTurn)
      // M2 always runs as the first step of a fold.
      applyDigests()
      // Root turn ended with no tool in flight: the apply moment.
      if (pendingFold !== undefined) applyFold()
      continue
    }
    if (event.type === 'assistant/message') {
      const budget = budgetFor()
      const before = collectParts().total
      const held = pendingFold === undefined ? 0 : currentTime - pendingFold.preparedAt
      if (before >= budget.hard) {
        // Working set >= hard: deterministic apply now, at this step boundary.
        if (pendingFold === undefined) prepareFold(currentTime, 'hard')
        applyFold()
      } else if (pendingFold !== undefined && held >= settings.keeper.holdTimeoutSec * 1_000) {
        // holdTimeout: apply at the next step boundary even mid-turn.
        applyFold()
      }
      const request = requestAt(event.seq)
      requests.push(request)
      lastRequest = request
      requestIndex += 1
      pending = []
      // Prepare when soft is crossed; hold until an apply moment.
      if (pendingFold === undefined && request.tokens > budget.soft) {
        prepareFold(currentTime, request.tokens >= budget.hard ? 'hard' : 'soft')
      }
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
      const part = message === null ? undefined : nodePart(event.seq, message)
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

  const currentCompartments = [...foldOverlays.values()]
  const compartmentTexts = currentCompartments.map(item => item.text)
  const compartmentTokens = currentCompartments.reduce((total, item) => total + item.mergeable.tokens, 0)
  const curve = requests.map(request => request.tokens)
  const effectiveWindow = window > 0 ? window : 1_000_000
  const budget = budgetFor()
  const withinSoft = curve.filter(tokens => tokens <= budget.soft).length
  const withinHard = curve.filter(tokens => tokens <= budget.hard).length
  const activeText = lastRequest === undefined
    ? ''
    : lastRequest.parts.map(part => part.key).join('\n')
  const compartmentText = compartmentTexts.join('\n')
  const probeRecall = options.probes === undefined ? undefined : measureProbes(options.probes, activeText, compartmentText)
  return {
    requests,
    digestCount: digestBatches,
    digestedTurns: digested.size,
    stubBatches,
    stubbedResults: stubbedSeqs.size,
    stubTokens,
    foldCount,
    deterministicCompartments,
    keeperCompartments,
    compartmentTokens,
    compartmentTexts,
    activeText,
    ...probeRecall === undefined ? {} : { probeRecall },
    curve,
    withinSoft: curve.length === 0 ? 0 : withinSoft / curve.length,
    withinHard: curve.length === 0 ? 0 : withinHard / curve.length,
    window: effectiveWindow,
    soft: budget.soft,
    hard: budget.hard,
    ...header === undefined ? {} : { route: header.route },
  }
}

function measureProbes(
  probes: readonly FoldProbe[],
  activeText: string,
  compartmentText: string,
): FoldProbeResult {
  const byCategory = {
    directive: { total: 0, present: 0 },
    commit: { total: 0, present: 0 },
    file: { total: 0, present: 0 },
  }
  let present = 0
  for (const probe of probes) {
    byCategory[probe.category].total += 1
    const found = activeText.includes(probe.value) || compartmentText.includes(probe.value)
    if (found) {
      present += 1
      byCategory[probe.category].present += 1
    }
  }
  return { total: probes.length, present, byCategory }
}

// Local structural aliases keep this bench file independent of the engine's
// exported generic names when they are re-shaped in a later phase.
interface DigestNodeLike {
  seq: SessionSeq
  class: RetentionClass
  message?: Message
  tokens: number
  event?: SessionEvent
  stubbed?: boolean
}

interface DigestTurnLike {
  turn: number
  nodes: readonly DigestNodeLike[]
  finished: boolean
  startedAt?: number
  endedAt?: number
  events?: readonly SessionEvent[]
  traceLine?: string
}

function digestNode(node: ActiveNode): DigestNodeLike {
  return {
    seq: node.seq,
    class: node.retention ?? 'T',
    ...node.message === undefined ? {} : { message: node.message },
    tokens: node.part?.tokens ?? (node.message === undefined ? 0 : estimateMessage(node.message)),
    ...node.event === undefined ? {} : { event: node.event },
  }
}
