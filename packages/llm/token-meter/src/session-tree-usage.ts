/**
 * Session-tree token-usage aggregation over the Client list snapshot.
 *
 * The list snapshot carries each listed Session's summary projections
 * (including `tokenUsage`) and the parent's durable `subagentCatalog`. This
 * helper folds one root Session's own usage plus every descendant's usage and
 * returns the per-child rows for display next to the own-only totals. It is a
 * pure function of the snapshot, so views can memoize it on snapshot identity.
 *
 * Lives in the inline-safe token-meter client wire layer so every client
 * plugin can share it without a cross-plugin value import.
 *
 * @module @deepseek-ai/dsh-token-meter/session-tree-usage
 */

/** Structural list-snapshot face this helper reads (Client Session list). */
export interface SessionTreeUsageSource {
  readonly byId: Readonly<Record<string, unknown>>
  readonly projectionsBySession: Readonly<Record<string, unknown>>
}

/** The four disjoint provider-reported token buckets as seen on the wire. */
export interface SessionUsageBuckets {
  readonly uncachedInputTokens: number
  readonly outputTokens: number
  readonly cacheReadTokens: number
  readonly cacheWriteTokens: number
}

/** One descendant Session's own usage row in the tree roll-up. */
export interface SessionTreeUsageChild {
  readonly sessionId: string
  /** Display label (title, catalog label, or id). */
  readonly label: string
  /** Direct parent Session in the tree. */
  readonly parentSessionId: string
  /** Edge distance from the requested root; direct children are 1. */
  readonly depth: number
  /** This child's own usage; absent when no loaded projection reports one. */
  readonly usage?: SessionUsageBuckets
}

/** Own and tree-total usage for one root Session and its descendants. */
export interface SessionTreeUsage {
  readonly sessionId: string
  /** The root Session's own usage from its summary projection, when loaded. */
  readonly own?: SessionUsageBuckets
  /** Root own usage plus every descendant's usage, when any bucket is known. */
  readonly total?: SessionUsageBuckets
  /** Descendants in pre-order, one row each. */
  readonly children: readonly SessionTreeUsageChild[]
}

function isFiniteCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
}

function bucketsOf(value: unknown): SessionUsageBuckets | undefined {
  if (value === null || typeof value !== 'object') return undefined
  const record = value as Record<string, unknown>
  if (!isFiniteCount(record['uncachedInputTokens']) || !isFiniteCount(record['outputTokens'])
    || !isFiniteCount(record['cacheReadTokens']) || !isFiniteCount(record['cacheWriteTokens'])) {
    return undefined
  }
  return {
    uncachedInputTokens: record['uncachedInputTokens'],
    outputTokens: record['outputTokens'],
    cacheReadTokens: record['cacheReadTokens'],
    cacheWriteTokens: record['cacheWriteTokens'],
  }
}

function addBuckets(
  total: SessionUsageBuckets | undefined,
  next: SessionUsageBuckets | undefined,
): SessionUsageBuckets | undefined {
  if (next === undefined) return total
  if (total === undefined) return { ...next }
  return {
    uncachedInputTokens: total.uncachedInputTokens + next.uncachedInputTokens,
    outputTokens: total.outputTokens + next.outputTokens,
    cacheReadTokens: total.cacheReadTokens + next.cacheReadTokens,
    cacheWriteTokens: total.cacheWriteTokens + next.cacheWriteTokens,
  }
}

/** Read one Session's `tokenUsage` summary value from the list snapshot. */
function usageOf(state: SessionTreeUsageSource, sessionId: string): SessionUsageBuckets | undefined {
  const projection = state.projectionsBySession[sessionId] as { values?: Readonly<Record<string, unknown>> } | undefined
  const fromProjection = projection?.values
  const projected = bucketsOf(fromProjection?.['tokenUsage'])
  if (projected !== undefined) return projected
  const summary = state.byId[sessionId] as { projectionValues?: Readonly<Record<string, unknown>> } | undefined
  const values = summary?.projectionValues
  return bucketsOf(values?.['tokenUsage'])
}

interface ChildEdge {
  readonly id: string
  readonly label?: string
}

/** Direct-child edges from parent catalogs and subagent-origin list rows. */
function directChildren(state: SessionTreeUsageSource, parentId: string): readonly ChildEdge[] {
  const found = new Map<string, ChildEdge>()
  for (const [sessionId, projection] of Object.entries(state.projectionsBySession)) {
    if (sessionId !== parentId) continue
    const values = (projection as { values?: Readonly<Record<string, unknown>> } | undefined)?.values ?? {}
    const catalog = values['subagentCatalog']
    if (!Array.isArray(catalog)) continue
    for (const entry of catalog) {
      if (entry === null || typeof entry !== 'object') continue
      const row = entry as { id?: unknown; label?: unknown; mode?: unknown }
      if (typeof row.id !== 'string' || row.id === '' || row.mode === 'external') continue
      found.set(row.id, {
        id: row.id,
        ...(typeof row.label === 'string' && row.label !== '' ? { label: row.label } : {}),
      })
    }
  }
  for (const entry of Object.values(state.byId)) {
    const summary = entry as { id?: unknown; parentId?: unknown; origin?: unknown }
    if (typeof summary.id !== 'string' || summary.parentId !== parentId || summary.origin !== 'subagent') continue
    if (!found.has(summary.id)) found.set(summary.id, { id: summary.id })
  }
  return [...found.values()]
}

/**
 * Aggregate one Session's own usage and every descendant's usage from the
 * Client list snapshot, with one row per descendant.
 * @param state - current Client Session list snapshot.
 * @param rootSessionId - Session whose tree is summarized.
 * @returns own/total buckets and ordered per-child rows.
 */
export function sessionTreeUsage(state: SessionTreeUsageSource, rootSessionId: string): SessionTreeUsage {
  const own = usageOf(state, rootSessionId)
  const children: SessionTreeUsageChild[] = []
  const seen = new Set<string>([rootSessionId])
  let total = own
  const visit = (parentId: string, depth: number): void => {
    for (const edge of directChildren(state, parentId)) {
      if (seen.has(edge.id)) continue
      seen.add(edge.id)
      const usage = usageOf(state, edge.id)
      const summary = state.byId[edge.id] as { title?: string; displayTitle?: string } | undefined
      const label = summary?.title ?? summary?.displayTitle ?? edge.label ?? edge.id
      children.push({
        sessionId: edge.id,
        label,
        parentSessionId: parentId,
        depth,
        ...(usage === undefined ? {} : { usage }),
      })
      total = addBuckets(total, usage)
      visit(edge.id, depth + 1)
    }
  }
  visit(rootSessionId, 1)
  return {
    sessionId: rootSessionId,
    ...(own === undefined ? {} : { own }),
    ...(total === undefined ? {} : { total }),
    children,
  }
}
