/** Agent-owned model selection, its durable projection, and scoped selection overrides.
 * @module @deepseek-ai/dsh-agent/model-selection
 */
import type { Context } from '@deepseek-ai/cordis'
import type { LlmCallConfig } from '@deepseek-ai/dsh-llm'
import type { Model, AgentOptions } from './runtime-types.ts'
import type { ModelSelection } from './types.ts'
import { brandString } from '@deepseek-ai/dsh-brand'
import { resolveGroupRouteHead } from '@deepseek-ai/dsh-util-values'
import type { ReasoningEffortId } from '@deepseek-ai/dsh-llm/types'
import type { Session, EpochHeader } from '@deepseek-ai/dsh-session'
import type { ProjectionDefinition } from '@deepseek-ai/dsh-session-projection'
import { z } from 'zod'

/**
 * Durable model-selection state for one Session. An effort the adapter
 * defaulted on a recorded request is omitted, so later requests resolve the
 * default again instead of pinning it as a choice.
 */
export interface ModelSelectionProjectionState {
  /** Selection used by the latest recorded model request. */
  readonly lastUsed: ModelSelection | null
  /** Later recorded selection not yet used by a matching model request. */
  readonly pending: ModelSelection | null
}

/** Mutable model selection plus the value captured for the current step. */
export interface ModelSelectionRef {
  /** Model selected for the next step that enters prompt assembly. */
  current: ModelSelection | undefined
  /** Selection captured when the current step entered prompt assembly. */
  assembled: ModelSelection | undefined
}

/**
 * Build a detached selection, omitting absent effort and group.
 * @param provider - provider route.
 * @param model - provider-owned model id.
 * @param reasoningEffort - explicit effort; omission follows adapter defaults.
 * @param chain - model-group id whose links route the selection's requests.
 * @returns a detached selection.
 */
function toSelection(
  provider: string,
  model: string,
  reasoningEffort: ReasoningEffortId | undefined,
  chain: string | undefined,
): ModelSelection {
  return {
    provider,
    model,
    ...chain === undefined ? {} : { chain },
    ...reasoningEffort === undefined ? {} : { reasoningEffort },
  }
}

/**
 * Compare provider, model, and model group without comparing reasoning effort.
 * @param left - first selection.
 * @param right - second selection.
 * @returns whether both selections name the same route.
 */
function sameRoute(left: ModelSelection, right: ModelSelection): boolean {
  return left.provider === right.provider && left.model === right.model && left.chain === right.chain
}

/**
 * Compare complete selections, treating absent effort as its own value.
 * @param left - first selection, or no recorded selection.
 * @param right - second selection, or no recorded selection.
 * @returns whether both selections agree.
 */
function sameModelSelection(left: ModelSelection | null, right: ModelSelection | null): boolean {
  return left === right || (left !== null && right !== null
    && sameRoute(left, right) && left.reasoningEffort === right.reasoningEffort)
}

/** Whether a selection names only a model group: blank provider and model plus a chain. */
export function isGroupOnlySelection<
  T extends { readonly provider?: string | undefined; readonly model?: string | undefined; readonly chain?: string | undefined },
>(selection: T): selection is T & { readonly provider: ''; readonly model: ''; readonly chain: string } {
  return selection.provider === '' && selection.model === '' && selection.chain !== undefined && selection.chain !== ''
}

/** Selection a recorded request used, omitting an effort the adapter defaulted. */
function selectionOfHeader({ config, adapterDefaults }: EpochHeader): ModelSelection {
  const chain = (config as LlmCallConfig & { chain?: string }).chain
  return toSelection(
    config.provider,
    config.model,
    adapterDefaults?.reasoningEffort === true ? undefined : config.reasoningEffort,
    chain,
  )
}

const selectionSchema = z.object({
  provider: z.string(),
  model: z.string(),
  chain: z.string().min(1).exactOptional(),
  reasoningEffort: z.string().min(1).transform(brandString<ReasoningEffortId>).exactOptional(),
}).refine(
  value => (value.provider !== '' && value.model !== '') || (value.provider === '' && value.model === '' && value.chain !== undefined),
  { message: 'provider and model must both be non-empty, or both blank with a chain' },
).nullable()

/**
 * Session selection fold: recorded selections become
 * the pending choice, and each request header retires a matching one.
 */
export const modelSelectionProjectionDefinition: Required<Omit<ProjectionDefinition<'modelSelection', ModelSelectionProjectionState>, 'applyBatch'>> = {
  key: 'modelSelection',
  stateVersion: 3,
  stateSchema: z.object({ lastUsed: selectionSchema, pending: selectionSchema }),
  init: () => ({ lastUsed: null, pending: null }),
  apply: (state, event) => {
    if (event.type === 'model/selection') {
      return sameModelSelection(state.pending, event.data) ? state : { ...state, pending: event.data }
    }
    if (event.type !== 'request/header') return state
    const lastUsed = selectionOfHeader(event.data.header)
    // A group-only pending selection is satisfied by any request header that
    // carries its chain; the group intent stays recorded instead of pinning
    // the member that happened to answer.
    if (state.pending !== null && isGroupOnlySelection(state.pending)
      && lastUsed.chain === state.pending.chain) {
      return { lastUsed: state.pending, pending: null }
    }
    // A session already on a group keeps that intent across every later header.
    if (state.pending === null && state.lastUsed !== null && isGroupOnlySelection(state.lastUsed)
      && lastUsed.chain === state.lastUsed.chain) {
      return state
    }
    const pending = sameModelSelection(state.pending, lastUsed) ? null : state.pending
    return sameModelSelection(state.lastUsed, lastUsed) && pending === state.pending ? state : { lastUsed, pending }
  },
  wire: {
    viewSchema: z.object({ lastUsed: selectionSchema, next: selectionSchema }),
    view: state => ({ lastUsed: state.lastUsed, next: state.pending ?? state.lastUsed }),
  },
}

/** A default-model service exposing the live selection and its stored form. */
export interface DefaultModelSelectionSource {
  /** Resolve the live default selection (current head, group id, effort). */
  currentSelection(): ModelSelection
  /** Read the stored default selection without resolving a group member. */
  currentStoredSelection?(): ModelSelection
}

/** Minimal context exposing optional services for the live group resolver. */
export interface LiveModelOptionsContext {
  /** Read one service by name. */
  get: (name: string) => unknown
}

/**
 * Build live Agent options from a default-model source. The returned getters
 * follow the source on every read, a stored group-only default supplies the
 * durable group intent recorded at the first request, and the resolver picks
 * the group's first ready member (skipping cooling routes) with the live
 * default as fallback. Entry points use this one helper instead of spreading a
 * selection resolved once.
 * @param ctx - context exposing the optional `modelChains` and `llm` services.
 * @param source - default-model service (or an equivalent live source).
 * @returns AgentOptions with live route getters, group intent, and resolver.
 */
export function liveDefaultModelOptions(
  ctx: LiveModelOptionsContext,
  source: DefaultModelSelectionSource,
): AgentOptions {
  // Read once at construction so the default route is validated immediately;
  // the getters stay live for later reads.
  void source.currentSelection()
  return {
    get provider() { return source.currentSelection().provider },
    get model() { return source.currentSelection().model },
    get chain() { return source.currentSelection().chain },
    get reasoningEffort() { return source.currentSelection().reasoningEffort },
    groupIntent: () => {
      const stored = source.currentStoredSelection?.()
      if (stored === undefined || !isGroupOnlySelection(stored)) return null
      return {
        provider: '',
        model: '',
        chain: stored.chain,
        ...stored.reasoningEffort === undefined ? {} : { reasoningEffort: stored.reasoningEffort },
      }
    },
    resolveGroupHead: (chain: string) => {
      const head = resolveGroupRouteHead(ctx, chain)
      if (head !== undefined) {
        return {
          provider: head.provider,
          model: head.model,
        }
      }
      const fallback = source.currentSelection()
      if (fallback.provider === '' || fallback.model === '') return undefined
      return {
        provider: fallback.provider,
        model: fallback.model,
        ...fallback.chain === undefined ? {} : { chain: fallback.chain },
        ...fallback.reasoningEffort === undefined ? {} : { reasoningEffort: fallback.reasoningEffort },
      }
    },
  }
}

/**
 * Read and record one Agent's model choices without resolving adapter defaults.
 * @param readState - driver-owned reader for this Session's selection projection.
 * @param session - Session receiving durable model selections.
 * @param options - live route fallback until a selection or request is recorded.
 */
export class AgentModel implements Model {
  constructor(
    private readonly readState: () => ModelSelectionProjectionState,
    private readonly session: Session,
    private readonly options: AgentOptions,
  ) {}

  current(): Readonly<ModelSelection> | undefined {
    const recorded = this.recordedSelection()
    if (recorded !== null) {
      if (isGroupOnlySelection(recorded)) {
        const head = this.options.resolveGroupHead?.(recorded.chain as string)
        if (head !== undefined) {
          return toSelection(
            head.provider,
            head.model,
            recorded.reasoningEffort,
            head.chain ?? recorded.chain,
          )
        }
        const { provider, model, reasoningEffort } = this.options
        if (provider && model) {
          return toSelection(provider, model, recorded.reasoningEffort ?? reasoningEffort, recorded.chain)
        }
        return undefined
      }
      return { ...recorded }
    }
    const { provider, model, reasoningEffort, chain } = this.options
    if (provider && model) return toSelection(provider, model, reasoningEffort, chain)
    if ((provider === '' || provider === undefined) && (model === '' || model === undefined) && chain !== undefined) {
      const head = this.options.resolveGroupHead?.(chain)
      if (head !== undefined) {
        return toSelection(head.provider, head.model, reasoningEffort, head.chain ?? chain)
      }
    }
    return undefined
  }

  select(selection: Readonly<ModelSelection>): void {
    if (sameModelSelection(this.recordedSelection(), selection)) return
    this.session.append(
      'model/selection',
      toSelection(selection.provider, selection.model, selection.reasoningEffort, selection.chain),
    )
  }

  /**
   * Read the durable recorded selection (pending or last used) from the
   * model-selection projection, without resolving a group member.
   * @returns the recorded selection, or null when none exists.
   */
  recordedSelection(): ModelSelection | null {
    const state = this.readState()
    return state.pending ?? state.lastUsed
  }

  /**
   * Read the durable group-only intent for this Agent: a recorded group-only
   * selection, or the stored default group intent supplied by the entry point
   * before any selection is recorded. A named member pick returns null.
   * @returns the group-only selection to record at the first request, or null.
   */
  groupSelection(): ModelSelection | null {
    const recorded = this.recordedSelection()
    if (recorded !== null) return isGroupOnlySelection(recorded) ? recorded : null
    const intent = this.options.groupIntent?.()
    if (intent === undefined || intent === null || !isGroupOnlySelection(intent)) return null
    return {
      provider: '',
      model: '',
      chain: intent.chain,
      ...intent.reasoningEffort === undefined ? {} : { reasoningEffort: intent.reasoningEffort },
    }
  }
}

/**
 * Couple one mutable selection to Agent-scoped prompt assembly and request routing.
 * Prompt assembly snapshots the selected model before delegating, then applies
 * its provider/model pair, model-group id, and effort to request config so a
 * concurrent switch takes effect on a later step instead of splitting the two
 * surfaces. An absent selected effort clears any inherited effort, and an absent
 * selected group id clears any inherited group, restoring the selected model's
 * provider/default behavior.
 *
 * A provider/model change alters only routing; the session appends no
 * model-switch notice (fork decision — the running model needs no narrative
 * about which model produced earlier turns).
 *
 * @param agentCtx - The selected Agent's scoped context.
 * @param selection - Mutable selection owned by the calling entry point. When
 *   omitted, durable selection and routing are already owned by `AgentModel`.
 * @returns Disposer for all scoped waterfall listeners.
 */
export function installModelSelection(agentCtx: Context, selection?: ModelSelectionRef): () => void {
  if (selection === undefined) return () => {}
  const disposeAssembly = agentCtx.on('system-prompt/assemble', async (_assembly, context, next) => {
    // One resolved selection per step: an agent step passes its captured
    // modelSelection into assembly, so a live group head change between step
    // preparation and this hook cannot split the step's route and effort.
    const selected = context.modelSelection ?? selection.current
    const assembled = await next()
    selection.assembled = selected
    if (selected === undefined) return assembled
    return {
      ...assembled,
      variables: {
        ...assembled.variables,
        provider: selected.provider,
        model: selected.model,
        ...(selected.chain === undefined ? {} : { chain: selected.chain }),
      },
    }
  })
  const disposeRequest = agentCtx.on(
    'agent/request',
    async (_payload, next): Promise<LlmCallConfig> => {
      const resolved = await next()
      const selected = selection.assembled
      if (selected === undefined) return resolved
      const {
        reasoningEffort: _inheritedEffort,
        chain: _inheritedChain,
        ...withoutInheritedRouting
      } = resolved as LlmCallConfig & { chain?: string }
      return {
        ...withoutInheritedRouting,
        provider: selected.provider,
        model: selected.model,
        ...selected.reasoningEffort === undefined
          ? {}
          : { reasoningEffort: selected.reasoningEffort },
        ...selected.chain === undefined ? {} : { chain: selected.chain },
      }
    },
  )
  return () => {
    disposeAssembly()
    disposeRequest()
  }
}
