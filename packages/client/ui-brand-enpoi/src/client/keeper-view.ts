/**
 * Browser read of the v2 `keeperBlock` session projection.
 *
 * The standard `useProjection('keeperBlock')` face is the first choice, but a
 * persisted Session opened from a list can start from a cached projection
 * checkpoint written before the unit existed. This direct `session/projections`
 * read is the same host-computed value, so the Watchtower can still show the
 * Keeper block without replaying the log in the browser.
 */

/** One compartment row as the `keeperBlock` projection publishes it. */
export interface KeeperCompartmentView {
  readonly id: string
  readonly title: string
  readonly tier: string
  readonly deterministic: boolean
  readonly seqFrom: number
  readonly seqTo: number
  readonly createdAt: number
  readonly route?: string
  readonly body: string
}

/** The v2 Keeper block plus the compartments that produced it. */
export interface KeeperBlockView {
  readonly block: {
    readonly version: number
    readonly text: string
    readonly createdAt: number
    readonly source: string
  } | null
  readonly route?: string
  readonly compartments: readonly KeeperCompartmentView[]
}

/** Structural living-brief view used when a persisted Session's list row omitted it. */
export interface LivingBriefProjectionView {
  readonly goal?: string
  readonly freshness?: 'live' | 'cooling' | 'stale'
  readonly asOfSeq?: number
  readonly prose?: { readonly text?: string } | null
  readonly decisions?: readonly { readonly text: string }[]
  readonly blockers?: readonly { readonly text: string }[]
  readonly filesTouched?: readonly string[]
}

let rpcSeq = 0

/** Coerce the livingBrief projection value without inventing absent fields. */
function parseLivingBrief(raw: unknown): LivingBriefProjectionView | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined
  const value = raw as Record<string, unknown>
  const prose = value.prose
  const freshness = value.freshness === 'live' || value.freshness === 'cooling' || value.freshness === 'stale'
    ? value.freshness
    : undefined
  const textRows = (input: unknown): readonly { readonly text: string }[] | undefined =>
    Array.isArray(input)
      ? input.flatMap((row) => {
        if (typeof row !== 'object' || row === null) return []
        const text = (row as { readonly text?: unknown }).text
        return typeof text === 'string' ? [{ text }] : []
      })
      : undefined
  const files = Array.isArray(value.filesTouched)
    ? value.filesTouched.filter((file): file is string => typeof file === 'string')
    : undefined
  return {
    ...(typeof value.goal === 'string' ? { goal: value.goal } : {}),
    ...(freshness === undefined ? {} : { freshness }),
    ...(typeof value.asOfSeq === 'number' ? { asOfSeq: value.asOfSeq } : {}),
    ...(prose === null || prose === undefined
      ? {}
      : typeof prose === 'object' && typeof (prose as { readonly text?: unknown }).text === 'string'
        ? { prose: { text: (prose as { readonly text: string }).text } }
        : {}),
    ...(textRows(value.decisions) === undefined ? {} : { decisions: textRows(value.decisions) as readonly { readonly text: string }[] }),
    ...(textRows(value.blockers) === undefined ? {} : { blockers: textRows(value.blockers) as readonly { readonly text: string }[] }),
    ...(files === undefined ? {} : { filesTouched: files }),
  }
}

/** Coerce one wire value, returning undefined when no Keeper block exists yet. */
function parseKeeperBlock(raw: unknown): KeeperBlockView | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined
  const value = raw as {
    block?: { version?: unknown; text?: unknown; createdAt?: unknown; source?: unknown } | null
    route?: unknown
    compartments?: unknown
  }
  const block = value.block
  if (block === null || block === undefined || typeof block.text !== 'string') {
    return { block: null, compartments: [] }
  }
  const compartments = Array.isArray(value.compartments)
    ? value.compartments.flatMap((row) => {
      if (typeof row !== 'object' || row === null) return []
      const c = row as Record<string, unknown>
      if (typeof c.id !== 'string' || typeof c.title !== 'string') return []
      return [{
        id: c.id,
        title: c.title,
        tier: typeof c.tier === 'string' ? c.tier : '',
        deterministic: c.deterministic === true,
        seqFrom: typeof c.seqFrom === 'number' ? c.seqFrom : 0,
        seqTo: typeof c.seqTo === 'number' ? c.seqTo : 0,
        createdAt: typeof c.createdAt === 'number' ? c.createdAt : 0,
        ...(typeof c.route === 'string' && c.route.length > 0 ? { route: c.route } : {}),
        body: typeof c.body === 'string' ? c.body : '',
      }]
    })
    : []
  return {
    block: {
      version: typeof block.version === 'number' ? block.version : 0,
      text: block.text,
      createdAt: typeof block.createdAt === 'number' ? block.createdAt : 0,
      source: typeof block.source === 'string' ? block.source : 'unknown',
    },
    ...(typeof value.route === 'string' && value.route.length > 0 ? { route: value.route } : {}),
    compartments,
  }
}

/**
 * Read one Session's Watchtower projection values directly through the Host.
 * The history opening normally carries them; this fallback covers a persisted
 * Session whose opening baseline predates or omits a unit value.
 * @param sessionId - Session whose projections are read.
 * @returns parsed Keeper block and living brief when present.
 */
async function fetchWatchtowerProjections(sessionId: string): Promise<{
  keeperBlock?: KeeperBlockView
  livingBrief?: LivingBriefProjectionView
}> {
  try {
    rpcSeq += 1
    const res = await fetch('/api/session/projections', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        type: 'client-request',
        method: 'session/projections',
        rpcId: `wt-keeper-${rpcSeq}`,
        payload: { args: { request: { sessionId } } },
      }),
    })
    if (!res.ok) return {}
    const json = await res.json() as {
      result?: {
        ok?: boolean
        value?: { kind?: string; values?: Record<string, unknown> }
      }
    }
    const value = json.result?.ok === true ? json.result.value : undefined
    if (value?.values === undefined) return {}
    const keeperBlock = value.values.keeperBlock === undefined ? undefined : parseKeeperBlock(value.values.keeperBlock)
    const livingBrief = value.values.livingBrief === undefined ? undefined : parseLivingBrief(value.values.livingBrief)
    return {
      ...(keeperBlock === undefined ? {} : { keeperBlock }),
      ...(livingBrief === undefined ? {} : { livingBrief }),
    }
  } catch {
    return {}
  }
}

/**
 * Read the Keeper projection for one Session through the Host. Never throws: a
 * missing gateway or an absent unit answers undefined and the card stays quiet.
 * @param sessionId - Session whose projections are read.
 * @returns the Keeper block and compartment tail, when the unit has folded any.
 */
export async function fetchKeeperProjection(sessionId: string): Promise<KeeperBlockView | undefined> {
  return (await fetchWatchtowerProjections(sessionId)).keeperBlock
}

export { fetchWatchtowerProjections }
