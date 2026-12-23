/**
 * Fold span selection and Keeper chunking (D3 §4 M3, §9).
 *
 * `planFold` picks the oldest digested L4 turns — never L5 — until the
 * projected working set falls to `target`, preferring whole task units (a turn
 * end after a commit, a settled subagent, a completed todo item or a user topic
 * change). `chunkSpan` splits the chosen span into chunks that fit the
 * answering Keeper member's input budget; re-chunking on a smaller member is
 * just another call with a smaller budget.
 *
 * @module @deepseek-ai/dsh-context-engine/fold-plan
 */

import type { SessionEvent, SessionSeq } from '@deepseek-ai/dsh-session'
import { createCompartmentEstimator, estimateCompartmentTokens } from './deterministic.ts'
import {
  collectSeqs,
  firstSeq,
  lastSeq,
  spanTokens,
  turnTokens,
  type FoldChunk,
  type FoldNode,
  type FoldSpan,
  type FoldTurn,
  type TaskUnitCut,
} from './fold-types.ts'

/** Budget for {@link planFold}. */
export interface FoldBudget {
  /** Projected working-set target after the fold. */
  target: number
  /** Raw L5 tail budget; the tail is never folded. */
  tail: number
  /** Soft limit, used only for diagnostics. */
  soft?: number
  /** Hard limit, used only for diagnostics. */
  hard?: number
  /** Deterministic report bound used by the projection. */
  detReportChars?: number
  /** Paste bound used by the projection. */
  pasteKeepChars?: number
  /** Deterministic facts appendix budget used by the projection. */
  factsTokens?: number
  /** Provider-truth token scale applied to compartment estimates. */
  tokenScale?: number
  /** Fixed layers (system, tools, board, Keeper block) priced into the target. */
  overheadTokens?: number
}

/** Reason a fold plan produced (or skipped) a span. */
export type FoldPlanReason = 'target' | 'already-below-target' | 'no-l4' | 'no-progress'

/** Result of {@link planFold}. */
export interface FoldPlan {
  /**
   * Chosen span(s), oldest first. One fold transaction may cover several
   * foldable runs separated by protected history (W137 review).
   */
  spans?: FoldSpan[]
  /** Combined span summary, absent when no fold is needed or possible. */
  span?: FoldSpan
  reason: FoldPlanReason
  /** Tokens on the whole surface. */
  workingSetTokens: number
  /** L4 tokens (everything except the raw tail). */
  l4Tokens: number
  /** Tokens that leave the surface. */
  rawTokens: number
  /** Estimated compartment tokens the span becomes. */
  compartmentTokens: number
  /** Projected working set if the fold is applied. */
  projectedWorkingSet: number
  target: number
  /** Index in the surface where the protected L5 tail begins. */
  tailStartIndex: number
  /** Protected raw-tail tokens (capped by `tail`, except an atomic unit). */
  tailTokens: number
  /** Every protected node price (capped tail + current user/step). */
  protectedTokens: number
}

const COMMIT_OUTPUT_RE = /\[[^\]\s]+ [0-9a-f]{7,40}\]|\bcommit [0-9a-f]{7,40}\b|\bgit commit\b/iu
const TODO_COMPLETE_RE = /^(?:\[x\]|✅|done\b)/iu
const TOPIC_WORDS = new Set([
  'add', 'build', 'change', 'create', 'debug', 'deploy', 'document', 'fix', 'implement',
  'improve', 'investigate', 'migrate', 'make', 'move', 'port', 'refactor', 'remove',
  'rename', 'review', 'rewrite', 'test', 'update', 'write',
])

function firstUserText(turn: FoldTurn): string | undefined {
  for (const node of turn.nodes) {
    if (node.kind === 'U') return node.text
  }
  return undefined
}

function hasCommit(turn: FoldTurn): boolean {
  for (const event of turn.events ?? []) {
    if (event.type === 'tool/result') {
      const text = event.data.message.content
        .map(block => block.type === 'text' ? block.text : '')
        .join('\n')
      if (COMMIT_OUTPUT_RE.test(text)) return true
    }
    if (event.type === 'tool/call' && /\bgit commit\b/iu.test(event.data.arguments)) return true
  }
  return (turn.traceLine ?? '').includes('commit ')
}

function hasSettledSubagent(turn: FoldTurn): boolean {
  for (const event of turn.events ?? []) {
    if (event.type !== 'user/message') continue
    const kind = event.data.source.kind ?? ''
    if (/subagent/iu.test(kind) && /settl/iu.test(kind)) return true
  }
  return false
}

function hasCompletedTodo(turn: FoldTurn): boolean {
  for (const raw of turn.events ?? []) {
    // `todo/write` is a product event outside this package's session union;
    // inspect it structurally so the pure module stays dependency-free.
    const event = raw as { type: string; data?: unknown }
    if (event.type !== 'todo/write') continue
    const data = (event.data ?? {}) as { todos?: unknown; items?: unknown }
    const items = Array.isArray(data.todos) ? data.todos : Array.isArray(data.items) ? data.items : undefined
    if (items === undefined || items.length === 0) continue
    const done = items.every((item) => {
      if (typeof item !== 'object' || item === null) return false
      const status = (item as Record<string, unknown>)['status']
      return status === 'completed' || status === 'done' || status === 'cancelled'
        || (typeof status === 'string' && TODO_COMPLETE_RE.test(status))
    })
    if (done) return true
  }
  return false
}

function hasTopicChange(turn: FoldTurn, previous: FoldTurn | undefined): boolean {
  if (previous === undefined) return false
  const text = firstUserText(turn)?.trimStart() ?? ''
  if (text.length === 0) return false
  const firstWord = text.split(/\s+/, 1)[0]?.toLowerCase().replace(/[^a-z]/gu, '') ?? ''
  if (!TOPIC_WORDS.has(firstWord)) return false
  // A new instruction after a turn that actually did work is a topic boundary.
  return previous.nodes.some(node => node.kind === 'T' || node.kind === 'trace' || node.kind === 'E')
}

/**
 * Classify a turn end as a preferred task-unit cut.
 *
 * The heuristic is deterministic and documented in D3 §4 M3: a commit in the
 * turn's output, a settled subagent, a completed todo list, or a new directive
 * verb after a working turn.
 */
export function taskUnitCut(turn: FoldTurn, previous?: FoldTurn): TaskUnitCut | undefined {
  if (hasCommit(turn)) return 'commit'
  if (hasSettledSubagent(turn)) return 'settledSubagent'
  if (hasCompletedTodo(turn)) return 'todoCompleted'
  if (hasTopicChange(turn, previous)) return 'topicChange'
  return undefined
}

/** One surface node in flattened (turn, node) order. */
interface FlatNode {
  turnIndex: number
  node: FoldNode
}

/** An atomic run of nodes whose boundary is safe (no tool call is split). */
interface SafeUnit {
  entries: FlatNode[]
  tokens: number
}

/** Protected-node analysis of one surface. */
export interface TailAnalysis {
  /** Raw tokens of the tail suffix selected by the `tail` cap. */
  tailTokens: number
  /** Raw tokens of every protected node (tail cap + current user/step). */
  protectedTokens: number
  /** First turn index containing a protected node, for diagnostics. */
  tailStartIndex: number
  /** Contiguous runs of foldable turns (separated by protected nodes). */
  runs: FoldTurn[][]
  /** Whether the capped raw tail ended below half its budget. */
  tailBelowHalf: boolean
  /** Why the capped tail is under half its budget, when it is. */
  tailBelowHalfReason?: 'oversized-unit' | 'short-surface'
}

function nodeStep(node: FoldNode): number | undefined {
  const event = node.event
  if (event === undefined) return undefined
  const data = (event as { data?: unknown }).data
  if (typeof data !== 'object' || data === null) return undefined
  const step = (data as { step?: unknown }).step
  return typeof step === 'number' && Number.isFinite(step) ? step : undefined
}

function openedCalls(node: FoldNode): string[] {
  const event = node.event
  if (event === undefined) return []
  if (event.type === 'tool/call') {
    const data = event.data as { callId?: unknown }
    return typeof data.callId === 'string' ? [data.callId] : []
  }
  if (event.type === 'assistant/message') {
    const content = event.data.message?.content
    if (!Array.isArray(content)) return []
    const ids: string[] = []
    for (const block of content) {
      if (block?.type === 'tool-call' && typeof (block as { id?: unknown }).id === 'string') {
        ids.push((block as { id: string }).id)
      }
    }
    return ids
  }
  return []
}

function closedCalls(node: FoldNode): string[] {
  const event = node.event
  if (event === undefined || event.type !== 'tool/result') return []
  const data = event.data as {
    message?: { toolCallId?: unknown; source?: { callId?: unknown } }
  }
  const id = data.message?.toolCallId ?? data.message?.source?.callId
  return typeof id === 'string' ? [id] : []
}

function flatten(surface: readonly FoldTurn[]): FlatNode[] {
  const flat: FlatNode[] = []
  surface.forEach((turn, turnIndex) => {
    for (const node of turn.nodes) flat.push({ turnIndex, node })
  })
  return flat
}

function safeUnits(flat: readonly FlatNode[]): SafeUnit[] {
  const units: SafeUnit[] = []
  // Match calls to results that actually exist later on this surface. A call
  // whose result is missing (interrupted turn or replaced by a digest) is
  // dangling and must not hold every later node in one unit; a call whose
  // result IS present keeps both endpoints in the same unit even across
  // notices, steering messages or parallel calls (W137 review point 2/3).
  const totalResults = new Map<string, number>()
  for (const entry of flat) {
    for (const id of closedCalls(entry.node)) {
      totalResults.set(id, (totalResults.get(id) ?? 0) + 1)
    }
  }
  const seenResults = new Map<string, number>()
  const pending = new Map<string, number>()
  let pendingCount = 0
  let current: FlatNode[] = []
  let tokens = 0
  const flush = (): void => {
    if (current.length === 0) return
    units.push({ entries: current, tokens })
    current = []
    tokens = 0
  }
  for (const entry of flat) {
    if (pendingCount === 0 && current.length > 0) flush()
    current.push(entry)
    tokens += entry.node.tokens
    for (const id of openedCalls(entry.node)) {
      const remaining = (totalResults.get(id) ?? 0) - (seenResults.get(id) ?? 0)
      // Only a call that has a real result ahead of it needs to stay joined;
      // a repeated id keeps one pending slot per result still to come.
      if (remaining > 0) {
        pending.set(id, (pending.get(id) ?? 0) + 1)
        pendingCount += 1
      }
    }
    for (const id of closedCalls(entry.node)) {
      seenResults.set(id, (seenResults.get(id) ?? 0) + 1)
      const open = pending.get(id) ?? 0
      if (open > 0) {
        const next = open - 1
        pendingCount -= 1
        if (next === 0) pending.delete(id)
        else pending.set(id, next)
      }
    }
  }
  flush()
  return units
}

/**
 * Split a surface into protected and foldable runs.
 *
 * Protected: the newest raw tail up to `tail` tokens (capped), the current user
 * message, and the in-progress step of an open turn. Splits happen only at
 * safe boundaries: a tool call is never separated from its result. An
 * oversized protected unit may exceed `tail`, because cutting inside it is
 * forbidden; everything older than it is still foldable.
 */
export function analyzeTail(surface: readonly FoldTurn[], tail: number): TailAnalysis {
  const flat = flatten(surface)
  if (flat.length === 0) {
    return {
      tailTokens: 0, protectedTokens: 0, tailStartIndex: 0, runs: [],
      tailBelowHalf: false,
    }
  }
  const units = safeUnits(flat)
  const protectedEntry = new Set<number>()
  // Index each entry once so protecting a unit and the protected-token sum are
  // both linear in the surface (no flat.indexOf per node).
  const entryIndex = new Map<FlatNode, number>()
  flat.forEach((entry, index) => entryIndex.set(entry, index))
  const unitOfEntry = new Map<FlatNode, number>()
  units.forEach((unit, unitIndex) => {
    for (const entry of unit.entries) unitOfEntry.set(entry, unitIndex)
  })
  const protectUnit = (unitIndex: number): void => {
    const unit = units[unitIndex]
    if (unit === undefined) return
    for (const entry of unit.entries) {
      const index = entryIndex.get(entry)
      if (index !== undefined) protectedEntry.add(index)
    }
  }
  const protectEntry = (index: number): void => {
    const entry = flat[index]
    const unitIndex = entry === undefined ? undefined : unitOfEntry.get(entry)
    if (unitIndex !== undefined) protectUnit(unitIndex)
  }

  const cap = Math.max(0, Math.round(tail))
  let tailTokens = 0
  let stoppedByOversized = false
  let cappedOut = false
  if (cap > 0) {
    for (let unitIndex = units.length - 1; unitIndex >= 0; unitIndex -= 1) {
      if (tailTokens >= cap) { cappedOut = true; break }
      const unit = units[unitIndex]
      if (unit === undefined) continue
      // A single atomic unit larger than the remaining cap is left foldable
      // whole instead of exceeding the protected-tail cap or splitting a tool
      // call from its result; the suffix is contiguous so protection stops.
      if (tailTokens + unit.tokens > cap) { stoppedByOversized = true; break }
      protectUnit(unitIndex)
      tailTokens += unit.tokens
    }
  }

  // Never fold the current user message (the newest U node on the surface).
  let lastUser = -1
  for (let index = flat.length - 1; index >= 0; index -= 1) {
    if (flat[index]?.node.kind === 'U') { lastUser = index; break }
  }
  if (lastUser >= 0) protectEntry(lastUser)

  // Never fold the newest answer, even when its atomic unit exceeds the cap.
  let lastAnswer = -1
  for (let index = flat.length - 1; index >= 0; index -= 1) {
    if (flat[index]?.node.kind === 'R') { lastAnswer = index; break }
  }
  if (lastAnswer >= 0) protectEntry(lastAnswer)

  // Never fold the step in progress of an open turn.
  let openTurn = -1
  for (let index = surface.length - 1; index >= 0; index -= 1) {
    if (surface[index]?.finished === false) { openTurn = index; break }
  }
  if (openTurn >= 0) {
    const turnEntries: { index: number; step?: number }[] = []
    flat.forEach((entry, index) => {
      if (entry.turnIndex !== openTurn) return
      const step = nodeStep(entry.node)
      turnEntries.push(step === undefined ? { index } : { index, step })
    })
    const steps = turnEntries
      .map(entry => entry.step)
      .filter((step): step is number => step !== undefined)
    const maxStep = steps.length === 0 ? undefined : Math.max(...steps)
    if (maxStep === undefined) {
      for (const entry of turnEntries) protectEntry(entry.index)
    } else {
      const firstCurrent = turnEntries.find(entry => entry.step === maxStep)
      if (firstCurrent !== undefined) {
        for (const entry of turnEntries) {
          if (entry.index >= firstCurrent.index) protectEntry(entry.index)
        }
      } else {
        for (const entry of turnEntries) protectEntry(entry.index)
      }
    }
  }

  let protectedTokens = 0
  for (let index = 0; index < flat.length; index += 1) {
    if (protectedEntry.has(index)) protectedTokens += flat[index]?.node.tokens ?? 0
  }

  // Build contiguous foldable runs from atomic safe units. Units (a call plus
  // its result and any intervening nodes) are never split across a fold; units
  // inside one turn are merged into one turn slice as before.
  const runs: FoldTurn[][] = []
  let currentRun: FoldTurn[] = []
  let pendingTurn: { turnIndex: number; entries: FlatNode[] } | undefined
  const buildTurnSlice = (turnIndex: number, entries: FlatNode[]): FoldTurn | undefined => {
    const original = surface[turnIndex]
    if (original === undefined) return undefined
    const nodes = entries.map(entry => entry.node)
    const full = original.nodes.length === nodes.length
      && original.nodes.every((node, index) => node === nodes[index])
    const first = Number(nodes[0]?.seq ?? 0)
    const last = Number(nodes[nodes.length - 1]?.seq ?? 0)
    const events = original.events === undefined
      ? undefined
      : full
        ? original.events
        : original.events.filter(event => Number(event.seq) >= first && Number(event.seq) <= last)
    return {
      ...original,
      nodes,
      finished: true,
      ...events === undefined ? {} : { events },
    }
  }
  const buildCrossTurnSlice = (entries: FlatNode[]): FoldTurn | undefined => {
    const firstEntry = entries[0]
    const lastEntry = entries[entries.length - 1]
    if (firstEntry === undefined || lastEntry === undefined) return undefined
    const firstTurn = surface[firstEntry.turnIndex]
    const lastTurn = surface[lastEntry.turnIndex]
    if (firstTurn === undefined || lastTurn === undefined) return undefined
    const nodes = entries.map(entry => entry.node)
    const firstSeq = Number(nodes[0]?.seq ?? 0)
    const lastSeq = Number(nodes[nodes.length - 1]?.seq ?? 0)
    const turnIndexes = new Set(entries.map(entry => entry.turnIndex))
    const events: SessionEvent[] = []
    const seen = new Set<number>()
    for (const turnIndex of turnIndexes) {
      const original = surface[turnIndex]
      if (original?.events === undefined) continue
      for (const event of original.events) {
        const seq = Number(event.seq)
        if (seq < firstSeq || seq > lastSeq || seen.has(seq)) continue
        seen.add(seq)
        events.push(event)
      }
    }
    return {
      ...firstTurn,
      turn: firstTurn.turn,
      nodes,
      finished: true,
      ...(firstTurn.startedAt === undefined ? {} : { startedAt: firstTurn.startedAt }),
      ...(lastTurn.endedAt === undefined ? {} : { endedAt: lastTurn.endedAt }),
      events,
    }
  }
  const flushTurn = (): void => {
    if (pendingTurn === undefined) return
    const slice = buildTurnSlice(pendingTurn.turnIndex, pendingTurn.entries)
    if (slice !== undefined) currentRun.push(slice)
    pendingTurn = undefined
  }
  const flushRun = (): void => {
    flushTurn()
    if (currentRun.length > 0) runs.push(currentRun)
    currentRun = []
  }
  for (const unit of units) {
    const protectedUnit = unit.entries.some((entry) => {
      const index = entryIndex.get(entry)
      return index !== undefined && protectedEntry.has(index)
    })
    if (protectedUnit) {
      flushRun()
      continue
    }
    const turnIndexes = new Set(unit.entries.map(entry => entry.turnIndex))
    if (turnIndexes.size === 1) {
      const firstEntry = unit.entries[0]
      if (firstEntry === undefined) continue
      const turnIndex = firstEntry.turnIndex
      if (pendingTurn !== undefined && pendingTurn.turnIndex === turnIndex) {
        pendingTurn.entries.push(...unit.entries)
      } else {
        flushTurn()
        pendingTurn = { turnIndex, entries: [...unit.entries] }
      }
    } else {
      flushTurn()
      const slice = buildCrossTurnSlice(unit.entries)
      if (slice !== undefined) currentRun.push(slice)
    }
  }
  flushRun()

  let tailStartIndex = surface.length
  for (let index = 0; index < flat.length; index += 1) {
    if (protectedEntry.has(index)) {
      const entry = flat[index]
      if (entry !== undefined) tailStartIndex = Math.min(tailStartIndex, entry.turnIndex)
      break
    }
  }
  const tailBelowHalf = cap > 0 && tailTokens < cap / 2
  const tailBelowHalfReason = !tailBelowHalf
    ? undefined
    : stoppedByOversized
      ? 'oversized-unit' as const
      : !cappedOut && tailTokens === cap ? undefined : 'short-surface' as const
  return {
    tailTokens, protectedTokens, tailStartIndex, runs, tailBelowHalf,
    ...tailBelowHalfReason === undefined ? {} : { tailBelowHalfReason },
  }
}

/**
 * Find the index where the protected L5 tail begins.
 *
 * Mirrors {@link planDigest}: the newest turns are protected until they cover
 * the raw `tail` budget, capped at safe boundaries so an oversized turn can be
 * split. The current user message and open step stay protected too.
 */
export function tailStartIndex(surface: readonly FoldTurn[], tail: number): number {
  return analyzeTail(surface, tail).tailStartIndex
}

/**
 * Raw tokens that survive every fold: capped tail, current user message, and
 * the in-progress step of an open turn.
 */
export function protectedTailTokens(surface: readonly FoldTurn[], tail: number): number {
  return analyzeTail(surface, tail).protectedTokens
}

/**
 * Plan the oldest foldable span whose fold brings the projected working set
 * to `target`.
 *
 * Only finished (or safe completed slices of open) turns are eligible; the
 * protected tail is never folded. A fold spans one contiguous foldable run, so
 * a protected node is never crossed. The cut prefers the smallest task-unit
 * boundary at or after the token target when it still reaches the target.
 */
export function planFold(surface: readonly FoldTurn[], budget: FoldBudget): FoldPlan {
  const overhead = Math.max(0, Math.round(budget.overheadTokens ?? 0))
  const totalTokens = spanTokens(surface) + overhead
  const analysis = analyzeTail(surface, budget.tail)
  const allFoldable = analysis.runs.flat()
  const l4Tokens = spanTokens(allFoldable)
  const base = {
    workingSetTokens: totalTokens,
    l4Tokens,
    target: budget.target,
    tailStartIndex: analysis.tailStartIndex,
    tailTokens: analysis.tailTokens,
    protectedTokens: analysis.protectedTokens,
  }
  if (totalTokens <= budget.target) {
    return {
      ...base, spans: [], reason: 'already-below-target', rawTokens: 0,
      compartmentTokens: 0, projectedWorkingSet: totalTokens,
    }
  }
  if (analysis.runs.length === 0) {
    return {
      ...base, spans: [], reason: 'no-l4', rawTokens: 0,
      compartmentTokens: 0, projectedWorkingSet: totalTokens,
    }
  }

  const options = {
    ...budget.detReportChars === undefined ? {} : { detReportChars: budget.detReportChars },
    ...budget.pasteKeepChars === undefined ? {} : { pasteKeepChars: budget.pasteKeepChars },
    ...budget.factsTokens === undefined ? {} : { factsTokens: budget.factsTokens },
    ...budget.tokenScale === undefined ? {} : { tokenScale: budget.tokenScale },
  }
  const spans: FoldSpan[] = []
  let accumulatedRaw = 0
  let accumulatedProjected = 0
  for (const run of analysis.runs) {
    if (totalTokens - accumulatedRaw + accumulatedProjected <= budget.target) break
    const estimator = createCompartmentEstimator(options)
    const prefixEstimates: number[] = []
    let runRaw = 0
    let needed = run.length
    let runReached = false
    for (let count = 1; count <= run.length; count += 1) {
      const turn = run[count - 1]
      if (turn === undefined) continue
      runRaw += turnTokens(turn)
      estimator.add(turn)
      const projected = estimator.tokens()
      prefixEstimates[count] = projected
      if (totalTokens - (accumulatedRaw + runRaw) + (accumulatedProjected + projected) <= budget.target) {
        needed = count
        runReached = true
        break
      }
    }
    // Prefer the smallest task-unit boundary at or after `needed` when the
    // whole accumulated selection still lands on the target.
    let cutIndex = needed
    let cut: TaskUnitCut | undefined
    if (runReached) {
      for (let index = needed - 1; index < run.length; index += 1) {
        const turn = run[index]
        if (turn === undefined) continue
        const kind = taskUnitCut(turn, run[index - 1])
        if (kind !== undefined) {
          const candidateTurns = run.slice(0, index + 1)
          const candidateRaw = spanTokens(candidateTurns)
          const candidateProjected = estimateCompartmentTokens(candidateTurns, options)
          if (totalTokens - (accumulatedRaw + candidateRaw)
            + (accumulatedProjected + candidateProjected) <= budget.target) {
            cutIndex = index + 1
            cut = kind
          }
          break
        }
      }
    }
    const turns = run.slice(0, cutIndex)
    const rawTokens = spanTokens(turns)
    const projected = prefixEstimates[cutIndex] ?? estimateCompartmentTokens(turns, options)
    const fromSeq = firstSeq(turns)
    const toSeq = lastSeq(turns)
    if (fromSeq === undefined || toSeq === undefined) continue
    // A run whose compartment costs at least what it removes cannot help the
    // target or pressure; never fold negative reclaim history (W137 review).
    if (rawTokens <= projected) continue
    spans.push({
      turns,
      fromTurn: turns[0]?.turn ?? 0,
      toTurn: turns[turns.length - 1]?.turn ?? 0,
      fromSeq,
      toSeq,
      seqs: collectSeqs(turns),
      rawTokens,
      projectedTokens: projected,
      ...cut === undefined ? {} : { cut },
    })
    accumulatedRaw += rawTokens
    accumulatedProjected += projected
    if (totalTokens - accumulatedRaw + accumulatedProjected <= budget.target) {
      break
    }
    // The whole run was not enough; continue with the next (newer) foldable
    // run so one fold transaction does not stop short of the target.
  }
  if (spans.length === 0) {
    return {
      ...base, spans: [], reason: 'no-progress', rawTokens: 0,
      compartmentTokens: 0, projectedWorkingSet: totalTokens,
    }
  }
  const combinedTurns = spans.flatMap(span => [...span.turns])
  const combinedSeqs = spans.flatMap(span => [...span.seqs])
  const combined: FoldSpan = {
    turns: combinedTurns,
    fromTurn: spans[0]?.fromTurn ?? 0,
    toTurn: spans[spans.length - 1]?.toTurn ?? 0,
    fromSeq: spans[0]?.fromSeq ?? (0 as SessionSeq),
    toSeq: spans[spans.length - 1]?.toSeq ?? (0 as SessionSeq),
    seqs: combinedSeqs as SessionSeq[],
    rawTokens: accumulatedRaw,
    projectedTokens: accumulatedProjected,
    ...(spans.length === 1 && spans[0]?.cut !== undefined ? { cut: spans[0].cut } : {}),
  }
  const projectedWorkingSet = projectedWorkingSetOf(totalTokens, accumulatedRaw, accumulatedProjected)
  return {
    ...base,
    spans,
    span: combined,
    reason: 'target',
    rawTokens: accumulatedRaw,
    compartmentTokens: accumulatedProjected,
    projectedWorkingSet,
  }
}

function projectedWorkingSetOf(totalTokens: number, rawTokens: number, projected: number): number {
  return Math.max(0, totalTokens - rawTokens + projected)
}

/** The Keeper's input budget for one answering member (D3 §4 M3). */
export function keeperInputBudget(
  memberWindow: number,
  inputBudgetRatio = 0.5,
  promptOverheadTokens = 0,
): number {
  const window = Number.isFinite(memberWindow) ? Math.max(0, memberWindow) : 0
  return Math.max(1, Math.floor(window * inputBudgetRatio - Math.max(0, promptOverheadTokens)))
}

/** Split a turn that is larger than the whole budget into node slices. */
function splitOversizedTurn(turn: FoldTurn, budget: number): FoldTurn[] {
  const slices: FoldTurn[] = []
  let nodes: FoldTurn['nodes'][number][] = []
  let tokens = 0
  const flush = (): void => {
    if (nodes.length === 0) return
    slices.push({ ...turn, nodes })
    nodes = []
    tokens = 0
  }
  for (const node of turn.nodes) {
    if (nodes.length > 0 && tokens + node.tokens > budget) flush()
    nodes.push(node)
    tokens += node.tokens
  }
  flush()
  return slices
}

function chunkOf(index: number, turns: readonly FoldTurn[]): FoldChunk {
  const fromSeq = firstSeq(turns) ?? (0 as SessionSeq)
  const toSeq = lastSeq(turns) ?? fromSeq
  return {
    index,
    turns,
    fromSeq,
    toSeq,
    seqs: collectSeqs(turns),
    tokens: spanTokens(turns),
  }
}

/**
 * Split a span into chunks that each fit `keeperInputBudget` tokens.
 *
 * A single oversized turn is split by nodes; a node larger than the budget
 * becomes a chunk of its own. Calling again with a smaller budget re-chunks the
 * same span, exactly as D3 §9 requires for a smaller failing-over member.
 */
export function chunkSpan(span: FoldSpan, keeperInputBudget: number): FoldChunk[] {
  const budget = Math.max(1, Math.floor(keeperInputBudget))
  const chunks: FoldChunk[] = []
  let pending: FoldTurn[] = []
  let pendingTokens = 0
  const flush = (): void => {
    if (pending.length === 0) return
    chunks.push(chunkOf(chunks.length, pending))
    pending = []
    pendingTokens = 0
  }
  const pushTurn = (turn: FoldTurn): void => {
    const tokens = turnTokens(turn)
    if (tokens > budget) {
      flush()
      for (const slice of splitOversizedTurn(turn, budget)) {
        chunks.push(chunkOf(chunks.length, [slice]))
      }
      return
    }
    if (pending.length > 0 && pendingTokens + tokens > budget) flush()
    pending.push(turn)
    pendingTokens += tokens
  }
  for (const turn of span.turns) pushTurn(turn)
  flush()
  return chunks
}
