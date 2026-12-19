/**
 * The `toolGroups` Host Remote namespace over the same catalogue, projection,
 * and per-seat control handler the `tool_groups` meta-tool uses.
 *
 * Read is a seat-filtered projection of the durable attached set; write
 * dispatches to the process-global control handler each preset mount
 * registered, so a remote client changes an existing Session exactly the way
 * the Web composer menu and the model-facing tool do.
 *
 * @module dsh-enpoi-tool-groups/remote
 */

import type { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { Remote, RemoteError, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import {
  readOrchestrationDocument,
  readSettingsDocument,
  type SettingsDocumentReader,
} from 'dsh-enpoi-contracts'
import {
  preAttachFor,
  resolveDescriptorSeat,
  resolveToolGroups,
  toolGroupCatalogRows,
  type ResolvedToolGroups,
  type ToolGroupRow,
} from './catalog.js'
import { toolGroupControlRoot } from './control-root.js'
import { localeFromPreference } from './locales.js'
import type { ToolGroupsProjectionState } from './projection.js'

declare module '@deepseek-ai/dsh-typert-protocol' {
  interface RemoteErrorDetailsMap {
    /** The addressed Session has no live Agent to control. */
    'tool-groups/not-found': { readonly sessionId: string }
    /** No preset mount registered a control handler for the Session's seat. */
    'tool-groups/unavailable': { readonly sessionId: string; readonly reason: string }
  }
}

/** One on-demand group row as the Web composer menu and meta-tool list it. */
export type ToolGroupsRemoteRow = ToolGroupRow

/** Read one Session's seat-filtered group catalogue and attached set. */
export interface ToolGroupsListRequest {
  readonly sessionId: string
}

/** Seat-filtered group catalogue plus the durable attached set. */
export interface ToolGroupsListValue {
  readonly attached: readonly string[]
  readonly groups: readonly ToolGroupsRemoteRow[]
}

/** Attach and/or detach groups on one existing Session. */
export interface ToolGroupsSetRequest {
  readonly sessionId: string
  readonly attach?: readonly string[]
  readonly detach?: readonly string[]
}

/** The proven post-change attached set. */
export interface ToolGroupsSetValue {
  readonly attached: readonly string[]
}

/** Projection registry face this service reads without importing its owner. */
interface ProjectionReader {
  stateOf(session: Agent['session'], key: 'toolGroups'): ToolGroupsProjectionState | undefined
}

/** The process-global per-seat control handler registered by a preset mount. */
type ControlHandler = (
  agent: Agent,
  selection: { readonly attach?: readonly string[]; readonly detach?: readonly string[] },
) => Promise<{ readonly attached: readonly string[] } | undefined>

/** Shape of the process-global control registry keyed by the Host root Context. */
type ControlRegistry = WeakMap<object, Map<string, ControlHandler>>

/** One mounted Remote service per Host root, independent of which preset mounted first. */
const mountedRoots = new WeakSet<object>()

/** Remote owner of `ctx.remote.toolGroups`. */
export class ToolGroupsRemoteService extends TypertRemoteService {
  /**
   * @param ctx - Host root context (agents, settings, projections, and the control registry root).
   */
  constructor(ctx: Context) {
    super(ctx, 'toolGroupsRemote', { namespace: 'toolGroups' })
  }

  /**
   * List every seat-visible group with its current state — including disabled
   * and static groups — read from the durable `toolGroups` projection. The
   * model-facing `tool_groups` action keeps its enabled/on-demand filter.
   * @param request - Session to inspect.
   * @returns the seat-filtered rows and complete attached set.
   * @throws RemoteError `tool-groups/not-found` when no live Agent owns the id.
   */
  @Remote('list')
  list(request: ToolGroupsListRequest): ToolGroupsListValue {
    const agent = this.agentOf(request.sessionId)
    const groups = this.catalog()
    const seat = seatOfAgent(agent, groups)
    const attached = this.attachedOf(agent, groups, seat)
    return {
      attached: [...attached],
      groups: toolGroupCatalogRows(groups, attached, seat),
    }
  }

  /**
   * Attach and/or detach groups on one existing Session through the mounted
   * seat handler, which validates the whole selection before appending the
   * durable `tool-groups/change` event and re-applying the presentation filter.
   * @param request - Session and the groups to attach and detach.
   * @returns the proven attached set after the change.
   * @throws RemoteError `tool-groups/not-found` for no live Agent, `tool-groups/unavailable` without a seat handler.
   */
  @Remote('set')
  async set(request: ToolGroupsSetRequest): Promise<ToolGroupsSetValue> {
    const agent = this.agentOf(request.sessionId)
    const handler = this.handlerFor(agent)
    if (handler === undefined) {
      throw new RemoteError(
        'tool-groups/unavailable',
        `no tool-group control handler is mounted for session "${request.sessionId}"`,
        { sessionId: request.sessionId, reason: 'no-seat-handler' },
      )
    }
    const applied = await handler(agent, {
      ...(request.attach === undefined ? {} : { attach: request.attach }),
      ...(request.detach === undefined ? {} : { detach: request.detach }),
    })
    if (applied === undefined) {
      throw new RemoteError(
        'tool-groups/unavailable',
        `tool-group control returned no applied set for session "${request.sessionId}"`,
        { sessionId: request.sessionId, reason: 'no-applied-set' },
      )
    }
    return { attached: [...applied.attached] }
  }

  private agentOf(sessionId: string): Agent {
    const agent = this.ctx.get('agents')?.get(brandString<SessionId>(sessionId))
    if (agent === undefined) {
      throw new RemoteError('tool-groups/not-found', `session "${sessionId}" is not live`, { sessionId })
    }
    return agent
  }

  private catalog(): ResolvedToolGroups {
    const settings = this.ctx.get('settings') as SettingsDocumentReader | undefined
    const preference = readSettingsDocument(settings, 'locale')?.['preference']
    return resolveToolGroups(readOrchestrationDocument(settings), {
      locale: localeFromPreference(preference),
    })
  }

  private attachedOf(agent: Agent, groups: ResolvedToolGroups, seat: string): readonly string[] {
    const projections = this.ctx.get('sessionProjections') as ProjectionReader | undefined
    try {
      return projections?.stateOf(agent.session, 'toolGroups')?.attached ?? preAttachFor(groups, seat)
    } catch {
      return preAttachFor(groups, seat)
    }
  }

  /** The process-global handler registered under this Host root for the Agent's preset. */
  private handlerFor(agent: Agent): ControlHandler | undefined {
    const registry = (globalThis as Record<symbol, unknown>)[Symbol.for('dsh.enpoi.toolGroupControl')] as
      | ControlRegistry
      | undefined
    const root = toolGroupControlRoot(this.ctx)
    const preset = typeof agent.session.header.agentPreset === 'string'
      ? agent.session.header.agentPreset
      : 'orchestrator'
    return registry?.get(root)?.get(preset)
  }
}

/** Read an Agent's governing seat from its subagent descriptor, else its preset. */
function seatOfAgent(agent: Agent, catalog: ResolvedToolGroups): string {
  try {
    const events = (agent.session as { ownEvents?: () => readonly { type?: string; data?: { label?: unknown } }[] })
      .ownEvents?.() ?? []
    for (let index = events.length - 1; index >= 0; index -= 1) {
      const event = events[index]
      if (event?.type !== 'subagent/descriptor') continue
      const label = typeof event.data?.label === 'string' ? event.data.label : undefined
      const mountSeat = typeof agent.session.header.agentPreset === 'string' ? agent.session.header.agentPreset : 'orchestrator'
      return resolveDescriptorSeat(label, mountSeat, catalog)
    }
  } catch {
    // An unreadable log is no evidence; the Session's preset stays the honest default.
  }
  return typeof agent.session.header.agentPreset === 'string' ? agent.session.header.agentPreset : 'orchestrator'
}

/**
 * Mount the `toolGroups` Remote namespace once per Host root.
 * @param ctx - Host root Context.
 */
export function mountToolGroupsRemote(ctx: Context): void {
  const root = toolGroupControlRoot(ctx)
  if (mountedRoots.has(root) || ctx.get('typert') === undefined) return
  mountedRoots.add(root)
  ctx.plugin(ToolGroupsRemoteService)
}
