/**
 * Side-chat model routing: an explicit provider/model pair wins; otherwise the
 * shipped `free` model group decides the route. No provider or model id is
 * hardcoded here, and a missing free group is a typed error rather than a
 * silent fallback to a paid model.
 *
 * @module @deepseek-ai/dsh-api-side-chat/model
 */

import type { Context } from '@deepseek-ai/cordis'
import { resolveGroupRouteHead } from '@deepseek-ai/dsh-util-values'

/**
 * Shipped model-group id for zero-priced models. Matches `BASELINE_CHAIN` in
 * `@deepseek-ai/dsh-agent-default-model` and the `chain: free` rows in the
 * USB bundle and first-run seed.
 *
 * The group is trusted as configured: the shipped `free` group uses a
 * `zeroPrice` selector, but a user-edited `free` row with explicit links is
 * used as-is by the LLM runtime, which has no cost metadata to reject a paid
 * member. Side chat therefore cannot prove a user-edited group is free.
 */
export const FREE_CHAIN = 'free'

/** Typed side-chat failure codes. */
export type SideChatErrorCode =
  | 'side-chat/no-free-model'
  | 'side-chat/invalid-route'
  | 'side-chat/session-not-found'
  | 'side-chat/session-query-unavailable'
  | 'side-chat/session-corrupt'
  | 'side-chat/thread-not-found'
  | 'side-chat/thread-exists'
  | 'side-chat/invalid-thread-id'
  | 'side-chat/limit'
  | 'side-chat/question-too-large'
  | 'side-chat/route-unavailable'
  | 'side-chat/busy'
  | 'side-chat/stopped'
  | 'side-chat/timeout'
  | 'side-chat/failed'

/** Typed side-chat error carried across the Remote boundary. */
export class SideChatError extends Error {
  /**
   * @param code - stable typed failure code.
   * @param message - human-readable explanation.
   */
  constructor(readonly code: SideChatErrorCode, message: string) {
    super(message)
    this.name = 'SideChatError'
  }
}

/** Resolved route for one side-chat call. */
export interface SideChatRoute {
  /** Provider route id. */
  readonly provider: string
  /** Model id on that route. */
  readonly model: string
  /** Model group id when the route came from a group. */
  readonly chain?: string
  /** Adapter-owned reasoning effort, when selected. */
  readonly effort?: string
}

/**
 * Resolve the route for one ask.
 * @param ctx - context exposing the optional `modelChains` and `llm` services.
 * @param request - optional explicit provider/model/effort.
 * @returns the explicit pair, or the first ready member of the free group.
 * @throws {SideChatError} when only one of provider/model is given, or no free member exists.
 */
export function resolveSideChatRoute(
  ctx: Context,
  request: { readonly provider?: string; readonly model?: string; readonly effort?: string; readonly group?: string },
  defaultRoute = 'free',
): SideChatRoute {
  const provider = request.provider?.trim() ?? ''
  const model = request.model?.trim() ?? ''
  const effort = request.effort?.trim() ?? ''
  if (provider !== '' || model !== '') {
    if (provider === '' || model === '') {
      throw new SideChatError('side-chat/invalid-route', 'An explicit provider and model must be supplied together.')
    }
    return { provider, model, ...effort === '' ? {} : { effort } }
  }
  const requestedGroup = request.group?.trim() ?? ''
  const configured = requestedGroup !== '' ? requestedGroup : defaultRoute.trim()
  if (configured !== '' && configured !== FREE_CHAIN) {
    const slash = configured.indexOf('/')
    if (slash > 0 && slash < configured.length - 1) {
      return {
        provider: configured.slice(0, slash),
        model: configured.slice(slash + 1),
        ...effort === '' ? {} : { effort },
      }
    }
    const configuredHead = resolveGroupRouteHead(ctx, configured)
    if (configuredHead === undefined) {
      throw new SideChatError(
        'side-chat/route-unavailable',
        `Default side-chat model group is no longer available: ${configured}`,
      )
    }
    const configuredEffort = effort === '' ? configuredHead.effort : effort
    return {
      provider: configuredHead.provider,
      model: configuredHead.model,
      chain: configured,
      ...configuredEffort === undefined ? {} : { effort: configuredEffort },
    }
  }
  const head = resolveGroupRouteHead(ctx, FREE_CHAIN)
  if (head === undefined) {
    throw new SideChatError(
      'side-chat/no-free-model',
      'No free model is available in the free model group. Configure a free provider or pass an explicit provider and model.',
    )
  }
  const selectedEffort = effort === '' ? head.effort : effort
  return {
    provider: head.provider,
    model: head.model,
    chain: FREE_CHAIN,
    ...selectedEffort === undefined ? {} : { effort: selectedEffort },
  }
}
