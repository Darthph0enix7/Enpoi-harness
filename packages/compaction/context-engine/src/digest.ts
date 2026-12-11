/**
 * Turn digest (M2, D3 §2.1–2.2).
 *
 * A finished turn collapses to: U verbatim (with the paste head+pointer rule),
 * one deterministic trace line, unresolved error lines, the final report R, and
 * subagent settlements S. The replacement messages cite every consumed event
 * seq, so a reader can prove nothing silently disappeared.
 *
 * @module @deepseek-ai/dsh-context-engine/digest
 */

import {
  createAssistantMessage,
  createUserMessage,
  type ContentBlock,
  type Message,
} from '@deepseek-ai/dsh-llm'
import type { SessionEvent, SessionSeq } from '@deepseek-ai/dsh-session'
import type { RetentionClass } from './classify.ts'
import { buildErrorLine } from './errors.ts'
import { buildTraceLine, traceTurnFromEvents, type TraceLineOptions } from './trace.ts'

/** One node handed to the digest planner/builder. */
export interface DigestNode {
  seq: SessionSeq
  class: RetentionClass
  /** Derived model message, when the event produces one. */
  message?: Message
  /** Token price supplied by the caller's meter. */
  tokens: number
  /** Original event, for trace and error extraction. */
  event?: SessionEvent
  /** Set once an L5 stub has replaced this node; planners skip it. */
  stubbed?: boolean
}

/** One finished (or in-flight) turn on the surface. */
export interface DigestTurn {
  turn: number
  nodes: readonly DigestNode[]
  /** Whether the turn has ended. */
  finished: boolean
  startedAt?: number
  endedAt?: number
  /** Raw turn events, used to build the trace line when supplied. */
  events?: readonly SessionEvent[]
  /** Pre-built trace line; overrides event-derived tracing. */
  traceLine?: string
}

/** One replacement message plus the class that produced it. */
export interface DigestEntry {
  kind: 'U' | 'S' | 'R' | 'trace' | 'error'
  message: Message
  sourceEventSeqs: SessionSeq[]
}

/** Digest output for one turn. */
export interface TurnDigestResult {
  turn: number
  messages: Message[]
  entries: DigestEntry[]
  /** Every seq this digest shadows. */
  sourceEventSeqs: SessionSeq[]
  /** Nodes that stay live (K/X) and therefore are not shadowed. */
  keptSeqs: SessionSeq[]
  /** Approximate tokens removed vs. the raw turn nodes. */
  savedTokens: number
}

/** Options for {@link turnDigest}. */
export interface TurnDigestOptions {
  /** Explicit trace line override for already-built traces. */
  traceLine?: string
  /** Paste bound from `context.compartments.pasteKeepChars`. */
  pasteKeepChars?: number
  /** Trace bound from `context.budget`/D3. */
  traceMaxChars?: number
  /** Seqs of errors already resolved by a later turn. */
  resolvedErrorSeqs?: ReadonlySet<SessionSeq>
  /** Additional trace rendering options. */
  trace?: TraceLineOptions
  /**
   * Compact recorder-facts line (commits, files, tests, fixes) derived from the
   * turn's raw events. It is emitted as a second trace entry so a digest never
   * loses an identifier to the 600-char trace bound.
   */
  factsLine?: string
}

/** Budget input for {@link planDigest}. */
export interface DigestBudget {
  /** Raw-tail (L5) token budget. */
  tail: number
  /** Minimum collapsible surplus that makes a batch worthwhile. */
  digestBatch: number
}

/** Plan over the current surface. */
export interface DigestPlan {
  /** Turns selected for digestion, oldest first. */
  selected: readonly DigestTurn[]
  /** Finished turns older than the tail that could be digested. */
  eligible: readonly DigestTurn[]
  /** Surplus tokens the selected turns can collapse. */
  collapsibleTokens: number
  /** Index in `surface` where the protected tail begins. */
  tailStartIndex: number
  /** Total token price of the surface. */
  totalTokens: number
}

const LIVE_CLASSES = new Set<RetentionClass>(['K', 'X'])
const COLLAPSIBLE_CLASSES = new Set<RetentionClass>(['N', 'T', 'E'])

function textOf(message: Message | undefined): string {
  if (message === undefined) return ''
  return message.content
    .filter(block => block.type === 'text')
    .map(block => block.text)
    .join('\n')
}

function userMessage(text: string): Message {
  const content: ContentBlock[] = text.length === 0 ? [] : [{ type: 'text', text }]
  return createUserMessage({ content, source: { kind: 'user' } })
}

function assistantMessage(text: string): Message {
  return createAssistantMessage({
    content: text.length === 0 ? [] : [{ type: 'text', text }],
    source: { provider: 'context-engine', model: 'turn-digest' },
  })
}

/** Apply the paste rule: keep the head and a deterministic pointer. */
export function pasteHead(text: string, keepChars: number, seq: SessionSeq): string {
  if (text.length <= keepChars) return text
  const head = text.slice(0, keepChars)
  return `${head}\n\n[… ${String(text.length - keepChars)} chars omitted; ctx_expand seq ${String(seq)}]`
}

function traceFor(turn: DigestTurn, options: TurnDigestOptions): string {
  if (options.traceLine !== undefined) return options.traceLine
  if (turn.traceLine !== undefined) return turn.traceLine
  const traceOptions: TraceLineOptions = {
    ...options.trace,
    ...options.traceMaxChars === undefined ? {} : { maxChars: options.traceMaxChars },
  }
  if (turn.events !== undefined) return buildTraceLine(traceTurnFromEvents(turn.turn, turn.events), traceOptions)
  return buildTraceLine({
    turn: turn.turn,
    ...turn.startedAt === undefined ? {} : { startedAt: turn.startedAt },
    ...turn.endedAt === undefined ? {} : { endedAt: turn.endedAt },
  }, traceOptions)
}

function errorLineOf(node: DigestNode, turn: number): string {
  const event = node.event
  const output = textOf(node.message)
  const error = event?.type === 'tool/result' && event.data.error !== undefined
    ? event.data.error
    : undefined
  const files = [...new Set(Array.from(
    output.matchAll(/(?:^|\s)([\w./@-]+\.(?:[cm]?[jt]sx?|go|py|rs|java|rb|php|cs|c|cc|cpp|h|hpp|swift|kt))(?::\d+)?/gmu),
    match => match[1],
  ).filter((value): value is string => value !== undefined))]
  const command = event?.type === 'tool/call' ? commandOf(event.data.arguments) : undefined
  return buildErrorLine({
    id: String(node.seq),
    turn,
    tool: event?.type === 'tool/call' ? event.data.name : 'tool',
    ...command === undefined ? {} : { command },
    output: error?.reason ?? output,
    files,
  })
}

function commandOf(raw: string): string | undefined {
  try {
    const value = JSON.parse(raw) as Record<string, unknown>
    return typeof value['command'] === 'string' ? value['command'] : undefined
  } catch {
    return undefined
  }
}

/**
 * Collapse one turn into replacement messages.
 *
 * U and S stay verbatim (U obeys the paste rule). The trace line is always
 * present. Only unresolved E nodes emit error lines. R is the final assistant
 * report. N and T disappear into the trace. K and X are never shadowed.
 */
export function turnDigest(turn: DigestTurn, options: TurnDigestOptions = {}): TurnDigestResult {
  const pasteKeepChars = options.pasteKeepChars ?? 2_000
  const entries: DigestEntry[] = []
  const sourceEventSeqs: SessionSeq[] = []
  const keptSeqs: SessionSeq[] = []
  let savedTokens = 0

  const trace = traceFor(turn, options)
  if (trace.length > 0) {
    entries.push({ kind: 'trace', message: userMessage(trace), sourceEventSeqs: [] })
  }
  if (options.factsLine !== undefined && options.factsLine.length > 0) {
    entries.push({ kind: 'trace', message: userMessage(options.factsLine), sourceEventSeqs: [] })
  }

  for (const node of turn.nodes) {
    if (LIVE_CLASSES.has(node.class)) {
      keptSeqs.push(node.seq)
      continue
    }
    sourceEventSeqs.push(node.seq)
    savedTokens += node.tokens
    const text = textOf(node.message)
    switch (node.class) {
      case 'U':
        entries.push({
          kind: 'U',
          message: userMessage(pasteHead(text, pasteKeepChars, node.seq)),
          sourceEventSeqs: [node.seq],
        })
        break
      case 'S':
        entries.push({ kind: 'S', message: userMessage(text), sourceEventSeqs: [node.seq] })
        break
      case 'R':
        entries.push({ kind: 'R', message: assistantMessage(text), sourceEventSeqs: [node.seq] })
        break
      case 'E':
        if (options.resolvedErrorSeqs?.has(node.seq) !== true) {
          const line = errorLineOf(node, turn.turn)
          entries.push({ kind: 'error', message: userMessage(line), sourceEventSeqs: [node.seq] })
        }
        break
      default:
        // N/T/E resolve into the trace line; resolved E already collapsed.
        break
    }
  }

  const messages = entries.map(entry => entry.message)
  // A trace-only digest still costs tokens; the caller's meter prices the
  // result. `savedTokens` is the raw node price consumed by the replacement.
  const replacementTokens = messages.reduce((total, message) => total + estimateTextTokens(message), 0)
  return {
    turn: turn.turn,
    messages,
    entries,
    sourceEventSeqs,
    keptSeqs,
    savedTokens: Math.max(0, savedTokens - replacementTokens),
  }
}

function estimateTextTokens(message: Message): number {
  return Math.ceil(textOf(message).length / 4)
}

/**
 * Plan a digest batch.
 *
 * The newest turns are protected as the raw tail: walk backwards until the
 * tail budget is covered. Only finished turns older than that are eligible.
 * When their collapsible surplus reaches `digestBatch`, all eligible turns are
 * selected; a caller applies the plan at a step boundary, never mid-request.
 */
export function planDigest(surface: readonly DigestTurn[], budget: DigestBudget): DigestPlan {
  const totalTokens = surface.reduce((total, turn) => total + turn.nodes.reduce((sum, node) => sum + node.tokens, 0), 0)
  let accumulated = 0
  let tailStartIndex = surface.length
  for (let index = surface.length - 1; index >= 0; index -= 1) {
    const turn = surface[index]
    if (turn === undefined) continue
    const tokens = turn.nodes.reduce((sum, node) => sum + node.tokens, 0)
    if (accumulated + tokens > budget.tail && accumulated > 0) {
      tailStartIndex = index + 1
      break
    }
    accumulated += tokens
    tailStartIndex = index
    if (accumulated >= budget.tail) {
      tailStartIndex = index
      break
    }
  }
  const eligible = surface.slice(0, tailStartIndex).filter(turn => turn.finished)
  const collapsibleTokens = eligible.reduce((total, turn) => total + turn.nodes
    .filter(node => COLLAPSIBLE_CLASSES.has(node.class))
    .reduce((sum, node) => sum + node.tokens, 0), 0)
  const selected = collapsibleTokens >= budget.digestBatch ? eligible : []
  return { selected, eligible, collapsibleTokens, tailStartIndex, totalTokens }
}
