/**
 * Shared in-process child composition: the delegation-depth budget, the
 * durable session metadata, the resolved child `AgentOptions`, the delegated
 * policy seed, and the scoped setup used by local activations.
 *
 * @module @deepseek-ai/dsh-subagent/child-agent
 */

import type { Context } from '@deepseek-ai/cordis'
import { isGroupOnlySelection, type Agent, type AgentOptions, type CreateAgentOptions, type ModelSelection } from '@deepseek-ai/dsh-agent'
import type { ReasoningEffortId } from '@deepseek-ai/dsh-llm/types'
import { resolveGroupRouteHead } from '@deepseek-ai/dsh-util-values'
import type { SandboxMode } from '@deepseek-ai/dsh-sandbox'
import type { Session } from '@deepseek-ai/dsh-session'
import { PERSONA_PREFIX_SECTION } from '@deepseek-ai/dsh-system-prompt'
import type { ToolRestriction } from '@deepseek-ai/dsh-tools'
import { scopeOf } from '@deepseek-ai/dsh-scope'
// Type-only: make `ctx.get('sandboxPolicy')`, `ctx.get('approval')`, and
// `ctx.get('permissionPresets')` resolve to their services when composed — delegation consumes them
// opportunistically (the documented `ctx.get` pattern), never as a hard dep —
// and merge the inherited permission session-event payloads.
import type {} from '@deepseek-ai/dsh-sandbox-policy'
import type {} from '@deepseek-ai/dsh-user-approval'
import type {} from '@deepseek-ai/dsh-permission-presets'
// Type-only: make `ctx.get('agentPresets')` resolve to the preset roster when
// composed — a child inherits its parent's composition opportunistically (the
// documented `ctx.get` pattern), never as a hard dep. A rosterless deployment
// keeps its model-facing rows on the host plane, where the child already sees
// them through the tool registry's global layer.
import type {} from '@deepseek-ai/dsh-agent-preset-registry'
import { delegationDepthOf } from './depth.ts'
import { SubagentError } from './error.ts'

/** Thrown when starting a child would exceed the requested depth cap; `code` is `DEPTH_EXCEEDED`. */
export class SubagentDepthError extends SubagentError {
  constructor(public readonly attemptedDepth: number, public readonly maxDepth: number) {
    super(`subagent depth ${attemptedDepth} exceeds maxDepth ${maxDepth}`, 'DEPTH_EXCEEDED')
    this.name = 'SubagentDepthError'
  }
}

/**
 * Resolve the child's delegation depth from its parent and enforce an optional
 * cap. The persisted parent header is the monotone floor, so a resumed parent
 * cannot delegate as if it were top-level.
 * @param parent - the delegating parent agent.
 * @param maxDepth - optional absolute cap the resolved depth must not exceed.
 * @returns the child's non-negative safe-integer depth.
 * @throws {SubagentDepthError} when the resolved depth exceeds `maxDepth`.
 * @throws {SubagentError} `INVALID_DEPTH` when the resolved depth leaves the safe-integer range.
 */
export function resolveChildDepth(parent: Agent, maxDepth: number | undefined): number {
  const childDepth = delegationDepthOf(parent) + 1
  if (!Number.isSafeInteger(childDepth)) {
    throw new SubagentError('subagent child depth exceeds the safe-integer range', 'INVALID_DEPTH')
  }
  if (maxDepth !== undefined && childDepth > maxDepth) {
    throw new SubagentDepthError(childDepth, maxDepth)
  }
  return childDepth
}

/**
 * Return a live group-head resolver for an Agent, preferring its own resolver
 * and otherwise resolving through the optional `modelChains` service on its
 * context (falling back to the Agent's concrete route when no member resolves).
 * The returned function is never serialized or persisted.
 * @param agent - Agent whose context/model-group service may answer.
 * @param ctx - optional service context when the Agent has none.
 * @returns a resolver, or undefined when neither a resolver nor a context exists.
 */
export function groupHeadResolverFor(
  agent: Agent,
  ctx?: { get: (name: string) => unknown },
): AgentOptions['resolveGroupHead'] {
  const direct = agent.options.resolveGroupHead
  if (direct !== undefined) return direct
  const source = ctx ?? (agent as unknown as { ctx?: { get: (name: string) => unknown } }).ctx
  if (source === undefined) return undefined
  return (chain: string) => {
    const head = resolveGroupRouteHead(source as never, chain)
    if (head !== undefined) {
      return {
        provider: head.provider,
        model: head.model,
        ...head.effort === undefined ? {} : { reasoningEffort: head.effort as ReasoningEffortId },
      }
    }
    const provider = agent.options.provider
    const model = agent.options.model
    if (provider === undefined || provider === '' || model === undefined || model === '') return undefined
    return {
      provider,
      model,
      ...agent.options.chain === undefined ? {} : { chain: agent.options.chain },
      ...agent.options.reasoningEffort === undefined ? {} : { reasoningEffort: agent.options.reasoningEffort },
    }
  }
}

/**
 * Resolve the parent values inherited by a child. The latest request header
 * owns provider, model, and reasoning effort after request-time selection;
 * creation options remain the fallback before the first request and retain
 * the configured output-token limit.
 * @param parent - delegating parent Agent.
 * @returns detached Agent options for child-option merging.
 */
export function parentAgentOptionsForDelegation(parent: Agent): AgentOptions {
  // The live resolver is a function and is never spread into inherited
  // options; it is attached explicitly only when the child inherits a group.
  const parentResolver = groupHeadResolverFor(parent)
  const { resolveGroupHead: _parentResolver, ...parentOptionFields } = parent.options
  const requestConfig = parent.session.requestHeader()?.config
  // Read the existing modelSelection projection instead of scanning the event
  // log: long Sessions can hold over 100k events.
  const lastSelection = (parent as unknown as {
    model?: { recordedSelection?: () => ModelSelection | null }
  }).model?.recordedSelection?.() ?? undefined
  // A parent on a group-only selection (blank provider/model plus chain)
  // passes the group itself to the child, so the child's requests also let
  // the group decide. A member pick inside a group passes that member.
  if (lastSelection !== undefined && isGroupOnlySelection(lastSelection)
    && (requestConfig === undefined
      || (requestConfig as { chain?: string }).chain === lastSelection.chain)) {
    const {
      provider: _createdProvider,
      model: _createdModel,
      reasoningEffort: _createdReasoningEffort,
      chain: _createdChain,
      ...createdOptions
    } = parentOptionFields
    return {
      ...createdOptions,
      provider: '',
      model: '',
      chain: lastSelection.chain,
      ...lastSelection.reasoningEffort === undefined
        ? {}
        : { reasoningEffort: lastSelection.reasoningEffort },
      ...parentResolver === undefined ? {} : { resolveGroupHead: parentResolver },
    }
  }
  if (requestConfig === undefined) return parentOptionFields
  const {
    provider: _createdProvider,
    model: _createdModel,
    reasoningEffort: _createdReasoningEffort,
    chain: _createdChain,
    ...createdOptions
  } = parentOptionFields
  // The model-group id is route state too: a child that inherits this route
  // must carry the same group or its own step failover falls back to a single
  // model. `LlmCallConfig` does not declare the fork's optional field, so read
  // it through the same structural cast the agent loop uses.
  const chain = (requestConfig as { chain?: string }).chain
  return {
    ...createdOptions,
    provider: requestConfig.provider,
    model: requestConfig.model,
    ...chain === undefined ? {} : { chain },
    ...requestConfig.reasoningEffort === undefined
      ? {}
      : { reasoningEffort: requestConfig.reasoningEffort },
  }
}

/**
 * Resolve the child's `AgentOptions`: the parent's provider/model,
 * reasoning-effort, model group, and maxTokens values unless the request
 * overrides them, stamped with the child's own delegation depth. Changing the
 * route without naming an effort clears the parent's route-owned effort so the
 * selected model resolves its own default. The model group follows the
 * parent's route: an override that leaves the route alone inherits it, while a
 * child that selects a different provider/model drops an unnamed inherited
 * group (a group is only meaningful for the route it was resolved against).
 * @param parent - the delegating parent whose route the child inherits.
 * @param requested - per-child overrides, if any.
 * @param childDepth - the resolved delegation depth to stamp.
 * @returns the resolved options for `ctx.agents.create()`.
 */
export function resolveChildAgentOptions(
  parent: Agent,
  requested: AgentOptions | undefined,
  childDepth: number,
): AgentOptions {
  const parentOptions = parentAgentOptionsForDelegation(parent)
  const parentProvider = parentOptions.provider
  const parentModel = parentOptions.model
  const parentReasoningEffort = parentOptions.reasoningEffort
  const parentMaxTokens = parentOptions.maxTokens
  const parentResolver = groupHeadResolverFor(parent)
  // Never carry a caller-supplied resolver through the requested overrides;
  // the child gets the parent's live resolver explicitly when it rides a group.
  const { resolveGroupHead: _requestedResolver, ...requestedFields } = requested ?? {}
  const resolved: AgentOptions = {
    ...parentProvider !== undefined ? { provider: parentProvider } : {},
    ...parentModel !== undefined ? { model: parentModel } : {},
    ...parentReasoningEffort !== undefined ? { reasoningEffort: parentReasoningEffort } : {},
    ...parentMaxTokens !== undefined ? { maxTokens: parentMaxTokens } : {},
    ...requestedFields,
    subagentDepth: childDepth,
  }
  // A group-only parent has no concrete provider/model side to inherit. If the
  // caller overrides only one side of the pair, complete it from the parent's
  // live group head so the child never starts on a half-blank route.
  const parentGroupOnly = isGroupOnlySelection(parentOptions)
  const providerMissing = requestedFields.provider === undefined || requestedFields.provider === ''
  const modelMissing = requestedFields.model === undefined || requestedFields.model === ''
  if (parentGroupOnly && providerMissing !== modelMissing) {
    const head = parentResolver?.(parentOptions.chain as string)
    if (head === undefined) {
      throw new SubagentError(
        'child route override must name both provider and model: the group-only parent has no resolvable member for the missing side',
        'INVALID_CHILD_ROUTE',
      )
    }
    if (providerMissing) resolved.provider = head.provider
    else resolved.model = head.model
  }
  const routeChanged = resolved.provider !== parentProvider || resolved.model !== parentModel
  if (routeChanged && requestedFields.reasoningEffort === undefined) delete resolved.reasoningEffort
  // An explicit group always wins; otherwise the child rides the parent's
  // group only while it still rides the parent's route.
  const chain = requestedFields.chain !== undefined
    ? requestedFields.chain
    : routeChanged ? undefined : parentOptions.chain
  if (chain === undefined) delete resolved.chain
  else resolved.chain = chain
  // A child on a group-only selection resolves each request through the live
  // resolver. A concrete member or single-model child needs no resolver.
  if (isGroupOnlySelection(resolved) && parentResolver !== undefined) {
    resolved.resolveGroupHead = parentResolver
  } else {
    delete resolved.resolveGroupHead
  }
  return resolved
}

/**
 * Build the child session's durable creation metadata: the parent's workspace,
 * its direct lineage, coarse product origin, the recursion budget that must
 * survive persistence, the seed boundary that separates inherited parent
 * history from child work, and the composition the child runs under.
 *
 * Omitted selection uses the parent's live composition, including any switch
 * made while the parent was blank.
 * @param parent - the delegating parent agent.
 * @param childDepth - the resolved delegation depth to persist.
 * @param isSeeded - whether this child inherits a parent-log prefix, including an explicitly empty one.
 * @param selectedPreset - independent selection, or omission to inherit the parent.
 * @returns the `meta` for `ctx.agents.create()`.
 */
export function childSessionMeta(
  parent: Agent,
  childDepth: number,
  isSeeded: boolean,
  selectedPreset?: string,
): NonNullable<CreateAgentOptions['meta']> {
  const parentHeader = parent.session.header
  const agentPreset = selectedPreset ?? parent.ctx.get('agentPresets')?.composedPreset(parent.ctx)
  return {
    ...parentHeader.cwd !== undefined ? { cwd: parentHeader.cwd } : {},
    ...agentPreset === undefined ? {} : { agentPreset },
    parentSession: parentHeader.id,
    isSeeded,
    // Navigation classification only; the descriptor remains the authority
    // for mode and continuation capability.
    origin: 'subagent',
    // Durable: the recursion budget must survive persistence and resume.
    delegationDepth: childDepth,
  }
}

/** The scoped composition a child agent's creation window applies. */
export interface ChildComposition {
  /** Preset to mount; omission shares a supplied creator or uses host composition. */
  readonly agentPreset?: string | undefined
  /** Historical descriptor persona reapplied only during cold resume. */
  readonly persona?: string | undefined
  /** Historical descriptor tool restriction reapplied only during cold resume. */
  readonly toolFilter?: ToolRestriction | undefined
  /** Optional skill allowlist for this child (role/dispatch narrowing). */
  readonly skillFilter?: readonly string[] | undefined
  /** Trusted spawn role for role-scoped host policy (project briefing). */
  readonly role?: string | undefined
}

/** Structural slice of the subagent service the child briefing seam uses. */
interface ChildBriefingHost {
  briefingFor?: (request: { session: unknown; role?: string }) => string
}

/**
 * Model-facing delegation-scope and message-authorship statement for every in-process child. A
 * runtime-context contribution rather than a system-prompt section, so the
 * deployment's system prompt stays uniform across parents and children.
 * Framework-neutral: no tool name is promised here unless the child's composed
 * surface resolves it (see {@link SUBAGENT_WHITEBOARD_GUIDANCE}).
 */
export const SUBAGENT_DELEGATION_CONTEXT
  = 'You are a delegated subagent: your permission scope was fixed when you were started and cannot be '
    + 'widened from inside this session. A call that needs approval is forwarded to the session that '
    + 'delegated you, and this turn suspends until it resolves; do not work around a denial by other '
    + 'means. If a call is refused, adapt the task or state the limitation in your reply — never infer '
    + 'around it. Messages from other agents begin with "Agent <name> sent a message:". Other user '
    + 'messages come from the human user, who reads this conversation directly. You can still message '
    + 'other agents to coordinate, but answer the human user in your reply. '
    + 'Use the dedicated read, grep, and glob tools to inspect files. Do not shell out to an interpreter '
    + '(bash -c with python3/node -e) to read, decode, or pretty-print a file — those commands require '
    + 'approval, while the dedicated file tools are the supported, approval-free path. '
    + 'A bash command that outlives the executor timeout keeps running as a background job owned by '
    + 'this session; collect its output with job_output (wait: true) instead of re-running the command.'

/**
 * Board guidance appended to {@link SUBAGENT_DELEGATION_CONTEXT} only when
 * the child's final composed tool surface resolves `board_read`. The board is
 * a profile plugin: a headless, SDK, ACP, or board-free composition must never
 * be told to use a tool it does not have. (Legacy whiteboard_* aliases are
 * retired; board_read is canonical.)
 */
export const SUBAGENT_WHITEBOARD_GUIDANCE
  = 'Your parent\'s project briefing board (project, paths, conventions, current focus) is part of your system prompt under "Project briefing" and is refreshed automatically when the parent changes it. board_read returns the same text with its version, for when you need to confirm the latest revision.'

/** Whether the child's composed surface (after its tool filter) resolves the board read tool. */
function hasWhiteboardTool(childCtx: Context): boolean {
  return childCtx.get('tools')?.get('board_read', scopeOf(childCtx)) !== undefined
}

/**
 * Compose a child before publication and restore historical descriptor overrides.
 * Explicit selection mounts the named preset. Omission joins a supplied creator's
 * current generation; a restored child without a saved preset uses host composition.
 * Registrations belong to the child's scope.
 * @param childCtx - the child agent's scoped creation context.
 * @param parent - creator for fresh delegation; absent during target-only restoration.
 * @param composition - independent preset and any overrides read from a historical descriptor.
 * @returns A promise when mounting an independent preset; otherwise completes synchronously.
 * @throws {SubagentError} `PRESET_UNAVAILABLE` when a preset is selected but the preset
 *   service is absent. An unknown or unloadable selected preset rejects with the registry's
 *   `RemoteError` code.
 */
export function applyChildComposition(
  childCtx: Context,
  parent: Agent | undefined,
  composition: ChildComposition,
): void | Promise<void> {
  if (composition.agentPreset !== undefined) {
    const presets = childCtx.get('agentPresets')
    if (presets === undefined) {
      throw new SubagentError('selecting a child agent preset requires the agent-presets service', 'PRESET_UNAVAILABLE')
    }
    return presets.mount(childCtx, composition.agentPreset).then(() => {
      applyChildOverrides(childCtx, composition)
    })
  }
  if (parent !== undefined) childCtx.get('agentPresets')?.composeFrom(childCtx, parent.ctx)
  applyChildOverrides(childCtx, composition)
}

function applyChildOverrides(childCtx: Context, composition: ChildComposition): void {
  // The filter is applied before the prompt rows so the whiteboard gate reads
  // the child's FINAL surface: a role that denies the board or a composition
  // that never mounts it must not be told to call it.
  if (composition.toolFilter !== undefined) childCtx.tools.restrict(composition.toolFilter)
  if (composition.skillFilter !== undefined) {
    try {
      const provide = (childCtx as unknown as { provide?: (name: string, value: unknown) => () => void }).provide
      if (provide !== undefined && childCtx.get('skillFilter') === undefined) {
        provide.call(childCtx, 'skillFilter', { allowed: [...composition.skillFilter] })
      }
    } catch { /* a composition without the child ctx seam keeps the default skill catalog */ }
  }
  childCtx.systemPrompt.context({
    name: 'subagent:delegation',
    order: childCtx.systemPrompt.getContextOrder('SUBAGENT_DELEGATION'),
    text: SUBAGENT_DELEGATION_CONTEXT
      + (hasWhiteboardTool(childCtx) ? ` ${SUBAGENT_WHITEBOARD_GUIDANCE}` : ''),
  })
  // The project board is the durable briefing an orchestrator would otherwise
  // have to repeat in every spawn. It is a normal system section (not runtime
  // context), so `includeRuntimeContext: false` cannot drop it, and the
  // provider fails open to an empty string when no board exists.
  // Bind the host method: it reads `this.briefingProvider`, so an unbound
  // reference would throw (and fail open to an empty briefing) when called.
  const briefingHost = childCtx.get('subagents') as ChildBriefingHost | undefined
  const briefingFor = briefingHost?.briefingFor?.bind(briefingHost)
  if (briefingFor !== undefined) {
    const role = composition.role
    childCtx.systemPrompt.section({
      name: 'project:briefing',
      order: 10,
      text: (assembly) => {
        try {
          if (assembly?.session === undefined) return ''
          // Resolve the host at render time (method-bound through property
          // access) so a board change re-renders on the child's next assembly
          // and a replaced subagent service is picked up.
          const host = childCtx.get('subagents') as ChildBriefingHost | undefined
          if (host?.briefingFor === undefined) return ''
          return host.briefingFor({ session: assembly.session, ...role === undefined ? {} : { role } })
        } catch {
          return ''
        }
      },
    })
  }
  if (composition.persona !== undefined) {
    childCtx.systemPrompt.section({
      name: PERSONA_PREFIX_SECTION,
      order: childCtx.systemPrompt.getSectionOrder('DEPLOYMENT_PERSONA_PREFIX'),
      text: composition.persona,
    })
    // A parent preset may carry a per-preset persona suffix (its doctrine tail). The child
    // persona is complete on its own, so shadow the inherited tail away for this child alone —
    // the same nearest-scope shadow the prefix uses. Without this, a profile whose presets
    // split shared base (prefix) from per-preset tail (suffix) would leak the parent's doctrine
    // into every delegated child.
    childCtx.systemPrompt.section({
      name: 'deployment:persona-suffix',
      order: childCtx.systemPrompt.getSectionOrder('DEPLOYMENT_PERSONA_SUFFIX'),
      text: '',
    })
  }
}

/** Policy seeded onto a child session's log at the delegation boundary. */
export interface DelegatedPolicyOverrides {
  /**
   * The parent's current preset identity when it runs in Auto or Full access;
   * the child keeps it under the pinned `never` approval policy.
   */
  readonly permissionPreset: 'auto' | 'danger-full-access' | undefined
  /** The parent session's explicit sandbox-mode override, or `undefined` without one. */
  readonly sandboxMode: SandboxMode | undefined
  /**
   * `'never'` whenever the approval capability is composed, `undefined`
   * otherwise: the child's own session cannot answer an ask, so an
   * approval-required call is forwarded to the nearest live root by the
   * deployment's forwarding listener and the child suspends until it resolves.
   */
  readonly approvalPolicy: 'never' | undefined
}

/**
 * Capture the permission state to seed into one delegation. Call synchronously before
 * the child start's first await: a later parent switch belongs to the
 * parent's future, not to this child. Auto and Full access identities are
 * inherited only through the in-process DSH path so either can replace a stale
 * same-bundle fork value. Only the parent session's explicit sandbox override
 * is captured — never deployment defaults or one-shot grants — and the approval
 * policy is pinned to `'never'` regardless of the parent's own policy.
 * @param parent - the delegating parent agent.
 * @returns the sandbox override (or `undefined` without one) and the approval pin.
 */
export function captureDelegatedPolicyOverrides(parent: Agent): DelegatedPolicyOverrides {
  const preset = parent.ctx.get('permissionPresets')?.current(parent.session)
  return {
    permissionPreset: preset === 'auto' || preset === 'danger-full-access' ? preset : undefined,
    sandboxMode: parent.ctx.get('sandboxPolicy')?.overrideOf(parent.session),
    approvalPolicy: parent.ctx.get('approval') === undefined ? undefined : 'never',
  }
}

/**
 * Append the captured delegation policy onto the child's own log as
 * `source: 'delegation'` events after Session announcement and before Agent registration, so the
 * child's effective policy is reconstructable from its log alone. Appends land
 * after any fork seed, so fresh policy wins stale seed state; later child
 * switches still win over these events.
 * @param childSession - the child's announced, writable Session.
 * @param overrides - the policy captured at delegation.
 */
export function appendDelegatedPolicyOverrides(
  childSession: Session,
  overrides: DelegatedPolicyOverrides,
): void {
  if (overrides.sandboxMode !== undefined) {
    childSession.append('sandbox/mode', { mode: overrides.sandboxMode, source: 'delegation' })
  }
  if (overrides.approvalPolicy !== undefined) {
    childSession.append('approval/policy', { policy: overrides.approvalPolicy, source: 'delegation' })
  }
  if (overrides.permissionPreset !== undefined) {
    childSession.append('permission/preset', { preset: overrides.permissionPreset })
  }
}
