/**
 * `keeperBlock` session projection — the browser-facing view of the v2 Keeper.
 *
 * The v2 fold writes `context/keeper-block` (the rendered Markdown the model
 * receives) and `context/compartment` rows. The Watchtower's Context Keeper card
 * needs both without replaying the session log in the browser, so this pure
 * fold keeps the newest block and a bounded tail of compartments. It is a
 * projection, not an authority: every value is copied from the durable events
 * and nothing is invented. Compartment bodies are clipped only for the wire
 * snapshot (the full row stays in the log).
 *
 * @module dsh-enpoi-context-keeper/keeper-block-projection
 */

import { z } from 'zod'

/** Newest compartments kept in the projection (the log keeps every row). */
export const MAX_KEEPER_COMPARTMENTS = 50

/** Compartment body characters kept in the wire snapshot. */
export const MAX_COMPARTMENT_BODY_CHARS = 1600

const compartmentSchema = z.object({
  id: z.string(),
  title: z.string(),
  tier: z.string(),
  deterministic: z.boolean(),
  seqFrom: z.number().int().nonnegative(),
  seqTo: z.number().int().nonnegative(),
  createdAt: z.number().nonnegative(),
  route: z.string().optional(),
  body: z.string(),
}).strict()

const blockSchema = z.object({
  version: z.number().int().nonnegative(),
  text: z.string(),
  createdAt: z.number().nonnegative(),
  source: z.string(),
}).strict()

/** Fold state and client wire value (the projection publishes no extra fields). */
export const keeperBlockStateSchema = z.object({
  block: blockSchema.nullable(),
  route: z.string().optional(),
  compartments: z.array(compartmentSchema),
}).strict()

export type KeeperBlockState = z.infer<typeof keeperBlockStateSchema>

/** One compartment as the card renders it. */
export type KeeperCompartmentView = z.infer<typeof compartmentSchema>

/** The projection unit registered on `ctx.sessionProjections`. */
export const keeperBlockProjectionDefinition = {
  key: 'keeperBlock' as const,
  stateVersion: 1,
  stateSchema: keeperBlockStateSchema,
  init: (): KeeperBlockState => ({ block: null, compartments: [] }),
  apply: foldKeeperBlock,
  wire: {
    viewSchema: keeperBlockStateSchema,
    view: (state: KeeperBlockState): KeeperBlockState => state,
  },
}

/** Parse an ISO timestamp to epoch ms; malformed values fall back to 0. */
function createdAtMs(value: unknown): number {
  if (typeof value !== 'string' || value.length === 0) return 0
  const parsed = Date.parse(value)
  return Number.isFinite(parsed) ? parsed : 0
}

/** Clip a body by code points with an explicit truncation marker. */
function clipBody(text: string): string {
  const chars = Array.from(text)
  return chars.length <= MAX_COMPARTMENT_BODY_CHARS
    ? text
    : `${chars.slice(0, MAX_COMPARTMENT_BODY_CHARS - 1).join('')}…`
}

/**
 * Fold one session event. Unrelated events return the same reference so the
 * projection registry can skip change propagation.
 * @param state - current block and compartment tail.
 * @param event - durable session event.
 * @returns the next state.
 */
export function foldKeeperBlock(
  state: KeeperBlockState,
  event: { type: string; data?: unknown },
): KeeperBlockState {
  if (event.type === 'context/keeper-block') {
    const version = (event.data as { version?: Record<string, unknown> } | undefined)?.version
    if (version === undefined || typeof version.body !== 'string') return state
    return {
      ...state,
      block: {
        version: typeof version.version === 'number' && Number.isFinite(version.version) ? Math.max(0, Math.floor(version.version)) : 0,
        text: version.body,
        createdAt: createdAtMs(version.createdAt),
        source: typeof version.source === 'string' && version.source.length > 0 ? version.source : 'unknown',
      },
    }
  }
  if (event.type === 'context/compartment') {
    const compartment = (event.data as { compartment?: Record<string, unknown> } | undefined)?.compartment
    if (compartment === undefined) return state
    const route = typeof compartment.sourceRoute === 'string' && compartment.sourceRoute.length > 0
      ? compartment.sourceRoute
      : undefined
    const row: KeeperCompartmentView = {
      id: typeof compartment.id === 'string' ? compartment.id : '',
      title: typeof compartment.title === 'string' ? compartment.title : '',
      tier: typeof compartment.tier === 'string' ? compartment.tier : '',
      deterministic: compartment.deterministic === true,
      seqFrom: typeof compartment.seqFrom === 'number' ? Math.max(0, Math.floor(compartment.seqFrom)) : 0,
      seqTo: typeof compartment.seqTo === 'number' ? Math.max(0, Math.floor(compartment.seqTo)) : 0,
      createdAt: createdAtMs(compartment.createdAt),
      body: typeof compartment.body === 'string' ? clipBody(compartment.body) : '',
      ...(route === undefined ? {} : { route }),
    }
    const compartments = [...state.compartments, row].slice(-MAX_KEEPER_COMPARTMENTS)
    return {
      ...state,
      ...(route === undefined ? {} : { route }),
      compartments,
    }
  }
  return state
}
