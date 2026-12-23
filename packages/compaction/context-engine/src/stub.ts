/**
 * L5 in-turn tool-result stubbing (D3 §2.1).
 *
 * A long autonomous turn keeps its raw tail bounded by replacing the oldest
 * tool results with one deterministic stub line each. The newest
 * `tailToolKeep` results stay verbatim, an unresolved error stays verbatim,
 * and U/R/S/K/X are never touched. Stubbing is batched exactly like a digest:
 * it only engages when the token surplus of the eligible results reaches
 * `digestBatch`. The planner is pure and idempotent; applying the returned
 * entries and planning again yields no further stubs.
 *
 * @module @deepseek-ai/dsh-context-engine/stub
 */

import {
  createToolResultMessage,
  type Message,
} from '@deepseek-ai/dsh-llm'
import type { SessionEvent, SessionSeq } from '@deepseek-ai/dsh-session'
import type { DigestNode, DigestTurn } from './digest.ts'

/** Budget input for {@link planTailStub}. */
export interface TailStubBudget {
  /** Newest tool results kept verbatim across the whole surface. */
  tailToolKeep: number
  /** Minimum token surplus that makes a stub batch worthwhile. */
  digestBatch: number
}

/** Options for {@link planTailStub}. */
export interface TailStubOptions {
  /** Error seqs already resolved by a later turn; only these may be stubbed. */
  resolvedErrorSeqs?: ReadonlySet<SessionSeq>
  /**
   * Results already committed to an earlier batch. A live caller keeps this
   * set between requests so a new batch only counts *pending* surplus.
   */
  stubbedSeqs?: ReadonlySet<SessionSeq>
  /** Arguments summary bound (characters); defaults to 48. */
  argsMaxChars?: number
  /** Provider-truth scale for the rendered stub text (default 1). */
  tokenScale?: number
}

/** One planned tool-result stub. */
export interface TailStubEntry {
  /** Turn that owns the result. */
  turn: number
  /** Original surface seq of the tool result. */
  seq: SessionSeq
  /** Replacement tool-role message carrying the stub line. */
  message: Message
  /** Rendered stub line. */
  text: string
  /** Lineage: exactly the original seq. */
  sourceEventSeqs: SessionSeq[]
  /** Raw price of the original result. */
  tokensBefore: number
  /** Approximate price of the stub message. */
  tokensAfter: number
  /** `tokensBefore - tokensAfter`. */
  savedTokens: number
}

/** Result of planning one L5 stub batch. */
export interface TailStubPlan {
  /** Entries to apply; empty when the batch threshold was not reached. */
  stubs: readonly TailStubEntry[]
  /** Tool results that were candidates (not already stubbed). */
  candidates: number
  /** Candidates left verbatim as the newest tail. */
  kept: number
  /** Candidates that would be stubbed once the batch threshold is met. */
  eligible: number
  /** Raw tokens the eligible results would remove. */
  stubTokens: number
  /** Approximate tokens the stubs themselves add. */
  replacementTokens: number
  /** `stubTokens - replacementTokens`. */
  surplusTokens: number
  /** Batch threshold applied. */
  batch: number
  /** Whether the surplus reached the batch threshold. */
  applied: boolean
}

const STUB_PREFIX = '[tool '

function textOf(message: Message | undefined): string {
  if (message === undefined) return ''
  return message.content
    .filter(block => block.type === 'text')
    .map(block => block.text)
    .join('\n')
}

function estimateTextTokens(text: string): number {
  return Math.ceil(text.length / 4)
}

function countLines(text: string): number {
  if (text.length === 0) return 0
  let lines = 1
  for (let index = 0; index < text.length; index += 1) {
    if (text[index] === '\n') lines += 1
  }
  return lines
}

function isToolResultNode(node: DigestNode): boolean {
  return node.message?.role === 'tool'
}

function classAllowed(node: DigestNode, options: TailStubOptions): boolean {
  if (node.class === 'T') return true
  if (node.class !== 'E') return false
  // An unresolved error stays verbatim; a resolved one may join the stub batch.
  return options.resolvedErrorSeqs?.has(node.seq) === true
}

interface CallFacts {
  name: string
  arguments: string
}

/** Index the turn's tool calls by call id, so a result can name its call. */
function callIndex(events: readonly SessionEvent[] | undefined): Map<string, CallFacts> {
  const index = new Map<string, CallFacts>()
  if (events === undefined) return index
  for (const event of events) {
    if (event.type !== 'tool/call') continue
    index.set(event.data.callId, { name: event.data.name, arguments: event.data.arguments })
  }
  return index
}

function firstLine(value: string): string {
  return value.split('\n', 1)[0]?.trim() ?? ''
}

function argumentSummary(raw: string | undefined, maxChars: number): string {
  if (raw === undefined) return ''
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    parsed = undefined
  }
  const record = parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
    ? parsed as Record<string, unknown>
    : undefined
  const direct = record === undefined
    ? undefined
    : record['command'] ?? record['cmd'] ?? record['file_path'] ?? record['filePath']
      ?? record['path'] ?? record['pattern'] ?? record['query']
  const summary = typeof direct === 'string'
    ? firstLine(direct)
    : record === undefined ? firstLine(raw) : Object.keys(record).join(',')
  return summary.length > maxChars ? `${summary.slice(0, maxChars - 1)}…` : summary
}

/** Render the deterministic stub line for one tool result. */
export function stubLine(
  seq: SessionSeq,
  message: Message,
  tokens: number,
  call: CallFacts | undefined,
  isError: boolean,
  argsMaxChars = 48,
): string {
  const text = textOf(message)
  const name = call?.name ?? 'tool'
  const args = argumentSummary(call?.arguments, argsMaxChars)
  const lines = countLines(text)
  const status = isError ? 'error' : 'ok'
  const head = args.length === 0 ? `[tool ${name}` : `${STUB_PREFIX}${name} · ${args}`
  return `${head} · ${String(lines)} lines/${String(tokens)} tok · ${status} · → expand seq ${String(seq)}]`
}

function stubMessageFor(node: DigestNode, text: string): Message {
  const message = node.message
  if (message?.role !== 'tool') return message as Message
  return createToolResultMessage({
    callId: message.toolCallId,
    content: [{ type: 'text', text }],
    isError: message.isError === true,
  })
}

function resultIsError(node: DigestNode): boolean {
  const event = node.event
  if (event?.type === 'tool/result') {
    return event.data.error !== undefined || event.data.message.isError === true
  }
  return node.message?.role === 'tool' && node.message.isError === true
}

/**
 * Plan the L5 in-turn stub batch over a surface, oldest to newest.
 *
 * The newest `tailToolKeep` tool results stay verbatim anywhere on the surface;
 * every older eligible result (successful, or an error already resolved) is
 * stubbed. Nothing is emitted unless the resulting token surplus reaches
 * `digestBatch`, so results collect into one batch instead of rewriting the
 * prefix on every request. Passing `stubbedSeqs` from an earlier batch makes
 * the pending surplus start from zero.
 */
export function planTailStub(
  surface: readonly DigestTurn[],
  budget: TailStubBudget,
  options: TailStubOptions = {},
): TailStubPlan {
  interface Candidate {
    turn: number
    node: DigestNode
    call: CallFacts | undefined
  }
  const candidates: Candidate[] = []
  for (const turn of surface) {
    const calls = callIndex(turn.events)
    for (const node of turn.nodes) {
      if (node.stubbed === true) continue
      if (options.stubbedSeqs?.has(node.seq) === true) continue
      if (!isToolResultNode(node)) continue
      if (!classAllowed(node, options)) continue
      const callId = node.message?.role === 'tool' ? node.message.toolCallId : undefined
      candidates.push({
        turn: turn.turn,
        node,
        call: callId === undefined ? undefined : calls.get(callId),
      })
    }
  }

  const tokenScale = options.tokenScale ?? 1
  const tailToolKeep = Math.max(0, Math.floor(budget.tailToolKeep))
  const kept = Math.min(tailToolKeep, candidates.length)
  const eligible = candidates.slice(0, candidates.length - kept)
  const argsMaxChars = options.argsMaxChars ?? 48

  const stubs: TailStubEntry[] = []
  let stubTokens = 0
  let replacementTokens = 0
  for (const candidate of eligible) {
    const text = stubLine(
      candidate.node.seq,
      candidate.node.message as Message,
      candidate.node.tokens,
      candidate.call,
      resultIsError(candidate.node),
      argsMaxChars,
    )
    const tokensAfter = Math.max(1, Math.round(estimateTextTokens(text) * tokenScale))
    stubTokens += candidate.node.tokens
    replacementTokens += tokensAfter
    stubs.push({
      turn: candidate.turn,
      seq: candidate.node.seq,
      message: stubMessageFor(candidate.node, text),
      text,
      sourceEventSeqs: [candidate.node.seq],
      tokensBefore: candidate.node.tokens,
      tokensAfter,
      savedTokens: Math.max(0, candidate.node.tokens - tokensAfter),
    })
  }

  const surplusTokens = Math.max(0, stubTokens - replacementTokens)
  const batch = Math.max(0, Math.floor(budget.digestBatch))
  const applied = stubs.length > 0 && surplusTokens >= batch
  return {
    stubs: applied ? stubs : [],
    candidates: candidates.length,
    kept,
    eligible: eligible.length,
    stubTokens,
    replacementTokens,
    surplusTokens,
    batch,
    applied,
  }
}
