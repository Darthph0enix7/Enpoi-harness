/**
 * enpoi-memory — agent tools: memory_save / memory_search / memory_get / memory_rescind / memory_confirm.
 *
 * Memory is tool-driven (standing rule #615): nothing is injected; the model
 * calls `memory_search` when it needs earlier decisions. Search scopes
 * compaction-derived rows to the caller's workspace (C3/C4), and results
 * render state and trust so tentative claims are visibly unconfirmed.
 */
import type { Context } from '@deepseek-ai/cordis'
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import type { DatabaseSync } from 'node:sqlite'
import { resolveMemoryConfig, type MemoryConfig } from './config'
import { CATEGORIES } from './db'
import type { Pipeline } from './pipeline'
import { closestNearDuplicate, fitHitsToExcerptBudget, getMemoryParams, searchMemory } from './retriever'
import { containsSecret } from './secret-guard'
import { classifySessionAuthority, type SessionAuthority } from './session-authority'

/** `YYYY-MM-DD` in UTC from one epoch-millisecond stamp. */
function savedAt(claim: { committed_at: number | null; created_at: number }): string {
  const stamp = claim.committed_at ?? claim.created_at
  const date = new Date(stamp)
  return Number.isNaN(date.getTime()) ? '' : date.toISOString().slice(0, 10)
}

/** Quote a fact containing a line break so it cannot spoof a second result row. */
function renderFact(fact: string): string {
  return /[\r\n]/.test(fact) ? JSON.stringify(fact) : fact
}

/** Loose JSON value shape accepted by a tool render callback. */
type RenderValue = Record<string, unknown>

/** Result code for a delegated session attempting root-only memory mutation. */
const DELEGATED_SESSION_DENIED = 'delegated_session_denied'
/** Result code when no trusted calling session can authorize a root-only action. */
const ROOT_SESSION_REQUIRED = 'root_session_required'

/**
 * Authorize one root-only memory mutation. Missing or non-root execution
 * context fails closed without touching the database.
 * @param exec - the tool execution scope.
 * @param action - the mutation named in the denial.
 * @returns the denial payload, or undefined for a trusted root session.
 */
function rootOnlyDenial(exec: ToolRunContext | undefined, action: 'confirmation' | 'rescission'): { code: string; note: string } | undefined {
  const authority = classifySessionAuthority(exec?.agent?.session?.header)
  if (authority.kind === 'missing') {
    return {
      code: ROOT_SESSION_REQUIRED,
      note: `Memory ${action} requires a trusted root session context; no database write was made.`,
    }
  }
  if (authority.kind === 'root') return undefined
  return {
    code: DELEGATED_SESSION_DENIED,
    note: action === 'confirmation'
      ? 'Delegated sessions cannot confirm memory facts; the root session must accept the fact before it gains operator trust.'
      : 'Delegated sessions cannot rescind memory facts; the root session must decide whether to tombstone the fact.',
  }
}

/** Clamp one model-supplied result limit into [1, configured top-K]. */
function memorySearchLimit(value: unknown, max: number): number {
  if (value === undefined) return max
  const requested = Number(value)
  if (!Number.isFinite(requested) || requested < 1) return max
  return Math.min(max, Math.floor(requested))
}

/** Intake authority derived from the calling session, not from the tool name. */
interface MemorySaveAuthority {
  readonly origin: string
  readonly trust: 'operator' | 'untrusted_external'
  readonly provenance: string
}

/**
 * Resolve who is saving: only a verified root session writes with operator
 * trust (`orchestrator`), while a delegated or ambiguous-lineage session writes
 * a tentative `worker[:<role>]` claim. Missing execution/header fails closed in
 * `memory_save` before this helper runs.
 */
function memorySaveAuthority(
  exec: ToolRunContext | undefined,
  authority: Exclude<SessionAuthority, { kind: 'missing' }>,
): MemorySaveAuthority {
  const session = exec?.agent?.session
  const header = session?.header
  const role = header?.agentPreset?.trim()
  const provenance: Record<string, unknown> = {
    source: 'memory_save',
    sessionId: session?.id ?? '',
    cwd: header?.cwd ?? '',
  }
  if (authority.kind === 'root') {
    return { origin: 'orchestrator', trust: 'operator', provenance: JSON.stringify(provenance) }
  }
  provenance.parentSessionId = authority.parentSessionId ?? ''
  const agentRole = role !== undefined && role !== '' ? role : 'worker'
  provenance.agentRole = agentRole
  provenance.settled = true
  const callId = exec?.callId
  if (typeof callId === 'string' && callId !== '') provenance.callId = callId
  return {
    origin: agentRole === 'worker' ? 'worker' : `worker:${agentRole}`,
    trust: 'untrusted_external',
    provenance: JSON.stringify(provenance),
  }
}

/**
 * The recall plugin's optional service face. When mounted, `memory_search`
 * delegates to `ctx_search source=memory` (the same index `ctx_search` reads)
 * and new saves are recorded there; without it the local memory DB is used.
 */
interface RecallDelegate {
  search?: (query: string, callerSessionId: string | undefined, source: 'memory', options?: { limit?: number }) => Promise<{
    hits?: ReadonlyArray<{
      sourceId: string
      text: string
      createdAt?: string
      actor?: string
      status: string
    }>
  }>
  recordMemoryFact?: (fact: { id: string; text: string; createdAt: string }, sessionId: string | undefined) => Promise<void>
}

/** Resolve the recall service through the optional Context lookup. */
function recallOf(ctx: Context): RecallDelegate | undefined {
  const get = (ctx as { get?: (name: string) => unknown }).get
  if (typeof get !== 'function') return undefined
  const service = get.call(ctx, 'contextRecall') as RecallDelegate | undefined
  return service !== undefined && typeof service.search === 'function' ? service : undefined
}

/** Convert recall hits into the existing memory_search result shape. */
function delegatedFacts(hits: NonNullable<Awaited<ReturnType<NonNullable<RecallDelegate['search']>>>['hits']>, limit: number): MemoryFactRow[] {
  return hits.slice(0, limit).map(hit => ({
    id: hit.sourceId,
    category: 'memory',
    origin: hit.actor ?? 'recall',
    savedAt: typeof hit.createdAt === 'string' ? hit.createdAt.slice(0, 10) : '',
    state: hit.status,
    trust: hit.status === 'active' ? 'operator' : 'tentative',
    fact: hit.text,
  }))
}

/** Minimal claim row shape read by memory_get. */
interface ClaimRowLike {
  readonly id: string
  readonly fact: string
  readonly category: string
  readonly origin: string
  readonly state: string
  readonly trust?: string
  readonly source_trust: string
  readonly created_at: number
  readonly committed_at: number | null
}

/** One `memory_search` fact row (C4). */
interface MemoryFactRow {
  readonly id: string
  readonly category: string
  readonly origin: string
  readonly savedAt: string
  readonly state: string
  readonly trust: string
  readonly fact: string
}

/** Output schema for one fact row shared by memory_search and memory_get. */
const FACT_ROW_SCHEMA = {
  type: 'object', additionalProperties: false,
  properties: {
    id: { type: 'string' },
    category: { type: 'string' },
    origin: { type: 'string' },
    savedAt: { type: 'string' },
    state: { type: 'string' },
    trust: { type: 'string' },
    fact: { type: 'string' },
  },
  required: ['id', 'fact'],
} as const

export function registerMemoryTools(
  ctx: Context,
  db: DatabaseSync,
  pipeline: Pipeline,
  config: MemoryConfig = resolveMemoryConfig(undefined),
): void {
  ctx.tools.register({
    name: 'memory_save',
    description: [
      'Save one durable project fact to cross-session memory. A root session saves with operator trust (authoritative);',
      'a subagent child saves as tentative worker:<role> until a root session confirms it.',
      'Call it when the session settles something a FUTURE session must know and would otherwise re-derive:',
      'a project rule, an architecture decision with its rationale, a constraint, a config value, a naming convention,',
      'or a verified path/command/identifier. Write rich, self-contained entries: the decision or fact, why it was',
      'chosen, the context that shaped it, and the concrete evidence (paths, commands, commits, ids) a future session',
      'needs to act on it — a few sentences to several paragraphs are welcome. Compaction already saves the checkpoint\'s',
      'durable facts automatically; save what it cannot see — a decision you just made, a correction from the operator,',
      'a verified command, an investigation result.',
      `Up to ${config.factMaxChars} characters, multi-paragraph Markdown allowed; no secrets or personal data.`,
      'A fact that looks like a credential or secret is rejected and never stored; the same fact text and category are stored once.',
      'A saved fact whose tokens closely match an existing active fact is still saved, and the result names the closest existing id.',
    ].join(' '),
    parameters: {
      type: 'object',
      properties: {
        fact: { type: 'string', description: `The durable fact (up to ${config.factMaxChars} chars; self-contained; multi-paragraph Markdown encouraged)` },
        category: { type: 'string', enum: [...CATEGORIES], description: 'RULES | ARCHITECTURE | CONSTRAINTS | CONFIG_VALUES | NAMING | PROJECT' },
        tags: { type: 'string', description: 'Optional space-separated keywords' },
      },
      required: ['fact', 'category'],
    },
    output: {
      schema: {
        type: 'object', additionalProperties: false,
        properties: { saved: { type: 'boolean' }, id: { type: 'string' }, state: { type: 'string' }, note: { type: 'string' } },
        required: ['saved'],
      },
      render: (_a, raw) => {
        const v = raw as { saved?: boolean; id?: string; state?: string; note?: string }
        return [{ type: 'text', text: v.saved ? `Memory saved: ${String(v.id)} (${String(v.state)})` : `Memory NOT saved — ${String(v.note ?? '')}` }]
      },
    },
    isConcurrencySafe: () => true,
    async execute(args: Record<string, unknown>, exec?: ToolRunContext) {
      // Missing session/header context fails closed with no database write so
      // an unverified caller can never record operator trust.
      const sessionAuthority = classifySessionAuthority(exec?.agent?.session?.header)
      if (sessionAuthority.kind === 'missing') {
        return { saved: false, note: 'Memory save requires a trusted session context; no database write was made.' }
      }
      const authority = memorySaveAuthority(exec, sessionAuthority)
      const fact = String(args.fact ?? '').trim()
      // The pipeline rejects the same shape for every origin; naming the reason
      // here is what lets the model correct the save instead of guessing.
      if (containsSecret(fact)) return { saved: false, note: 'rejected: looks like a credential or secret' }
      const inserted = await pipeline.intake(
        [{ fact, category: String(args.category ?? 'PROJECT'), tags: String(args.tags ?? '') }],
        { origin: authority.origin, trust: authority.trust, provenance: authority.provenance },
      )
      if (inserted.length === 0) return { saved: false, note: `Duplicate or invalid fact (already known / empty / >${config.factMaxChars} chars / rejected)` }
      const c = inserted[0]!
      // A near-match is a note, not a merge: facts that differ in one number
      // must both survive. The scan reuses the compaction threshold and its
      // bounded FTS window, and ignores the row this save just produced.
      const scope = { cwd: exec?.agent?.session?.header?.cwd, scopeCompaction: config.scopeCompactionFactsToWorkspace }
      const near = closestNearDuplicate(db, fact, scope, config.compactionFactsNearDuplicate, c.id)
      const note = near === undefined
        ? `Saved as ${c.id} (${c.category})`
        : `Saved as ${c.id} (${c.category}); closest existing fact ${near.id} is a near-match (Jaccard ${near.similarity.toFixed(2)}) — confirm both should stay`
      const recall = recallOf(ctx)
      if (recall?.recordMemoryFact !== undefined) {
        void recall.recordMemoryFact({ id: c.id, text: fact, createdAt: new Date(c.created_at).toISOString() }, exec?.agent?.session?.id).catch(() => {})
      }
      return { saved: true, id: c.id, state: c.state, note }
    },
  })

  ctx.tools.register({
    name: 'memory_search',
    description: [
      'Search cross-session memory. Call it when starting a task, returning to a subsystem,',
      'or before re-deriving a decision: it returns a large ranked batch of saved facts plus the durable facts each',
      'compaction extracted, each with id, category, origin (memory_save | compaction | keeper | worker:<role>),',
      'save date, state, and trust so you can weigh them.',
      'Hits are coverage-ranked: facts matching more query terms come first, exact phrases break ties, and the caller\'s',
      'project cwd plus recency provide bounded tie-breaks. Results return up to the configured top-K (default 20)',
      'as full or long excerpts within a total character budget (default 20 000 chars, configurable under',
      'parameters.memory); an excerpt beyond the per-item cap is truncated with an explicit',
      '"[truncated, expand with memory_get id=…]" marker, and truncated entries plus budget-omitted matches can be',
      'expanded or fetched in one batch with memory_get(ids[]). The render names how many matches the budget left out,',
      'so refine the query or raise limit instead of assuming the omitted facts do not exist. Tentative claims are',
      'unconfirmed; verify before relying on them. Nothing is injected — this is the only way memory reaches you.',
      'Compaction facts are scoped to the caller\'s workspace.',
    ].join(' '),
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'What you are looking for — natural language or keywords' },
        limit: { type: 'integer', description: 'Max results (clamped to the configured top-K, default 20)' },
      },
      required: ['query'],
    },
    output: {
      schema: {
        type: 'object', additionalProperties: false,
        properties: {
          facts: { type: 'array', items: { ...FACT_ROW_SCHEMA } },
          omitted: { type: 'integer' },
          note: { type: 'string' },
        },
        required: ['facts'],
      },
      // C4: `• <id> <category> [<origin> <savedAt>] state=<state> trust=<trust> — <fact>`.
      render: (_a, raw) => {
        const v = raw as { facts?: MemoryFactRow[]; omitted?: number }
        const lines = Array.isArray(v.facts)
          ? v.facts.map(f => `• ${f.id} ${f.category} [${f.origin} ${f.savedAt}] state=${f.state} trust=${f.trust} — ${renderFact(f.fact)}`)
          : []
        const text = lines.join('\n') || 'No matching memory.'
        const omitted = typeof v.omitted === 'number' ? v.omitted : 0
        return [{ type: 'text', text: omitted > 0
          ? `${text}\n… ${omitted} more matches omitted by the character budget; refine the query or call memory_get with an id to expand`
          : text }]
      },
    },
    isConcurrencySafe: () => true,
    async execute(args: Record<string, unknown>, exec?: ToolRunContext) {
      // Doc 38: retriever top-K and character budget resolved fresh per call
      // (hot-swap). The parser rejects non-integers; a direct caller gets the
      // same clamp here.
      const params = getMemoryParams(ctx)
      const limit = memorySearchLimit(args.limit, params.retrieverTopK)
      const recall = recallOf(ctx)
      if (recall?.search !== undefined) {
        try {
          const delegated = await recall.search(String(args.query ?? ''), exec?.agent?.session?.id, 'memory', { limit })
          if ((delegated.hits?.length ?? 0) > 0) {
            const rows = delegatedFacts(delegated.hits ?? [], limit)
            const fit = fitHitsToExcerptBudget(rows, params.retrieverCharBudget, params.retrieverItemChars)
            return {
              facts: fit.hits,
              ...fit.omitted > 0 ? { omitted: fit.omitted } : {},
              note: fit.omitted > 0
                ? `${fit.hits.length} fact(s) (recall index); ${fit.omitted} omitted by the character budget`
                : `${fit.hits.length} fact(s) (recall index)`,
            }
          }
        } catch {
          // Fall through to the local memory DB when the recall service is unhealthy.
        }
      }
      // L2: compaction-derived facts are workspace-scoped to the caller's cwd.
      const scope = { cwd: exec?.agent?.session.header.cwd, scopeCompaction: config.scopeCompactionFactsToWorkspace }
      const hits = searchMemory(db, String(args.query ?? ''), limit, scope)
      if (hits.length === 0) return { facts: [], note: 'No matching memory.' }
      // The budget applies after ranking: long facts are truncated with an
      // explicit memory_get marker and excerpts are kept in rank order until
      // the total character budget is spent.
      const rows: MemoryFactRow[] = hits.map(h => ({
        id: h.id,
        category: h.category,
        origin: h.origin,
        savedAt: savedAt(h),
        state: h.state,
        trust: h.source_trust,
        fact: h.fact,
      }))
      const fit = fitHitsToExcerptBudget(rows, params.retrieverCharBudget, params.retrieverItemChars)
      return {
        facts: fit.hits,
        ...fit.omitted > 0 ? { omitted: fit.omitted } : {},
        note: fit.omitted > 0
          ? `${fit.hits.length} fact(s); ${fit.omitted} omitted by the character budget`
          : `${fit.hits.length} fact(s)`,
      }
    },
  })

  ctx.tools.register({
    name: 'memory_get',
    description: [
      'Expand one or more memory facts by id in a single call. Pass the ids returned by memory_search or memory_save',
      '(including ids named in a "[truncated, expand with memory_get id=…]" marker) to read their full text with',
      'category, origin, saved date, state and trust. Ids are returned in the order given; ids with no stored fact are',
      'listed in missing. Use it to expand truncated excerpts or to pull a whole batch of known facts at once.',
    ].join(' '),
    parameters: {
      type: 'object',
      properties: {
        ids: {
          type: 'array',
          items: { type: 'string' },
          minItems: 1,
          description: 'Fact ids from memory_search or memory_save (batch many ids per call)',
        },
      },
      required: ['ids'],
    },
    output: {
      schema: {
        type: 'object', additionalProperties: false,
        properties: {
          facts: { type: 'array', items: { ...FACT_ROW_SCHEMA } },
          missing: { type: 'array', items: { type: 'string' } },
          omitted: { type: 'integer' },
          note: { type: 'string' },
        },
        required: ['facts'],
      },
      render: (_a, raw) => {
        const v = raw as { facts?: MemoryFactRow[]; missing?: string[]; omitted?: number; note?: string }
        const facts = Array.isArray(v.facts) ? v.facts : []
        const lines = facts.map(f => `• ${f.id} ${f.category} [${f.origin} ${f.savedAt}] state=${f.state} trust=${f.trust} — ${renderFact(f.fact)}`)
        let text = lines.join('\n') || 'No matching memory.'
        if (facts.length > 0 && v.note !== undefined) text = `${text}\n${v.note}`
        if (Array.isArray(v.missing) && v.missing.length > 0) text = `${text}\nMissing: ${v.missing.join(', ')}`
        return [{ type: 'text', text }]
      },
    },
    isConcurrencySafe: () => true,
    async execute(args: Record<string, unknown>) {
      const rawIds = Array.isArray(args.ids) ? args.ids : typeof args.ids === 'string' ? [args.ids] : []
      const ids: string[] = []
      const seen = new Set<string>()
      for (const raw of rawIds) {
        if (typeof raw !== 'string') continue
        const id = raw.trim()
        if (id === '' || seen.has(id)) continue
        seen.add(id)
        ids.push(id)
      }
      if (ids.length === 0) return { facts: [], note: 'Pass one or more fact ids in ids[].' }
      const params = getMemoryParams(ctx)
      const omitted = Math.max(0, ids.length - params.getMaxIds)
      let facts: MemoryFactRow[] = []
      const missing: string[] = []
      for (const id of ids.slice(0, params.getMaxIds)) {
        const row = db.prepare('SELECT * FROM claims WHERE id = ?').get(id) as (ClaimRowLike) | undefined
        if (row === undefined) {
          missing.push(id)
          continue
        }
        facts.push({
          id: row.id,
          category: row.category,
          origin: row.origin,
          savedAt: savedAt(row),
          state: row.state,
          trust: row.source_trust,
          fact: row.fact,
        })
      }
      const note = omitted > 0
        ? `${facts.length} fact(s); ${omitted} id(s) omitted by getMaxIds (${params.getMaxIds})`
        : `${facts.length} fact(s)`
      return {
        facts,
        ...missing.length > 0 ? { missing } : {},
        ...omitted > 0 ? { omitted } : {},
        note,
      }
    },
  })

  ctx.tools.register({
    name: 'memory_rescind',
    description: 'Retract a saved memory fact (tombstone — it will never be injected into future turns). Root sessions only; a delegated subagent must report the fact to its parent instead.',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'The fact id (e.g. claim-a1b2...) from memory_search or memory_save' },
        reason: { type: 'string', description: 'Optional reason for the record' },
      },
      required: ['id'],
    },
    output: {
      schema: {
        type: 'object', additionalProperties: false,
        properties: { rescinded: { type: 'boolean' }, code: { type: 'string' }, note: { type: 'string' } },
        required: ['rescinded'],
      },
      render: (_a, raw) => {
        const v = raw as { rescinded?: boolean; note?: string }
        return [{ type: 'text', text: v.rescinded ? 'Memory fact rescinded (tombstoned).' : String(v.note ?? 'Not rescinded.') }]
      },
    },
    isConcurrencySafe: () => true,
    async execute(args: Record<string, unknown>, exec?: ToolRunContext) {
      const denial = rootOnlyDenial(exec, 'rescission')
      if (denial !== undefined) return { rescinded: false, ...denial }
      const ok = await pipeline.rescind(String(args.id ?? ''), String(args.reason ?? ''))
      return ok ? { rescinded: true } : { rescinded: false, note: `No active fact with id ${String(args.id)}` }
    },
  })

  ctx.tools.register({
    name: 'memory_confirm',
    description: 'Explicitly confirm a tentative (untrusted) memory fact. Commits it with the operator trust label and a fresh commit time; use only after verifying the fact. Root sessions only: a delegated subagent must report the fact to its parent, which decides whether to confirm. Facts saved with memory_save in a root session are already committed; confirmation applies to tentative claims.',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'The tentative fact id' },
      },
      required: ['id'],
    },
    output: {
      schema: {
        type: 'object', additionalProperties: false,
        properties: { confirmed: { type: 'boolean' }, id: { type: 'string' }, state: { type: 'string' }, code: { type: 'string' }, note: { type: 'string' } },
        required: ['confirmed'],
      },
      render: (_a, raw) => {
        const v = raw as { confirmed?: boolean; id?: string; state?: string; note?: string }
        return [{ type: 'text', text: v.confirmed ? `Memory confirmed: ${String(v.id)} → ${String(v.state)}` : String(v.note ?? 'Not confirmed.') }]
      },
    },
    isConcurrencySafe: () => true,
    async execute(args: Record<string, unknown>, exec?: ToolRunContext) {
      const denial = rootOnlyDenial(exec, 'confirmation')
      if (denial !== undefined) return { confirmed: false, ...denial }
      const id = String(args.id ?? '')
      const row = await pipeline.confirm(id)
      if (row !== null) return { confirmed: true, id: row.id, state: row.state }
      // Distinguish the two no-op cases: an id that exists but is not
      // tentative (memory_save lands committed) is not "unknown".
      const existing = pipeline.get(id)
      if (existing !== undefined) {
        return {
          confirmed: false,
          id: existing.id,
          state: existing.state,
          note: `Already ${existing.state}; confirmation applies only to tentative facts.`,
        }
      }
      return { confirmed: false, note: `Unknown fact id "${id}".` }
    },
  })
}
