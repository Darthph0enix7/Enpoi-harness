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

import type { SessionSeq } from '@deepseek-ai/dsh-session'
import { estimateCompartmentTokens } from './deterministic.ts'
import {
  collectSeqs,
  firstSeq,
  lastSeq,
  spanTokens,
  turnTokens,
  type FoldChunk,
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
  /** Fixed layers (system, tools, board, Keeper block) priced into the target. */
  overheadTokens?: number
}

/** Reason a fold plan produced (or skipped) a span. */
export type FoldPlanReason = 'target' | 'already-below-target' | 'no-l4' | 'no-progress'

/** Result of {@link planFold}. */
export interface FoldPlan {
  /** Chosen span, absent when no fold is needed or possible. */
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

/**
 * Find the index where the protected L5 tail begins.
 *
 * Mirrors {@link planDigest}: the newest turns are protected until they cover
 * the raw `tail` budget.
 */
export function tailStartIndex(surface: readonly FoldTurn[], tail: number): number {
  let accumulated = 0
  let index = surface.length
  while (index > 0) {
    const turn = surface[index - 1]
    if (turn === undefined) break
    const tokens = turnTokens(turn)
    if (accumulated + tokens > tail && accumulated > 0) break
    accumulated += tokens
    index -= 1
    if (accumulated >= tail) break
  }
  return index
}

/**
 * Plan the oldest L4 span whose fold brings the projected working set to
 * `target`.
 *
 * Only finished turns before the L5 tail are eligible. The cut is moved to the
 * smallest preferred task-unit boundary at or after the token target so the
 * fold never breaks a task unit in half.
 */
export function planFold(surface: readonly FoldTurn[], budget: FoldBudget): FoldPlan {
  const overhead = Math.max(0, Math.round(budget.overheadTokens ?? 0))
  const totalTokens = spanTokens(surface) + overhead
  const l5Start = tailStartIndex(surface, budget.tail)
  const l4 = surface.slice(0, l5Start).filter(turn => turn.finished)
  const l4Tokens = spanTokens(l4)
  const base = {
    workingSetTokens: totalTokens,
    l4Tokens,
    target: budget.target,
    tailStartIndex: l5Start,
  }
  if (totalTokens <= budget.target) {
    return { ...base, reason: 'already-below-target', rawTokens: 0, compartmentTokens: 0, projectedWorkingSet: totalTokens }
  }
  if (l4.length === 0) {
    return { ...base, reason: 'no-l4', rawTokens: 0, compartmentTokens: 0, projectedWorkingSet: totalTokens }
  }

  const options = {
    ...budget.detReportChars === undefined ? {} : { detReportChars: budget.detReportChars },
    ...budget.pasteKeepChars === undefined ? {} : { pasteKeepChars: budget.pasteKeepChars },
  }
  let needed = l4.length
  let reached = false
  for (let count = 1; count <= l4.length; count += 1) {
    const prefix = l4.slice(0, count)
    const raw = spanTokens(prefix)
    const projected = estimateCompartmentTokens(prefix, options)
    if (totalTokens - raw + projected <= budget.target) {
      needed = count
      reached = true
      break
    }
  }

  // Prefer the smallest task-unit boundary at or after `needed`.
  let cutIndex = needed
  let cut: TaskUnitCut | undefined
  for (let index = needed - 1; index < l4.length; index += 1) {
    const turn = l4[index]
    if (turn === undefined) continue
    const kind = taskUnitCut(turn, l4[index - 1])
    if (kind !== undefined) {
      cutIndex = index + 1
      cut = kind
      break
    }
  }

  let turns = l4.slice(0, cutIndex)
  let rawTokens = spanTokens(turns)
  let projected = estimateCompartmentTokens(turns, options)
  // When the fixed layers plus the protected tail exceed the target, folding
  // L4 alone cannot reach it (W92). Reach the target by also compacting the
  // oldest finished tail turns, one at a time, stopping as soon as the
  // projection reaches the target (so the newest turns stay raw whenever the
  // target allows it). A real L4 span is still required so an all-tail surface
  // keeps the historical no-l4 result.
  if (!reached && projected > 0 && totalTokens - rawTokens + projected > budget.target) {
    const tailTurns = surface.slice(l5Start).filter(turn => turn.finished)
    for (const tailTurn of tailTurns) {
      const candidate = [...turns, tailTurn]
      const nextRaw = spanTokens(candidate)
      const nextProjected = estimateCompartmentTokens(candidate, options)
      turns = candidate
      rawTokens = nextRaw
      projected = nextProjected
      if (totalTokens - rawTokens + projected <= budget.target) break
    }
  }
  const fromSeq = firstSeq(turns)
  const toSeq = lastSeq(turns)
  if (fromSeq === undefined || toSeq === undefined) {
    return { ...base, reason: 'no-progress', rawTokens: 0, compartmentTokens: 0, projectedWorkingSet: totalTokens }
  }
  const span: FoldSpan = {
    turns,
    fromTurn: turns[0]?.turn ?? 0,
    toTurn: turns[turns.length - 1]?.turn ?? 0,
    fromSeq,
    toSeq,
    seqs: collectSeqs(turns),
    rawTokens,
    projectedTokens: projected,
    ...cut === undefined ? {} : { cut },
  }
  return {
    ...base,
    span,
    reason: 'target',
    rawTokens,
    compartmentTokens: projected,
    projectedWorkingSet: Math.max(0, totalTokens - rawTokens + projected),
  }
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
