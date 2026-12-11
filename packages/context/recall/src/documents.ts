/**
 * Recall chunk builders. Each indexed source becomes one or more
 * {@link RecallChunk} rows: user messages, final reports, ledger entries,
 * compartments, keeper versions, board versions and memory facts are embedded;
 * trace/error lines are FTS-only; raw tool bodies are never indexed (D3 §7.1).
 * Text is redacted before it reaches either the FTS index or the embedder.
 *
 * @module @deepseek-ai/dsh-context-recall/documents
 */

import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { contentText } from './text.ts'
import type {
  BoardVersion,
  CompartmentRecord,
  KeeperBlockVersion,
  LedgerEntry,
} from '@deepseek-ai/dsh-context-store'
import { chunkText, chunkUserMessage, DEFAULT_CHUNK_TOKENS } from './chunk.ts'
import { redactSecrets } from './redact.ts'

/** Source families the recall index understands (D3 §7.1 plus memory facts). */
export type RecallSource =
  | 'ledger'
  | 'compartment'
  | 'board'
  | 'keeper'
  | 'user-message'
  | 'report'
  | 'trace'
  | 'memory'

/** One prepared chunk ready for FTS + optional vector indexing. */
export interface RecallChunk {
  readonly id: string
  readonly projectId: string
  readonly sessionId: string
  readonly source: RecallSource
  readonly sourceId: string
  readonly chunkIndex: number
  readonly text: string
  /** ISO creation instant for time-aware rendering. */
  readonly createdAt: string
  readonly actor?: string | undefined
  readonly status: 'active' | 'superseded' | 'done'
  readonly turn?: number | undefined
  readonly seqFrom?: number | undefined
  readonly seqTo?: number | undefined
  /** Pointers rendered in the result (ledger id, compartment id, seq range). */
  readonly pointer?: Record<string, unknown> | undefined
  readonly data?: Record<string, unknown> | undefined
  /** False for FTS-only sources (trace/error lines). */
  readonly embed: boolean
}

/** Shared metadata applied to every chunk of one source row. */
interface ChunkMeta {
  readonly actor?: string | undefined
  readonly status: RecallChunk['status']
  readonly turn?: number | undefined
  readonly seqFrom?: number | undefined
  readonly seqTo?: number | undefined
  readonly pointer?: Record<string, unknown> | undefined
  readonly data?: Record<string, unknown> | undefined
  readonly embed: boolean
}

/** Split text into chunks sharing one source identity and metadata. */
function split(
  projectId: string,
  sessionId: string,
  source: RecallSource,
  sourceId: string,
  text: string,
  createdAt: string,
  meta: ChunkMeta,
  maxTokens: number,
  user = false,
): RecallChunk[] {
  const redacted = redactSecrets(text)
  const texts = user ? chunkUserMessage(redacted, 2000, maxTokens) : chunkText(redacted, maxTokens)
  return texts.map((part, chunkIndex) => ({
    id: `${source}:${sourceId}:${chunkIndex}`,
    projectId,
    sessionId,
    source,
    sourceId,
    chunkIndex,
    text: part,
    createdAt,
    actor: meta.actor,
    status: meta.status,
    turn: meta.turn,
    seqFrom: meta.seqFrom,
    seqTo: meta.seqTo,
    pointer: meta.pointer,
    data: meta.data,
    embed: meta.embed,
  }))
}

/** ISO string from an epoch-millisecond stamp. */
function iso(time: number | string): string {
  if (typeof time === 'string') return time
  const date = new Date(time)
  return Number.isNaN(date.getTime()) ? new Date(0).toISOString() : date.toISOString()
}

/** Build chunks for one user message (pastes split into ~512-token windows). */
export function chunksForUserMessage(
  projectId: string,
  sessionId: string,
  event: SessionEvent<'user/message'>,
  maxTokens: number = DEFAULT_CHUNK_TOKENS,
): RecallChunk[] {
  const text = contentText(event.data.content, '\n')
  if (text.trim().length === 0) return []
  return split(projectId, sessionId, 'user-message', `seq:${event.seq}`, text, iso(event.time), {
    actor: 'user',
    status: 'active',
    seqFrom: event.seq,
    seqTo: event.seq,
    pointer: { seq: event.seq },
    embed: true,
  }, maxTokens, true)
}

/** Build chunks for one assistant message's final report text. */
export function chunksForReport(
  projectId: string,
  sessionId: string,
  event: SessionEvent<'assistant/message'>,
  maxTokens: number = DEFAULT_CHUNK_TOKENS,
): RecallChunk[] {
  const text = contentText(event.data.message.content, '\n')
  if (text.trim().length === 0) return []
  return split(projectId, sessionId, 'report', `seq:${event.seq}`, text, iso(event.time), {
    actor: 'agent',
    status: 'active',
    turn: event.data.turn,
    seqFrom: event.seq,
    seqTo: event.seq,
    pointer: { seq: event.seq, turn: event.data.turn },
    data: { turn: event.data.turn },
    embed: true,
  }, maxTokens)
}

/** Build chunks for one ledger entry. */
export function chunksForLedger(
  projectId: string,
  entry: LedgerEntry,
  maxTokens: number = DEFAULT_CHUNK_TOKENS,
): RecallChunk[] {
  const subject = entry.subject ?? ''
  const data = entry.data as Record<string, unknown>
  const text = [entry.kind, subject, ...Object.values(data).filter((value): value is string => typeof value === 'string')]
    .filter(part => part.length > 0)
    .join('\n')
  if (text.trim().length === 0) return []
  return split(projectId, entry.sessionId, 'ledger', entry.id, text, entry.createdAt, {
    actor: entry.actor,
    status: entry.status,
    seqFrom: entry.seqs.length > 0 ? Math.min(...entry.seqs) : undefined,
    seqTo: entry.seqs.length > 0 ? Math.max(...entry.seqs) : undefined,
    pointer: { ledgerId: entry.id },
    data: {
      kind: entry.kind,
      subject,
      supersedes: entry.supersedes,
      supersededBy: entry.supersededBy,
      files: data.files,
      commit: data.commit,
    },
    embed: true,
  }, maxTokens)
}

/** Build chunks for one compartment (title + body). */
export function chunksForCompartment(
  projectId: string,
  compartment: CompartmentRecord,
  maxTokens: number = DEFAULT_CHUNK_TOKENS,
): RecallChunk[] {
  const body = typeof compartment.body === 'string' ? compartment.body : JSON.stringify(compartment.body)
  const text = `${compartment.title}\n${body}`
  return split(projectId, compartment.sessionId, 'compartment', compartment.id, text, compartment.createdAt, {
    actor: 'agent',
    status: compartment.supersededBy === undefined ? 'active' : 'superseded',
    seqFrom: compartment.seqFrom,
    seqTo: compartment.seqTo,
    pointer: { compartmentId: compartment.id, seqFrom: compartment.seqFrom, seqTo: compartment.seqTo },
    data: { tier: compartment.tier, supersededBy: compartment.supersededBy },
    embed: true,
  }, maxTokens)
}

/** Build chunks for one keeper-block version. */
export function chunksForKeeper(
  projectId: string,
  version: KeeperBlockVersion,
  maxTokens: number = DEFAULT_CHUNK_TOKENS,
): RecallChunk[] {
  return split(projectId, version.sessionId, 'keeper', version.id, version.body, version.createdAt, {
    actor: 'agent',
    status: version.supersededBy === undefined ? 'active' : 'superseded',
    pointer: { keeperId: version.id, version: version.version },
    data: { version: version.version, supersededBy: version.supersededBy },
    embed: true,
  }, maxTokens)
}

/** Build chunks for one board version. */
export function chunksForBoard(
  projectId: string,
  version: BoardVersion,
  maxTokens: number = DEFAULT_CHUNK_TOKENS,
): RecallChunk[] {
  return split(projectId, version.sessionId, 'board', version.id, version.text, version.createdAt, {
    actor: version.author,
    status: 'active',
    pointer: { boardId: version.id, version: version.version },
    data: { version: version.version },
    embed: true,
  }, maxTokens)
}

/** Build an FTS-only trace chunk from one tool call (never the raw body). */
export function chunkForTrace(
  projectId: string,
  sessionId: string,
  event: SessionEvent<'tool/call'>,
  maxTokens: number = DEFAULT_CHUNK_TOKENS,
): RecallChunk[] {
  const summary = `${event.data.name} ${event.data.arguments}`.slice(0, Math.max(80, maxTokens * 4))
  return split(projectId, sessionId, 'trace', `call:${event.data.callId}`, summary, iso(event.time), {
    actor: 'agent',
    status: 'active',
    turn: event.data.turn,
    pointer: { seq: event.seq, callId: event.data.callId },
    data: { tool: event.data.name },
    embed: false,
  }, maxTokens)
}

/** Build chunks for one durable memory fact (embedded when recall indexes it). */
export function chunksForMemoryFact(
  projectId: string,
  sessionId: string,
  factId: string,
  text: string,
  createdAt: string,
  maxTokens: number = DEFAULT_CHUNK_TOKENS,
): RecallChunk[] {
  return split(projectId, sessionId, 'memory', factId, text, createdAt, {
    actor: 'user',
    status: 'active',
    pointer: { memoryId: factId },
    embed: true,
  }, maxTokens)
}

/** Build the chunks for one observed session event (empty for non-indexed types). */
export function chunksForEvent(
  projectId: string,
  sessionId: string,
  event: SessionEvent,
  maxTokens: number = DEFAULT_CHUNK_TOKENS,
): RecallChunk[] {
  switch (event.type) {
    case 'user/message':
      return chunksForUserMessage(projectId, sessionId, event, maxTokens)
    case 'assistant/message':
      return chunksForReport(projectId, sessionId, event, maxTokens)
    case 'tool/call':
      return chunkForTrace(projectId, sessionId, event, maxTokens)
    case 'context/ledger':
      return chunksForLedger(projectId, event.data.entry, maxTokens)
    case 'context/compartment':
      return chunksForCompartment(projectId, event.data.compartment, maxTokens)
    case 'context/keeper-block':
      return chunksForKeeper(projectId, event.data.version, maxTokens)
    case 'context/board':
      return chunksForBoard(projectId, event.data.version, maxTokens)
    default:
      return []
  }
}
