/**
 * Hybrid retrieval and the time-aware result format (D3 §7.2–7.3). FTS runs on
 * both tokenizers, vectors use the exact int8 cosine scan, and the two lists
 * fuse with RRF. The W47 RRF sweep over the private corpus (Granite int8,
 * 600 docs / 80 queries) selected `ftsTopN=50` with `vectorWeight=2` as the
 * shipped default (best recall@5); both values are settings.
 *
 * @module @deepseek-ai/dsh-context-recall/retrieval
 */

import type { DatabaseSync } from 'node:sqlite'
import { quantizedCosine, type Int8Vector } from '@deepseek-ai/dsh-embedder'
import type { ContextStore, SearchHit } from '@deepseek-ai/dsh-context-store'
import type { RecallSource } from './documents.ts'
import { decodeVector, scanVectors } from './vectors.ts'

/** RRF constant from D3 §7.2. */
export const RRF_K = 60

/** One fused, metadata-resolved hit. */
export interface RecallHit {
  readonly key: string
  readonly source: RecallSource
  readonly sourceId: string
  readonly sessionId: string
  readonly text: string
  readonly createdAt?: string | undefined
  readonly actor?: string | undefined
  readonly status: 'active' | 'superseded' | 'done'
  readonly turn?: number | undefined
  readonly seqFrom?: number | undefined
  readonly seqTo?: number | undefined
  readonly pointer?: Record<string, unknown> | undefined
  readonly data?: Record<string, unknown> | undefined
  readonly score: number
  /** Vector similarity when the hit came from the vector list. */
  readonly similarity?: number | undefined
  /** Reconciled git state for a recorded commit (change hits only). */
  readonly gitState?: 'reachable' | 'reverted' | 'unknown' | undefined
}

/** Ranking and rendering options. */
export interface SearchSettings {
  /** Maximum hits after fusion; defaults to 10. */
  readonly limit?: number
  /** FTS list size fused per tokenizer; defaults to 50 (the RRF sweep). */
  readonly ftsTopN?: number
  /** Vector list weight in RRF; defaults to 2 (the RRF sweep). */
  readonly vectorWeight?: number
  /** Recency half-life in days; defaults to 30. */
  readonly recencyHalfLifeDays?: number
  /** Active/current boost; defaults to 1.2. */
  readonly currentBoost?: number
  /** Superseded penalty; defaults to 0.6. */
  readonly supersededBoost?: number
  /** Same-session boost; defaults to 1.1. */
  readonly sameSessionBoost?: number
  /** Restrict to one source family. */
  readonly source?: RecallSource | undefined
  /** Calling session, used for the "by you (this session)" marker and boost. */
  readonly callerSessionId?: string | undefined
  /**
   * Include the caller's own tool-trace rows. Default false: a child's report
   * should not cite its own `ctx_search` tool chatter; user messages, reports,
   * decisions and ledger entries from the same session stay visible.
   */
  readonly includeOwnTraces?: boolean
  /** Clock; injectable for tests. */
  readonly now?: Date
  /** Configured scope label rendered in the header. */
  readonly scope?: string
  /** Cosine similarity at or above which two remaining hits share a topic. */
  readonly topicThreshold?: number
}

/** Options for topic grouping (embedding cosine when vectors are available). */
export interface GroupOptions {
  /** Cosine threshold for vector groups; defaults to 0.8. */
  readonly threshold?: number
  /** Per-hit embeddings keyed by `${source}:${sourceId}`. */
  readonly vectors?: ReadonlyMap<string, Int8Vector> | undefined
  /** Jaccard threshold used when a pair has no vectors; defaults to 0.35. */
  readonly jaccardThreshold?: number
}

/** Retrieval outcome. */
export interface SearchResult {
  readonly hits: readonly RecallHit[]
  readonly mode: 'semantic+keyword' | 'keyword'
  /** True when the embedder was requested but unavailable (FTS-only fallback). */
  readonly fallback: boolean
  readonly now: Date
  readonly scope: string
  /** Hit embeddings for cosine topic grouping, when the namespace has them. */
  readonly vectors?: ReadonlyMap<string, Int8Vector> | undefined
  /** Cosine topic threshold carried from settings. */
  readonly topicThreshold?: number
}

interface MetaRow {
  source: RecallSource
  source_id: string
  session_id: string
  created_at: string
  actor: string | null
  status: 'active' | 'superseded' | 'done'
  turn: number | null
  seq_from: number | null
  seq_to: number | null
  pointer: string | null
  data: string | null
}

/** Parse a JSON object column. */
function json(value: string | null): Record<string, unknown> | undefined {
  if (value === null) return undefined
  try {
    const parsed = JSON.parse(value) as unknown
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : undefined
  } catch {
    return undefined
  }
}

/** Read chunk metadata for a source identity, falling back to the source table. */
function resolveMeta(db: DatabaseSync, source: RecallSource, sourceId: string): Omit<RecallHit, 'key' | 'text' | 'score' | 'source' | 'sourceId'> & { sessionId: string } {
  const row = db.prepare(
    'SELECT * FROM recall_chunks WHERE source = ? AND source_id = ? ORDER BY chunk_index ASC LIMIT 1',
  ).get(source, sourceId) as MetaRow | undefined
  if (row !== undefined) {
    return {
      sessionId: row.session_id,
      createdAt: row.created_at,
      actor: row.actor ?? undefined,
      status: row.status,
      turn: row.turn ?? undefined,
      seqFrom: row.seq_from ?? undefined,
      seqTo: row.seq_to ?? undefined,
      pointer: json(row.pointer),
      data: json(row.data),
    }
  }
  const ledger = source === 'ledger'
    ? db.prepare('SELECT * FROM ledger_entries WHERE id = ?').get(sourceId) as {
      session_id: string
      created_at: string
      actor: string
      status: 'active' | 'superseded' | 'done'
      seqs: string
      subject: string | null
    } | undefined
    : undefined
  if (ledger !== undefined) {
    const seqs = json(ledger.seqs) as unknown
    const list = Array.isArray(seqs) ? seqs.filter((value): value is number => typeof value === 'number') : []
    return {
      sessionId: ledger.session_id,
      createdAt: ledger.created_at,
      actor: ledger.actor,
      status: ledger.status,
      seqFrom: list.length > 0 ? Math.min(...list) : undefined,
      seqTo: list.length > 0 ? Math.max(...list) : undefined,
      pointer: { ledgerId: sourceId },
      data: { subject: ledger.subject },
    }
  }
  return { sessionId: '', status: 'active' }
}

/** Read one FTS document text for a source identity. */
function textFor(db: DatabaseSync, source: RecallSource, sourceId: string): string {
  const row = db.prepare(
    'SELECT text FROM fts_unicode WHERE source = ? AND source_id = ? ORDER BY rowid LIMIT 1',
  ).get(source, sourceId) as { text: string } | undefined
  return row?.text ?? ''
}

/** Days between two ISO instants, clamped at zero. */
function ageDays(now: Date, createdAt: string | undefined): number | undefined {
  if (createdAt === undefined) return undefined
  const then = new Date(createdAt).getTime()
  if (Number.isNaN(then) || then <= 0) return undefined
  return Math.max(0, (now.getTime() - then) / 86_400_000)
}

/**
 * Fuse FTS and vector candidate lists with RRF plus lineage/recency boosts.
 * Pure over the candidate lists so ranking is testable without SQLite.
 */
export function fuseCandidates(
  ftsLists: readonly (readonly { source: RecallSource; sourceId: string; rank: number }[])[],
  vectorList: readonly { source: RecallSource; sourceId: string; rank: number; similarity: number }[],
  metas: ReadonlyMap<string, { status: RecallHit['status']; sessionId: string; createdAt?: string | undefined }>,
  settings: SearchSettings = {},
): RecallHit[] {
  const now = settings.now ?? new Date()
  const currentBoost = settings.currentBoost ?? 1.2
  const supersededBoost = settings.supersededBoost ?? 0.6
  const sameSessionBoost = settings.sameSessionBoost ?? 1.1
  const halfLife = settings.recencyHalfLifeDays ?? 30
  const vectorWeight = settings.vectorWeight ?? 1
  const scores = new Map<string, number>()
  const similarity = new Map<string, number>()
  const add = (source: RecallSource, sourceId: string, value: number): void => {
    const key = `${source}:${sourceId}`
    scores.set(key, (scores.get(key) ?? 0) + value)
  }
  for (const list of ftsLists) {
    for (const hit of list) add(hit.source, hit.sourceId, 1 / (RRF_K + hit.rank))
  }
  for (const hit of vectorList) {
    add(hit.source, hit.sourceId, vectorWeight / (RRF_K + hit.rank))
    similarity.set(`${hit.source}:${hit.sourceId}`, hit.similarity)
  }
  const hits: RecallHit[] = []
  for (const [key, base] of scores) {
    const separator = key.indexOf(':')
    const source = key.slice(0, separator) as RecallSource
    const sourceId = key.slice(separator + 1)
    const meta = metas.get(key)
    let score = base
    if (meta !== undefined) {
      if (meta.status === 'superseded') score *= supersededBoost
      else if (meta.status === 'active') score *= currentBoost
      else if (meta.status === 'done') score *= 0.9
      if (settings.callerSessionId !== undefined && meta.sessionId === settings.callerSessionId) score *= sameSessionBoost
      const days = ageDays(now, meta.createdAt)
      if (days !== undefined) score *= Math.max(0.25, 0.5 ** (days / Math.max(1, halfLife)))
    }
    if (settings.source !== undefined && source !== settings.source) continue
    hits.push({
      key,
      source,
      sourceId,
      sessionId: meta?.sessionId ?? '',
      text: '',
      createdAt: meta?.createdAt,
      status: meta?.status ?? 'active',
      score,
      similarity: similarity.get(key),
    })
  }
  hits.sort((left, right) => right.score - left.score)
  return hits.slice(0, settings.limit ?? 10)
}

/**
 * Load the representative embedding for each fused hit from the active
 * namespace. Hits without a vector simply fall back to Jaccard grouping.
 */
function loadHitVectors(
  db: DatabaseSync,
  projectId: string,
  namespace: string,
  hits: readonly RecallHit[],
): Map<string, Int8Vector> {
  const vectors = new Map<string, Int8Vector>()
  const statement = db.prepare(
    'SELECT vector FROM embedding_vectors WHERE project_id = ? AND model_key = ? AND source = ? AND source_id = ? ORDER BY id ASC LIMIT 1',
  )
  for (const hit of hits) {
    try {
      const row = statement.get(projectId, namespace, hit.source, hit.sourceId) as { vector: Uint8Array } | undefined
      if (row === undefined) continue
      vectors.set(hit.key, decodeVector(row.vector))
    } catch {
      // A malformed vector never breaks search.
    }
  }
  return vectors
}

/**
 * Whether one candidate is a tool-trace row owned by the calling session. The
 * default query path drops these so a subagent report cites decisions and user
 * turns rather than echoing its own `ctx_search` chatter.
 */
function isOwnTrace(
  hit: { source: RecallSource; sourceId: string },
  metas: ReadonlyMap<string, { sessionId: string }>,
  callerSessionId: string | undefined,
): boolean {
  if (callerSessionId === undefined || hit.source !== 'trace') return false
  return metas.get(`${hit.source}:${hit.sourceId}`)?.sessionId === callerSessionId
}

/**
 * Run a hybrid search over one project store.
 * @param store - open project store.
 * @param query - raw user query.
 * @param queryVector - quantized query vector, or undefined for FTS-only.
 * @param namespace - active vector namespace, or undefined.
 * @param settings - ranking/rendering policy.
 * @returns resolved, fused hits with the retrieval mode.
 */
export function searchRecall(
  store: ContextStore,
  query: string,
  queryVector: Int8Vector | undefined,
  namespace: string | undefined,
  settings: SearchSettings = {},
): SearchResult {
  const db = store.db
  const now = settings.now ?? new Date()
  const topN = settings.ftsTopN ?? 20
  const unicodeHits: SearchHit[] = store.search(query, { mode: 'unicode', limit: topN })
  const trigramHits: SearchHit[] = store.search(query, { mode: 'trigram', limit: topN })
  const ftsLists = [unicodeHits, trigramHits].map(list => list.map((hit, index) => ({
    source: hit.source as RecallSource,
    sourceId: hit.sourceId,
    rank: index,
  })))

  let vectorList: Array<{ source: RecallSource; sourceId: string; rank: number; similarity: number }> = []
  const fallback = queryVector === undefined || namespace === undefined
  if (queryVector !== undefined && namespace !== undefined) {
    vectorList = scanVectors(db, store.projectId, namespace, queryVector, topN).map((hit, index) => ({
      source: hit.source as RecallSource,
      sourceId: hit.sourceId,
      rank: index,
      similarity: hit.score,
    }))
  }

  // Resolve metadata once per candidate key.
  const keys = new Set<string>()
  for (const list of ftsLists) for (const hit of list) keys.add(`${hit.source}:${hit.sourceId}`)
  for (const hit of vectorList) keys.add(`${hit.source}:${hit.sourceId}`)
  const metas = new Map<string, { status: RecallHit['status']; sessionId: string; createdAt?: string | undefined }>()
  const metaCache = new Map<string, ReturnType<typeof resolveMeta>>()
  for (const key of keys) {
    const separator = key.indexOf(':')
    const source = key.slice(0, separator) as RecallSource
    const sourceId = key.slice(separator + 1)
    const meta = resolveMeta(db, source, sourceId)
    metaCache.set(key, meta)
    metas.set(key, { status: meta.status, sessionId: meta.sessionId, createdAt: meta.createdAt })
  }

  const keepOwn = settings.includeOwnTraces === true
  const fused = fuseCandidates(
    keepOwn ? ftsLists : ftsLists.map(list => list.filter(hit => !isOwnTrace(hit, metas, settings.callerSessionId))),
    keepOwn ? vectorList : vectorList.filter(hit => !isOwnTrace(hit, metas, settings.callerSessionId)),
    metas, { ...settings, now })
  const hits: RecallHit[] = fused.map((hit) => {
    const meta = metaCache.get(hit.key)
    const text = textFor(db, hit.source, hit.sourceId)
    return {
      ...hit,
      text,
      sessionId: meta?.sessionId ?? hit.sessionId,
      createdAt: meta?.createdAt,
      actor: meta?.actor,
      status: meta?.status ?? hit.status,
      turn: meta?.turn,
      seqFrom: meta?.seqFrom,
      seqTo: meta?.seqTo,
      pointer: meta?.pointer,
      data: meta?.data,
    }
  })
  const vectors = namespace === undefined ? undefined : loadHitVectors(db, store.projectId, namespace, hits)
  return {
    hits,
    mode: fallback ? 'keyword' : 'semantic+keyword',
    fallback,
    now,
    scope: settings.scope ?? 'session+project',
    ...(vectors !== undefined && vectors.size > 0 ? { vectors } : {}),
    ...(settings.topicThreshold === undefined ? {} : { topicThreshold: settings.topicThreshold }),
  }
}

/** Group hits into topics: embedding cosine when vectors exist, Jaccard fallback. */
export function groupHits(
  hits: readonly RecallHit[],
  thresholdOrOptions: number | GroupOptions = 0.35,
): Array<{ topic: string; hits: RecallHit[] }> {
  const options: GroupOptions = typeof thresholdOrOptions === 'number'
    ? { threshold: thresholdOrOptions }
    : thresholdOrOptions
  const cosineThreshold = options.threshold ?? 0.8
  const jaccardThreshold = options.jaccardThreshold ?? 0.35
  const vectors = options.vectors
  const groups: Array<{ tokens: Set<string>; vector?: Int8Vector | undefined; hits: RecallHit[] }> = []
  const tokensOf = (hit: RecallHit): Set<string> => {
    const source = `${hit.data?.subject ?? ''} ${hit.text}`.toLowerCase()
    return new Set(source.split(/[^\p{L}\p{N}_./-]+/u).filter(token => token.length > 2))
  }
  const similarity = (group: typeof groups[number], tokens: Set<string>, hit: RecallHit): number => {
    const groupVector = group.vector
    const hitVector = vectors?.get(hit.key)
    if (groupVector !== undefined && hitVector !== undefined) return quantizedCosine(hitVector, groupVector)
    let shared = 0
    for (const token of tokens) if (group.tokens.has(token)) shared += 1
    const union = new Set([...tokens, ...group.tokens]).size
    return union > 0 ? shared / union : 0
  }
  for (const hit of hits) {
    const tokens = tokensOf(hit)
    const vector = vectors?.get(hit.key)
    let target: typeof groups[number] | undefined
    for (const group of groups) {
      const score = similarity(group, tokens, hit)
      const needed = group.vector !== undefined && vector !== undefined ? cosineThreshold : jaccardThreshold
      if (score >= needed) {
        target = group
        break
      }
    }
    if (target === undefined) {
      groups.push({ tokens, ...(vector === undefined ? {} : { vector }), hits: [hit] })
    } else {
      for (const token of tokens) target.tokens.add(token)
      if (target.vector === undefined && vector !== undefined) target.vector = vector
      target.hits.push(hit)
    }
  }
  return groups.map(group => ({
    topic: topicLabel(group.hits[0] as RecallHit),
    hits: group.hits,
  }))
}

/** Derive a short topic label from a hit. */
function topicLabel(hit: RecallHit): string {
  const subject = hit.data?.subject
  if (typeof subject === 'string' && subject.length > 0) return subject.slice(0, 60)
  const line = hit.text.split('\n').map(part => part.trim()).find(part => part.length > 0) ?? hit.sourceId
  return line.slice(0, 60)
}

/** Human relative age. */
export function formatAge(now: Date, createdAt: string | undefined): string {
  const days = ageDays(now, createdAt)
  if (days === undefined) return 'date unknown'
  if (days < 1 / 24) return 'just now'
  if (days < 1) return `${Math.round(days * 24)} h ago`
  if (days < 30) return `${Math.round(days)} d ago`
  if (days < 365) return `${Math.round(days / 30)} mo ago`
  return `${Math.round(days / 365)} y ago`
}

/** Absolute date in the rendered header. */
function absoluteDate(createdAt: string | undefined): string {
  if (createdAt === undefined) return 'unknown date'
  const value = new Date(createdAt)
  return Number.isNaN(value.getTime()) ? 'unknown date' : value.toISOString().slice(0, 10)
}

/** Weekday for the "now" header. */
function weekday(now: Date): string {
  return new Intl.DateTimeFormat('en-US', { weekday: 'short' }).format(now)
}

/** Two-digit clock component. */
function pad(value: number): string {
  return value.toString().padStart(2, '0')
}

/** Render a stored pointer line. */
function renderPointer(hit: RecallHit): string {
  const parts: string[] = []
  if (typeof hit.pointer?.ledgerId === 'string') parts.push(`ledger ${hit.pointer.ledgerId}`)
  if (typeof hit.pointer?.compartmentId === 'string') parts.push(`compartment ${hit.pointer.compartmentId}`)
  if (hit.seqFrom !== undefined && hit.seqTo !== undefined) parts.push(`seq ${hit.seqFrom}–${hit.seqTo}`)
  else if (hit.seqFrom !== undefined) parts.push(`seq ${hit.seqFrom}`)
  if (typeof hit.data?.commit === 'string') {
    const state = hit.gitState === 'reachable'
      ? ' (in HEAD ✓)'
      : hit.gitState === 'reverted'
        ? ' (reverted)'
        : hit.gitState === 'unknown'
          ? ' (unknown)'
          : ''
    parts.push(`commit ${hit.data.commit.slice(0, 12)}${state}`)
  }
  const supersededBy = hit.data?.supersededBy
  if (hit.status === 'superseded' && typeof supersededBy === 'string') parts.push(`→ replaced by ${supersededBy}`)
  if (hit.source === 'memory' && hit.sourceId !== '') parts.push(`memory_get ids=${JSON.stringify([hit.sourceId])}`)
  if (hit.source === 'board') parts.push('board_read')
  if (hit.source === 'keeper') parts.push('ctx_search source=keeper')
  if (parts.length === 0 && hit.sourceId !== '') parts.push(`source ${hit.source}:${hit.sourceId.slice(0, 32)}`)
  return parts.length > 0 ? `[${parts.join(' · ')}]` : ''
}

/**
 * Render the D3 §7.3 result text.
 * @param result - hybrid search outcome.
 * @param callerSessionId - the calling session for the own-work marker.
 * @returns formatted text block.
 */
export function renderSearch(
  result: SearchResult,
  callerSessionId?: string,
  options?: { readonly snippetChars?: number },
): string {
  const now = result.now
  const header = `ctx_search · now ${absoluteDate(now.toISOString())} ${pad(now.getHours())}:${pad(now.getMinutes())} (${weekday(now)}) · scope: ${result.scope} · ${result.hits.length} hit${result.hits.length === 1 ? '' : 's'} (${result.mode})`
  const modeNote = result.fallback
    ? '\nhint: semantic search is unavailable (embedder off, warming up, or circuit-open); results are keyword-only.'
    : ''
  if (result.hits.length === 0) return `${header}${modeNote}\n(no matching context)`
  const lines = [header]
  for (const group of groupHits(result.hits, {
    ...(result.vectors === undefined ? {} : { vectors: result.vectors }),
    ...(result.topicThreshold === undefined ? {} : { threshold: result.topicThreshold }),
  })) {
    lines.push(`── topic: ${JSON.stringify(group.topic)} ──────────────────────────────`)
    const ordered = [...group.hits].sort((left, right) => {
      if (left.status !== right.status) return left.status === 'superseded' ? 1 : -1
      return (right.createdAt ?? '').localeCompare(left.createdAt ?? '')
    })
    for (const hit of ordered) {
      const current = hit.status === 'active'
      const marker = current ? '●' : '○'
      const status = current ? 'CURRENT' : hit.status
      const actor = hit.sessionId !== '' && hit.sessionId === callerSessionId ? 'by you (this session)' : `by ${hit.actor ?? 'unknown'}`
      const sessionLabel = hit.sessionId === '' ? 'session unknown' : `session ${hit.sessionId.slice(0, 8)}`
      const turnLabel = hit.turn === undefined ? '' : ` turn ${hit.turn}`
      lines.push(` ${marker} ${status.padEnd(9)} ${hit.source}  ${absoluteDate(hit.createdAt)} (${formatAge(now, hit.createdAt)}) · ${sessionLabel}${turnLabel} · ${actor}`)
      const snippetChars = Math.max(80, options?.snippetChars ?? 1_200)
      const quote = hit.text.split('\n').map(part => part.trim()).find(part => part.length > 0)?.slice(0, snippetChars) ?? ''
      if (quote.length > 0) lines.push(`   ${JSON.stringify(quote)}`)
      const pointer = renderPointer(hit)
      if (pointer.length > 0) lines.push(`   ${pointer}`)
    }
  }
  return `${lines.join('\n')}${modeNote}`
}
