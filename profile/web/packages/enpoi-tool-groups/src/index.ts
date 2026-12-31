/**
 * dsh-enpoi-tool-groups — base tool surface + attachable on-demand families.
 *
 * The registry stays host-plane; this plugin shapes only what a session SEES:
 * a per-agent `tools.restrict({ deny })` over the presented catalog (the
 * shipped per-scope presentation seam), a prompt menu listing the on-demand
 * families, and the `tool_groups` meta-tool that flips the attached set.
 *
 * Lifecycle: the plugin mounts on a preset's standing scope, so one instance
 * covers every agent joined to that preset. `agent/created` installs the
 * session's filter (base surface, or the projection-restored attached set),
 * `session/event` `turn/end` rebuilds it after an attach/detach committed
 * during the turn, and `agent/disposed` releases it. The durable
 * `tool-groups/change` event keeps the set across resume; the presentation
 * filter fails open whenever the catalog or the projection cannot answer.
 *
 * @module dsh-enpoi-tool-groups
 */

import { Context } from '@deepseek-ai/cordis'
import Schema from '@deepseek-ai/schemastery'
import { createScope, scopeOf } from '@deepseek-ai/dsh-scope'
import { listRoleRegistry } from '@deepseek-ai/dsh-tool-subagent'
import type { Scope } from '@deepseek-ai/dsh-scope'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { Session } from '@deepseek-ai/dsh-session'
import type { SessionEvent } from '@deepseek-ai/dsh-session/types'
import type { ToolExecution, ToolRunContext, PreToolDecision } from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-system-prompt'
import { readOrchestrationDocument, readSettingsDocument, type SettingsDocumentReader } from 'dsh-enpoi-contracts'
import {
  denyNames, groupAllowedForSeat, planGroupAction, preAttachFor, renderMenuText, resolveDescriptorSeat, resolveToolGroups,
  toolGroupRows, toolMemberMatches, type ToolGroupRow,
  type ResolvedToolGroups,
} from './catalog.js'
import { directHandlers } from './direct.js'
import { toolGroupControlRoot } from './control-root.js'
import { localeFromPreference, type HostLocale } from './locales.js'
import { toolGroupsProjection, type ToolGroupsProjectionState } from './projection.js'

/** Cordis plugin name. */
export const name = 'enpoi-tool-groups'

/** The services this plugin registers through; the rest resolve optionally and fail open. */
export const inject = ['tools', 'systemPrompt']

/** Plugin config: the seat identity used for per-seat pre-attach. */
export interface Config {
  /** Seat id (preset identity) resolved against `toolGroups.seats.<seat>`. */
  seat?: string
}

/** Runtime schema. */
export const Config: Schema<Config> = Schema.object({
  seat: Schema.string().default('default'),
})

/** The meta-tool name (never a member of any group). */
export const TOOL_GROUPS_TOOL = 'tool_groups'

/**
 * Menu section order: after the last tool-guidance section (`TOOL_REPORT`
 * 2900) and before `MCP_SERVERS` (3100). The harness has no named order for
 * this row yet; a named `SECTION_ORDERS` entry is the follow-up.
 */
export const TOOL_GROUPS_MENU_ORDER = 2950

/** Session-event name appended when the attached set changes. */
const CHANGE_EVENT = 'tool-groups/change'

/** Session-event name appended by the preset registry on a seat switch. */
const PRESET_SELECTED_EVENT = 'agent-preset/selected'

/** Narrow structural face of the projection registry this plugin reads. */
export interface ProjectionReader {
  stateOf(session: Session, key: 'toolGroups'): ToolGroupsProjectionState | undefined
}

/** One agent's restriction installer, owned by the plugin instance. */
export interface RestrictionInstaller {
  /**
   * Install one deny restriction for an agent's presented catalog.
   * @param agent - the agent whose session is filtered.
   * @param deny - tool names removed from the inherited surface.
   * @returns the exact disposer that lifts this restriction.
   */
  install(agent: Agent, deny: readonly string[]): () => void
  /** Release every restriction owned for one agent. */
  release(agent: Agent): void
}

/** Injectable seams (tests); production resolves every one from the context. */
export interface ToolGroupsSeams {
  readonly installer?: RestrictionInstaller
  /** `null` forces the fail-open path where no projection registry exists. */
  readonly projections?: ProjectionReader | null
  readonly settings?: SettingsDocumentReader | undefined
  /** Boot witness sink; defaults to stderr. */
  readonly log?: (line: string) => void
}

/**
 * The one live presentation filter per agent, shared by every preset mount in
 * this process.
 *
 * A preset switch REBINDS the agent's scope parent to the new preset's
 * retained generation (`agent-preset-registry` `bind()`); the old generation
 * stays mounted because other Sessions still use it. The old filter is a
 * `tools.restrict()` effect on the agent's own tool layer, so it outlives the
 * switch and intersects the new seat's filter — a creator group attached after
 * an orchestrator switch stayed denied by the orchestrator's filter. A
 * module-level registry (all generation mounts evaluate this same module) lets
 * whichever instance installs for the agent first lift the previous one, so a
 * switch leaves exactly one seat's filter on that agent.
 */
const liveAgentRestrictions = new Map<string, () => void>()
/** Per-agent prompt-section scopes installed by a trusted host. */
const liveContextScopes = new Map<string, { dispose: () => void }>()

/** Stable identity for one agent (its session id). */
function restrictionKeyOf(agent: Agent): string | undefined {
  const id = (agent.session as { id?: unknown } | undefined)?.id
  return typeof id === 'string' && id.length > 0 ? id : undefined
}

/** The default installer: one plugin-owned scope per agent, restrictions keyed by the agent. */
function scopeInstaller(ctx: Context): RestrictionInstaller {
  const scopes = new WeakMap<Agent, Scope>()
  return {
    install(agent, deny) {
      let scope = scopes.get(agent)
      if (scope === undefined) {
        // Tagged with the AGENT key: `tools.restrict` then lands on that
        // agent's own layer, so the filter covers this session alone.
        scope = createScope(ctx, agent)
        scopes.set(agent, scope)
      }
      const currentDispose = scope.ctx.tools.restrict({ deny: [...deny] })
      const key = restrictionKeyOf(agent)
      if (key === undefined) return currentDispose
      // Lift any filter a previous preset mount installed for this agent BEFORE
      // publishing the new one, so the two never intersect.
      const previous = liveAgentRestrictions.get(key)
      let live = true
      const dispose = (): void => {
        if (!live) return
        live = false
        if (liveAgentRestrictions.get(key) === dispose) liveAgentRestrictions.delete(key)
        currentDispose()
      }
      liveAgentRestrictions.set(key, dispose)
      previous?.()
      return dispose
    },
    release(agent) {
      const key = restrictionKeyOf(agent)
      if (key !== undefined) liveAgentRestrictions.get(key)?.()
      const scope = scopes.get(agent)
      if (scope === undefined) return
      scopes.delete(agent)
      void scope.dispose()
    },
  }
}

/** Per-agent applied state: what the current request's filter enforces. */
interface AgentState {
  readonly agent: Agent
  /** Applied attached group ids, or `null` when the filter is failing open. */
  applied: readonly string[] | null
  /**
   * Group ids whose schemas are still PRESENTED this epoch. A detach is durable
   * immediately (calls are refused) but its schemas leave the array only at the
   * next compaction cut: removing them mid-epoch would rewrite the cached
   * `tools[]` prefix.
   */
  presented: readonly string[]
  /** Set by a compaction cut; the next ensure rebuilds `presented` compactly. */
  rebuildPending: boolean
  /** The one live deny restriction, when installed. */
  restriction: (() => void) | undefined
  /** The exact deny-set key last installed (avoids reinstall loops on tools/change). */
  denyKey: string | undefined
  /** Attached on-demand group id -> consecutive turns without a member call. */
  unusedTurns: Map<string, number>
  /** Attached on-demand groups whose member tool ran in the current turn. */
  usedThisTurn: Set<string>
  /** Pending deferred auto-detach append (cannot reenter session publication). */
  autoDetachScheduled: boolean
  /**
   * Attached set just committed by this plugin while the projection may not
   * have caught up yet. `ensure` prefers it over a stale projection read so a
   * queued `tools/change` re-ensure cannot revert a same-turn attach.
   */
  pendingAttached?: readonly string[]
}

/** Read one scope key's agent identity defensively (the scope is the Agent object). */
function agentIdOfScope(scope: unknown): string | undefined {
  if (scope === null || typeof scope !== 'object') return undefined
  const candidate = scope as { id?: unknown }
  return typeof candidate.id === 'string' && candidate.id.length > 0 ? candidate.id : undefined
}

/**
 * Report one coded diagnostics incident. Best-effort by contract: a missing
 * diagnostics service or a throwing report never changes the caller's path.
 * @param ctx - owning context (resolves the optional `diagnostics` service).
 * @param kind - failure class, prefixed `tool-groups/`.
 * @param message - human-readable detail, truncated by the incident store.
 */
function reportIncident(ctx: Context, kind: string, message: string): void {
  try {
    const diagnostics = ctx.get('diagnostics') as
      | { report?: (request: { kind?: string; message?: string }) => unknown }
      | undefined
    if (typeof diagnostics?.report !== 'function') return
    diagnostics.report({ kind, message })
  } catch {
    // The incident channel is observability only; it never gates the mount.
  }
}

/** Parse the meta-tool arguments without trusting the model. */
function parseAction(args: unknown): { action: 'list' | 'attach' | 'detach'; group?: string } | { error: string } {
  const record = args !== null && typeof args === 'object' ? args as Record<string, unknown> : {}
  const action = record['action']
  if (action !== 'list' && action !== 'attach' && action !== 'detach') {
    return { error: `action must be one of "list", "attach", "detach" (got ${JSON.stringify(action)})` }
  }
  const group = record['group']
  if (group !== undefined && (typeof group !== 'string' || group.length === 0)) {
    return { error: 'group must be a non-empty string when provided' }
  }
  return group === undefined ? { action } : { action, group }
}

/** One group row in the meta-tool output. */
type GroupRow = ToolGroupRow

/** The meta-tool value. */
interface ToolGroupsValue {
  readonly ok: boolean
  readonly action: string
  readonly group: string
  readonly attached: readonly string[]
  readonly groups: readonly GroupRow[]
  readonly reason: string
}

/** Output schema of the `tool_groups` tool. */
const OUTPUT_SCHEMA = {
  type: 'object',
  properties: {
    ok: { type: 'boolean' },
    action: { type: 'string' },
    group: { type: 'string', description: 'The group the action named; empty for list.' },
    attached: {
      type: 'array',
      items: { type: 'string' },
      description: 'The complete attached group-id set after the action (durable; applied at the next turn boundary).',
    },
    groups: {
      type: 'array',
      description: 'Every enabled on-demand group with its purpose, members, and current attach state.',
      items: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          label: { type: 'string' },
          purpose: { type: 'string' },
          mode: { type: 'string' },
          enabled: { type: 'boolean' },
          attached: { type: 'boolean' },
          members: { type: 'array', items: { type: 'string' } },
        },
        required: ['id', 'label', 'purpose', 'mode', 'enabled', 'attached', 'members'],
      },
    },
    reason: { type: 'string', description: 'Refusal reason; empty on success.' },
  },
  required: ['ok', 'action', 'group', 'attached', 'groups', 'reason'],
} as const

/** Render the meta-tool value as model-facing text. */
function renderValue(value: ToolGroupsValue): string {
  const lines: string[] = []
  if (!value.ok) {
    lines.push(`tool_groups ${value.action} refused: ${value.reason}`)
  } else if (value.action === 'list') {
    lines.push(`tool_groups: attached [${value.attached.join(', ')}]`)
  } else if (value.action === 'attach') {
    lines.push(`tool_groups attach ${value.group}: ATTACHED. Its tools become callable from the next model step in this turn (not this same step); do not end the turn just to attach.`)
  } else {
    lines.push(`tool_groups detach ${value.group}: DETACHED. Its tools are refused from now; their schemas leave the tool list at the next compaction. Calls already running still finish.`)
  }
  for (const group of value.groups) {
    lines.push(`- ${group.id} (${group.mode}${group.enabled ? '' : ', disabled'}${group.attached ? ', attached' : ''}): ${group.purpose} — ${group.members.join(', ')}`)
  }
  return lines.join('\n')
}

/**
 * Mount the plugin on one preset's standing scope. A wiring failure is a
 * MOUNT failure, not a runtime restriction gap: it is logged, recorded as a
 * coded diagnostics incident, and rethrown so the preset audit reports the row
 * instead of leaving a silently inert composition.
 * @param ctx - agent-plane mount context (the preset's standing scope).
 * @param config - seat identity for per-seat pre-attach.
 * @param seams - injectable test seams; production resolves from `ctx`.
 */
export function apply(ctx: Context, config: Config = {}, seams: ToolGroupsSeams = {}): void {
  try {
    mount(ctx, config, seams)
  } catch (error: unknown) {
    const message = `enpoi-tool-groups mount failed: ${error instanceof Error ? error.message : String(error)}`
    ctx.logger?.error?.(message)
    reportIncident(ctx, 'tool-groups/mount-failed', message)
    throw error
  }
}

/** Wire the plugin; every failure propagates to {@link apply}'s loud mount boundary. */
function mount(ctx: Context, config: Config, seams: ToolGroupsSeams): void {
  const seat = config.seat ?? 'default'
  const installer = seams.installer ?? scopeInstaller(ctx)
  let projections: ProjectionReader | null = seams.projections === undefined
    ? (ctx.get('sessionProjections') as ProjectionReader | undefined) ?? null
    : seams.projections
  const settings = seams.settings ?? (ctx.get('settings') as SettingsDocumentReader | undefined)
  const states = new Map<string, AgentState>()
  /** Session ids whose fail-open restriction failure was already reported. */
  const reportedInert = new Set<string>()
  /** Membership warnings already logged (one line per distinct drop). */
  const warnedMembers = new Set<string>()
  /** Cached live tool roster; `null` means "rebuild on the next resolve". */
  let toolRoster: ReadonlySet<string> | undefined | null = null

  /**
   * The live registry roster used to validate operator-provided member names.
   * Built from this preset scope's view (global plus scoped registrations) and
   * rebuilt on `tools/change`, so a tool registered later is known to the next
   * resolve. Undefined (no roster, or an empty registry view) disables
   * validation entirely — fail open.
   */
  const knownToolNames = (): ReadonlySet<string> | undefined => {
    if (toolRoster !== null) return toolRoster
    try {
      const names = ctx.tools.schemas(scopeOf(ctx)).map(tool => tool.name)
      toolRoster = names.length === 0 ? undefined : new Set(names)
    } catch {
      toolRoster = undefined
    }
    return toolRoster
  }

  /** The locale the shipped group copy renders in; falls back to the host environment. */
  const textLocale = (): HostLocale =>
    localeFromPreference(readSettingsDocument(settings, 'locale')?.['preference'])

  /** Resolve the catalog hot: operator edits apply to the next ensure. */
  const catalog = (): ResolvedToolGroups => resolveToolGroups(readOrchestrationDocument(settings), {
    roster: knownToolNames(),
    locale: textLocale(),
    warn: (message) => {
      if (warnedMembers.has(message)) return
      warnedMembers.add(message)
      ctx.logger?.warn(`enpoi-tool-groups: ${message}`)
    },
  })

  /**
   * The seat identity that governs one agent. A delegated child inherits the
   * PARENT's preset, so the mount config's seat only describes the standing
   * scope; the child's own `subagent/descriptor` label (authored server-side by
   * the spawning tool) names its real seat (`roundtable seat: pragmatist`,
   * `council broker: …`). An unrecognized label falls back to the mount seat.
   */
  const seatOfAgent = (agent: Agent): string => {
    try {
      const events = (agent.session as {
        ownEvents?: () => readonly { type?: string; data?: { label?: unknown } }[]
      }).ownEvents?.() ?? []
      for (let index = events.length - 1; index >= 0; index -= 1) {
        const event = events[index]
        if (event?.type !== 'subagent/descriptor') continue
        const label = typeof event.data?.label === 'string' ? event.data.label : undefined
        return resolveDescriptorSeat(label, seat, catalog())
      }
    } catch {
      // An unreadable log is no evidence; the mount seat stays the honest default.
    }
    return seat
  }

  /** The durable attached set (projection), or the seat default before any change. */
  const plannedAttached = (agent: Agent, groups: ResolvedToolGroups): readonly string[] | null => {
    if (projections === null) return null
    try {
      const state = projections.stateOf(agent.session, 'toolGroups')
      return state?.attached ?? preAttachFor(groups, seatOfAgent(agent))
    } catch {
      return null
    }
  }

  /** Keep per-group unused-turn counters aligned with the durable attached set. */
  const syncTurnCounters = (state: AgentState, groups: ResolvedToolGroups, durable: readonly string[] | null): void => {
    if (durable === null) {
      state.unusedTurns.clear()
      state.usedThisTurn.clear()
      return
    }
    const active = new Set(groups.groups
      .filter(group => group.mode === 'on-demand' && group.enabled && durable.includes(group.id))
      .map(group => group.id))
    for (const id of [...state.unusedTurns.keys()]) if (!active.has(id)) state.unusedTurns.delete(id)
    for (const id of active) if (!state.unusedTurns.has(id)) state.unusedTurns.set(id, 0)
    for (const id of [...state.usedThisTurn]) if (!active.has(id)) state.usedThisTurn.delete(id)
  }

  /** Swap the agent's restriction to the given effective set; empty = unrestricted. */
  const applyEffective = (state: AgentState, groups: ResolvedToolGroups, effective: readonly string[] | null): void => {
    if (effective === null) {
      if (state.restriction !== undefined) {
        state.restriction()
        state.restriction = undefined
      }
      state.applied = null
      state.presented = []
      state.rebuildPending = false
      state.denyKey = undefined
      return
    }
    // Attach appends; detach keeps the schemas presented until the epoch cut.
    // `rebuildPending` (set by `compaction/end`) is the one place the set
    // shrinks, so a detached family cannot shrink `tools[]` mid-epoch.
    const presented = state.rebuildPending
      ? effective
      : [...new Set([...state.presented, ...effective])]
    state.rebuildPending = false
    state.presented = presented
    const seat = seatOfAgent(state.agent)
    const roster = knownToolNames()
    const deny = denyNames(groups, new Set(presented), { seat, ...(roster === undefined ? {} : { roster }) })
    const key = deny.join('\n')
    state.applied = effective
    // Restriction changes emit tools/change; re-ensuring on that event must
    // converge instead of reinstalling the identical filter forever.
    if (state.restriction !== undefined && state.denyKey === key) return
    if (state.restriction !== undefined) {
      state.restriction()
      state.restriction = undefined
    }
    state.denyKey = undefined
    if (deny.length === 0) {
      state.denyKey = key
      return
    }
    try {
      state.restriction = installer.install(state.agent, deny)
      state.denyKey = key
    } catch (error: unknown) {
      // Fail open (a filter that cannot be installed hides nothing) — but
      // never silently: the first failure per session reaches the ledger.
      state.applied = null
      const id = state.agent.session.id
      const detail = `enpoi-tool-groups: restriction install failed for ${id}: ${String(error)}`
      ctx.logger?.warn(detail)
      if (!reportedInert.has(id)) {
        reportedInert.add(id)
        reportIncident(ctx, 'tool-groups/inert', `${detail}; the presentation filter is failing open for this session`)
      }
    }
  }

  /** Ensure one agent has a filter matching the durable state. */
  const ensure = (agent: Agent): AgentState | undefined => {
    const id = agent.session?.id
    if (typeof id !== 'string' || id.length === 0) return undefined
    let state = states.get(id)
    if (state === undefined) {
      state = {
        agent, applied: null, presented: [], rebuildPending: false, restriction: undefined,
        denyKey: undefined, unusedTurns: new Map(), usedThisTurn: new Set(), autoDetachScheduled: false,
      }
      states.set(id, state)
    }
    const groups = catalog()
    const durable = plannedAttached(agent, groups)
    let effective = durable
    if (state.pendingAttached !== undefined) {
      if (durable === null) {
        state.pendingAttached = undefined
      } else if (durable.length === state.pendingAttached.length && durable.every(id => state.pendingAttached!.includes(id))) {
        state.pendingAttached = undefined
      } else {
        effective = state.pendingAttached
      }
    }
    syncTurnCounters(state, groups, effective)
    applyEffective(state, groups, effective)
    return state
  }

  /** Append a deferred auto-detach change after the current event publication closes. */
  const scheduleAutoDetach = (state: AgentState, expired: readonly string[]): void => {
    if (expired.length === 0 || state.autoDetachScheduled) return
    state.autoDetachScheduled = true
    queueMicrotask(() => {
      state.autoDetachScheduled = false
      try {
        if (states.get(state.agent.session.id) !== state) return
        const groups = catalog()
        const durable = plannedAttached(state.agent, groups)
        if (durable === null) return
        const drop = new Set(expired.filter(id => durable.includes(id)))
        if (drop.size === 0) return
        const next = durable.filter(id => !drop.has(id))
        if (next.length === durable.length) return
        state.agent.session.append(CHANGE_EVENT, { attached: next, v: 2 }, { ignorable: true })
        state.pendingAttached = next
        for (const id of drop) {
          state.unusedTurns.delete(id)
          state.usedThisTurn.delete(id)
        }
        safeEnsure(state.agent)
      } catch (error: unknown) {
        ctx.logger?.warn(`enpoi-tool-groups: auto-detach failed for ${String(state.agent.session?.id)}: ${String(error)}`)
      }
    })
  }

  /** Ensure without letting a filter failure break agent creation or a turn. */
  const safeEnsure = (agent: Agent): void => {
    try {
      ensure(agent)
    } catch (error: unknown) {
      ctx.logger?.warn(`enpoi-tool-groups: ensure failed for ${String(agent.session?.id)}: ${String(error)}`)
    }
  }

  // A late tool registration (MCP refresh, assistant tool reload) changes the
  // roster an `unlisted: deny` seat denies against; re-ensure every agent on
  // the next microtask (the restriction change itself emits tools/change, and
  // the identical-deny short-circuit in applyEffective makes this converge).
  let rosterReconcileQueued = false
  ctx.on('tools/change', () => {
    toolRoster = null
    if (rosterReconcileQueued) return
    rosterReconcileQueued = true
    queueMicrotask(() => {
      rosterReconcileQueued = false
      for (const state of [...states.values()]) safeEnsure(state.agent)
    })
  })

  // The durable attached set (projection) drives replay across resume. A
  // registration failure fails open (no projection means no filtering) but is
  // recorded: durable attach is unavailable, and silence would read as a
  // healthy base surface.
  if (projections !== null) {
    try {
      ctx.get('sessionProjections')?.register(toolGroupsProjection)
    } catch (error: unknown) {
      const detail = `enpoi-tool-groups: projection registration failed; durable attach unavailable and the presentation filter fails open: ${String(error)}`
      ctx.logger?.error?.(detail)
      reportIncident(ctx, 'tool-groups/inert', detail)
      projections = null
    }
  }

  // The menu: on-demand families as ids + purposes + attach state.
  ctx.systemPrompt.section({
    name: 'tool-groups:menu',
    order: TOOL_GROUPS_MENU_ORDER,
    text: (context) => {
      const id = agentIdOfScope(context.scope)
      if (id === undefined) return ''
      let state = states.get(id)
      if (state === undefined) {
        // Self-heal for an agent the creation listener never saw: the filter
        // installs now (too late for this assembly's tool block, in time for
        // the next), and the menu still renders the current applied set.
        safeEnsure(context.scope as Agent)
        state = states.get(id)
      }
      const groups = catalog()
      const appliedSet = new Set(state?.applied ?? [])
      // A change committed during the current turn is durable but not yet in
      // this request's tool block; the menu names it as pending so the model
      // never has to reconcile the tool result with the catalog.
      const durable = state === undefined ? null : plannedAttached(state.agent, groups)
      const pending = durable?.filter(groupId => !appliedSet.has(groupId)) ?? []
      // The seat filter keeps a seat-restricted group (the creator's authoring
      // tools) out of every other seat's surface: the menu still names the
      // family in a seat-only notice, without an attach state or affordance.
      return renderMenuText(groups, appliedSet, pending, seatOfAgent(context.scope as Agent))
    },
  })

  // Direct tool-call surface (doc 120 C1): the hub's `tool.call` may invoke an
  // on-demand group's tool without attaching the group to a model session.
  // `callable` reports the seat's allowed on-demand names; the executing host
  // admits one of them through the registry's per-call admission token without
  // ever touching the shared presentation restriction (no race with model steps).
  try {
    directHandlers(toolGroupControlRoot(ctx)).set(seat, {
      seat,
      callable: (agent) => {
        try {
          if (seatOfAgent(agent as Agent) !== seat) return undefined
          const groups = catalog()
          const roster = knownToolNames()
          const names = new Set<string>()
          for (const group of groups.groups) {
            if (!group.enabled || group.mode !== 'on-demand' || group.directCall !== true) continue
            if (!groupAllowedForSeat(groups, group, seat)) continue
            for (const member of group.members) {
              if (!member.includes('*')) {
                names.add(member)
                continue
              }
              for (const name of roster ?? []) {
                if (toolMemberMatches(member, name)) names.add(name)
              }
            }
          }
          return [...names]
        } catch {
          return undefined
        }
      },
    })
  } catch (error: unknown) {
    ctx.logger?.warn(`enpoi-tool-groups: direct-call surface registration failed: ${String(error)}`)
  }

  // The meta-tool: visible to every agent of this preset, never group-filtered.
  ctx.tools.register({
    name: TOOL_GROUPS_TOOL,
    description: 'List, attach, or detach on-demand tool groups. On-demand groups (shipped families and operator-defined custom groups) stay out of the tool list until attached; after `attach` the group\'s tools become callable from the NEXT MODEL STEP in the same turn (not the same step), so keep working instead of ending the turn. Static groups are always on and cannot be attached or detached.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'attach', 'detach'], description: 'list shows every group and its state; attach adds an on-demand group; detach removes it.' },
        group: { type: 'string', description: 'Group id; required for attach and detach, ignored for list.' },
      },
      required: ['action'],
    },
    output: {
      schema: OUTPUT_SCHEMA,
      render: (_args, value) => [{ type: 'text', text: renderValue(value) }],
    },
    // Mutates the session's attached set: never overlap with sibling calls.
    isConcurrencySafe: () => false,
    async execute(args: unknown, exec?: ToolRunContext): Promise<ToolGroupsValue> {
      const parsed = parseAction(args)
      const agent = exec?.agent
      const empty = (action: string, group: string, reason: string): ToolGroupsValue =>
        ({ ok: false, action, group, attached: [], groups: [], reason })
      if ('error' in parsed) return empty('invalid', '', parsed.error)
      const { action } = parsed
      const groupId = parsed.group ?? ''
      if (agent === undefined) return empty(action, groupId, 'tool_groups requires a live session scope')
      const state = states.get(agent.session.id) ?? ensure(agent)
      if (state === undefined) return empty(action, groupId, 'tool_groups requires a live session scope')
      const groups = catalog()
      const applied = state.applied ?? []
      // Planning reads the DURABLE set (the projection updates synchronously on
      // append), so two attaches in one turn compose instead of overwriting.
      const durable = plannedAttached(agent, groups)
      const attached = durable ?? applied
      const seat = seatOfAgent(agent)
      const rows: GroupRow[] = toolGroupRows(groups, attached, seat)
      if (action === 'list') {
        return { ok: true, action, group: '', attached: [...attached], groups: rows, reason: '' }
      }
      if (groupId.length === 0) return empty(action, groupId, `action "${action}" requires a group id`)
      if (durable === null) {
        return empty(action, groupId, 'tool groups are unavailable in this session (the presentation filter is failing open)')
      }
      const planned = planGroupAction(groups, new Set(durable), action, groupId, seat)
      if (!planned.ok) return empty(action, groupId, planned.reason)
      agent.session.append(CHANGE_EVENT, { attached: [...planned.attached], v: 2 }, { ignorable: true })
      // Apply the new set to the live presentation filter NOW, so the next
      // model step in this same turn resolves the attached tools (and
      // run_code's bindings) instead of waiting for turn/end. The durable
      // event above is still the source of truth across resume.
      const live = states.get(agent.session.id)
      if (live !== undefined) {
        const nextGroups = catalog()
        live.pendingAttached = planned.attached
        syncTurnCounters(live, nextGroups, planned.attached)
        applyEffective(live, nextGroups, planned.attached)
      }
      return { ok: true, action, group: groupId, attached: [...planned.attached], groups: rows, reason: '' }
    },
  })

  // Mount verification: a registration that resolved to nothing would leave a
  // preset that looks healthy while the meta-tool is unreachable. Fail loud.
  // Never throw: a throw here invalidated every agent preset, so no session
  // could be created at all. Report loudly and keep the preset usable.
  if (typeof ctx.tools.get === 'function' && ctx.tools.get(TOOL_GROUPS_TOOL, scopeOf(ctx)) === undefined) {
    const message = `enpoi-tool-groups: tool "${TOOL_GROUPS_TOOL}" did not register into this preset scope `
      + '(two copies of @deepseek-ai/dsh-tools are loaded — run `dsh repair`); on-demand groups are unavailable'
    process.stderr.write(`[${message}]\n`)
    reportIncident(ctx, 'tool-groups/mount-failed', message)
  }

  // Boot witness lines: the preset row is otherwise silent on success; the
  // membership line carries the EFFECTIVE (post-override) members, so an
  // operator edit is verifiable from the boot log alone.
  const resolved = catalog()
  const onDemand = resolved.groups.filter(group => group.mode === 'on-demand' && group.enabled).map(group => group.id)
  const log = seams.log ?? ((line: string) => { process.stderr.write(line) })
  log(`[enpoi-tool-groups] mounted (seat=${seat}, ${String(resolved.groups.length)} groups, on-demand: ${onDemand.join(', ') || 'none'})\n`)
  const membership = resolved.groups
    .map(group => `${group.id}${group.enabled ? '' : '(disabled)'}=${group.members.join('|') || '(none)'}`)
    .join(' ')
  log(`[enpoi-tool-groups] effective membership (seat=${seat}): ${membership}\n`)

  // Per-session control seam for trusted hosts (peer create). It appends the
  // same durable change event the model-facing tool uses, then re-applies the
  // restriction immediately so the FIRST turn sees the requested set. Only the
  // orchestrator mount provides it; a session on another preset is refused
  // rather than silently filtered by the wrong seat.
  const controlHandler = async (agent: Agent, selection: { readonly attach?: readonly string[], readonly detach?: readonly string[], readonly rebuildPresentation?: boolean }) => {
      if (agent.session.header.agentPreset !== seat) {
        throw new Error(`tool group control is not available for preset ${JSON.stringify(agent.session.header.agentPreset ?? 'default')}`)
      }
      const groups = catalog()
      const durable = plannedAttached(agent, groups)
      if (durable === null) throw new Error('tool groups are unavailable in this session')
      const previous = [...durable]
      let attached = new Set(durable)
      const sessionSeat = seatOfAgent(agent)
      // Pure prevalidation: every refusal happens before any event or filter.
      for (const groupId of selection.attach ?? []) {
        const planned = planGroupAction(groups, attached, 'attach', groupId, sessionSeat)
        if (!planned.ok) throw new Error(planned.reason)
        attached = new Set(planned.attached)
      }
      for (const groupId of selection.detach ?? []) {
        const planned = planGroupAction(groups, attached, 'detach', groupId, sessionSeat)
        if (!planned.ok) throw new Error(planned.reason)
        attached = new Set(planned.attached)
      }
      const final = groups.groups.filter(group => attached.has(group.id)).map(group => group.id)
      // Probe the exact filter first. The probe is disposed immediately; a
      // filter that cannot install fails the create before the durable event.
      // The installer lifts any previously live restriction when the probe
      // installs; the cached AgentState markers are cleared below after the
      // durable append so ensure() reinstalls the real post-change filter.
      const deny = denyNames(groups, attached)
      let probe: (() => void) | undefined
      try {
        if (deny.length > 0) probe = installer.install(agent, deny)
      } finally {
        probe?.()
      }
      agent.session.append(CHANGE_EVENT, { attached: final, v: 2 }, { ignorable: true })
      // The validation probe installed and disposed a filter on this agent,
      // which lifted the previously live restriction through the shared
      // per-agent installer registry. The cached AgentState still names the
      // lifted restriction and its deny key, which would make applyEffective
      // short-circuit on an identical deny set and leave the agent with NO
      // filter at all. Drop both markers so ensure() installs the real,
      // post-change restriction now.
      const cached = states.get(agent.session.id)
      if (cached !== undefined) {
        cached.restriction = undefined
        cached.denyKey = undefined
        // At a deliberate epoch boundary (a fold-triggered optimization) the
        // caller asks for the applied set to be presented compactly now: the
        // prompt cache is already invalid, so a detached family must not keep
        // its schemas until the NEXT fold. Manual in-epoch changes keep the
        // W83 rule.
        if (selection.rebuildPresentation === true) cached.rebuildPending = true
      }
      const state = ensure(agent)
      const applied = state?.applied
      if (applied === null || applied === undefined || applied.length !== final.length
        || applied.some((id, index) => id !== final[index])) {
        // Compensate: restore the durable previous set and fail closed. The
        // caller disposes a freshly created session, so no partial create is
        // ever adopted.
        try {
          agent.session.append(CHANGE_EVENT, { attached: previous, v: 2 }, { ignorable: true })
          const cached = states.get(agent.session.id)
          if (cached !== undefined) {
            cached.restriction = undefined
            cached.denyKey = undefined
          }
          safeEnsure(agent)
        } catch (error) {
          throw new Error(`tool group filter failed to install and could not be reverted: ${String(error)}`)
        }
        throw new Error('tool group filter failed to install for the requested set')
      }
      return { attached: final }
  }
  // A host-level plugin (worker startup) owns the service; each preset mount
  // registers its seat handler in the shared process registry.
  const controlRegistry = ((globalThis as Record<symbol, unknown>)[Symbol.for('dsh.enpoi.toolGroupControl')]
    ??= new WeakMap<object, Map<string, typeof controlHandler>>()) as WeakMap<object, Map<string, typeof controlHandler>>
  const controlRoot = toolGroupControlRoot(ctx)
  const handlers = controlRegistry.get(controlRoot) ?? new Map<string, typeof controlHandler>()
  handlers.set(seat, controlHandler)
  controlRegistry.set(controlRoot, handlers)

  // Host-plane Remote namespace: outside clients (TUI, worker) read and change
  // an existing Session through the same catalogue, durable projection, and
  // per-seat control handler this mount uses. Imported lazily so the `@Remote`
  // decorator stays out of the unit-test import graph; the first preset mount
  // with a Typert binding registers the namespace on the Host root once.
  if (ctx.get('typert') !== undefined) {
    void import('./remote.js').then((remote) => {
      try {
        remote.mountToolGroupsRemote(controlRoot)
      } catch (error: unknown) {
        ctx.logger?.warn(`enpoi-tool-groups: toolGroups remote mount failed: ${String(error)}`)
      }
    }).catch((error: unknown) => {
      ctx.logger?.warn(`enpoi-tool-groups: toolGroups remote module failed to load: ${String(error)}`)
    })
  }

  const contextHandler = async (agent: Agent, fields: { readonly systemAppend?: string, readonly persona?: string }, record = true) => {
    if (agent.session.header.agentPreset !== seat) {
      throw new Error(`session context is not available for preset ${JSON.stringify(agent.session.header.agentPreset ?? 'default')}`)
    }
    const key = restrictionKeyOf(agent)
    if (key === undefined) throw new Error('session context requires an identified agent')
    // Resolve every input before creating a scope or appending anything.
    let personaText: string | undefined
    if (fields.persona !== undefined) {
      const role = listRoleRegistry(ctx.get('settings') as never)[fields.persona]
      if (role === undefined || role.persona === undefined || role.persona.trim() === '') {
        throw new Error(`persona ${JSON.stringify(fields.persona)} is not an available role persona`)
      }
      personaText = role.persona
    }
    const previous = liveContextScopes.get(key)
    const scope = createScope(ctx, agent)
    const disposers: Array<() => void> = []
    let committed = false
    try {
      if (personaText !== undefined) {
        disposers.push(scope.ctx.systemPrompt.section({ name: 'peer:persona', order: 10_210, text: personaText }))
      }
      if (fields.systemAppend !== undefined) {
        disposers.push(scope.ctx.systemPrompt.section({ name: 'peer:system-append', order: 10_250, text: fields.systemAppend }))
      }
      if (record) {
        agent.session.append('peer/session-context', {
          ...(fields.systemAppend === undefined ? {} : { systemAppend: fields.systemAppend }),
          ...(fields.persona === undefined ? {} : { persona: fields.persona }),
        }, { ignorable: true })
      }
      committed = true
    } finally {
      if (!committed) {
        for (const dispose of disposers) dispose()
        void scope.dispose()
      }
    }
    liveContextScopes.set(key, {
      dispose: () => {
        for (const dispose of disposers) dispose()
        void scope.dispose()
        liveContextScopes.delete(key)
      },
    })
    previous?.dispose()
  }
  const contextRegistry = ((globalThis as Record<symbol, unknown>)[Symbol.for('dsh.enpoi.peerSessionContext')]
    ??= new WeakMap<object, Map<string, typeof contextHandler>>()) as WeakMap<object, Map<string, typeof contextHandler>>
  const contextHandlers = contextRegistry.get(controlRoot) ?? new Map<string, typeof contextHandler>()
  contextHandlers.set(seat, contextHandler)
  contextRegistry.set(controlRoot, contextHandlers)

  // Lifecycle: base surface at creation, turn-boundary commit, release on disposal.
  ctx.on('agent/created', ({ agent }) => { safeEnsure(agent) })
  ctx.on('agent/disposed', ({ agent }) => {
    const contextKey = restrictionKeyOf(agent)
    if (contextKey !== undefined) liveContextScopes.get(contextKey)?.dispose()
    const state = states.get(agent.session.id)
    if (state === undefined) return
    state.restriction?.()
    state.restriction = undefined
    installer.release(agent)
    states.delete(agent.session.id)
  })

  /**
   * Per-action policy for the meta-tool: `list` is read-only and never asks;
   * `attach`/`detach` are state changes that defer to the normal policy (an ask
   * forwards to the nearest live root) UNLESS the target group is inside the
   * caller seat's declared pre-attach set — attaching what the seat already
   * declares is the seat's own behaviour, not new authority. Registered
   * `prepend` so the allow short-circuits the capability policy's unknown-tool
   * ask; the operator's capability disable still wins (defer to downstream).
   */
  const metaDisabled = (): boolean => {
    try {
      const document = readOrchestrationDocument(settings)
      const capabilities = document?.['capabilities'] as { tools?: Record<string, unknown> } | undefined
      return capabilities?.tools?.[TOOL_GROUPS_TOOL] === false
    } catch {
      return false
    }
  }

  const actionPolicy = (exec: ToolExecution): PreToolDecision | undefined => {
    if (exec.name !== TOOL_GROUPS_TOOL || metaDisabled()) return undefined
    const parsed = parseAction(exec.arguments)
    if ('error' in parsed) return undefined
    if (parsed.action === 'list') return { kind: 'allow' }
    const agent = exec.agent
    const groupId = parsed.group
    if (agent === undefined || groupId === undefined || groupId.length === 0) return undefined
    const declared = preAttachFor(catalog(), seatOfAgent(agent))
    return declared.includes(groupId) ? { kind: 'allow' } : undefined
  }

  /**
   * The hint a call to a not-currently-callable group tool carries instead of a
   * bare `UNKNOWN_TOOL`: pending (attached this turn), never attached, or
   * operator-disabled. Ungrouped, static, and callable names return undefined
   * so the call proceeds untouched.
   */
  /** Mark an attached on-demand group used when one of its member tools runs. */
  const markGroupUse = (exec: ToolExecution): void => {
    const agent = exec.agent
    if (agent === undefined) return
    const state = states.get(agent.session.id)
    if (state === undefined) return
    const groups = catalog()
    const durable = new Set(plannedAttached(agent, groups) ?? state.applied ?? [])
    for (const group of groups.groups) {
      if (group.mode !== 'on-demand' || !durable.has(group.id)) continue
      if (!group.members.some(member => toolMemberMatches(member, exec.name))) continue
      state.usedThisTurn.add(group.id)
      state.unusedTurns.set(group.id, 0)
    }
  }

  const groupCallHint = (exec: ToolExecution): string | undefined => {
    const agent = exec.agent
    if (agent === undefined) return undefined
    // Per-call admission token (trusted host direct call, e.g. hub tool.call):
    // the tool is explicitly admitted for this call id only, so the group
    // presentation hint must not refuse it.
    try {
      if (ctx.tools.admits(exec.name)) return undefined
    } catch { /* an older registry has no token */ }
    const state = states.get(agent.session.id)
    if (state === undefined) return undefined
    const groups = catalog()
    const callable = new Set(state.applied ?? [])
    const durable = new Set(plannedAttached(agent, groups) ?? callable)
    for (const group of groups.groups) {
      if (group.mode !== 'on-demand' || !group.members.some(member => toolMemberMatches(member, exec.name))) continue
      if (!group.enabled) {
        return `tool "${exec.name}" belongs to tool group "${group.id}", which is disabled by the operator and can never be attached.`
      }
      if (durable.has(group.id) && !callable.has(group.id)) {
        return `tool "${exec.name}" belongs to tool group "${group.id}", which was attached this turn and is NOT callable in this same step. It becomes available from the next model step in this turn; do not retry it in this step.`
      }
      if (!durable.has(group.id) && state.presented.includes(group.id)) {
        // Detached this epoch: the schema is still presented (append-only
        // tools[]), so the call must be refused explicitly instead of reading
        // as an unknown tool.
        return `tool group "${group.id}" is detached; its tool "${exec.name}" is still listed until the next compaction but is not callable. Re-attach with tool_groups (action "attach", group "${group.id}").`
      }
      if (!durable.has(group.id)) {
        return `tool "${exec.name}" belongs to tool group "${group.id}", which is not attached. Call tool_groups with action "attach" and group "${group.id}" first; its tools become callable from the next model step in this turn.`
      }
      return undefined
    }
    return undefined
  }

  // Replace the bare UNKNOWN_TOOL for a group tool that is not callable yet
  // with the reason and the next action. The waterfall only short-circuits for
  // that case; every other call delegates unchanged.
  ctx.on('tools/pre-execute', (exec: ToolExecution, next: () => Promise<PreToolDecision>) => {
    markGroupUse(exec)
    const hint = groupCallHint(exec)
    return hint === undefined ? next() : Promise.resolve({ kind: 'deny' as const, reason: hint })
  })

  // Per-action meta-tool policy: registered `prepend` so an allow here runs
  // BEFORE the capability policy's ask layer (a later listener never runs once
  // a closer one short-circuits without calling `next`).
  ctx.on('tools/pre-execute', (exec: ToolExecution, next: () => Promise<PreToolDecision>) => {
    const decision = actionPolicy(exec)
    return decision === undefined ? next() : Promise.resolve(decision)
  }, { prepend: true })

  ctx.on('session/event', (session: Session, event: SessionEvent) => {
    // A compaction (or fold) cut is the epoch boundary the append-only tool
    // order resets at: detached families finally leave `tools[]` here, and
    // newly attached ones keep their appended position. Rebuild before the
    // next assembly so the first post-cut request already carries the compact
    // list.
    if ((event.type as string) === 'compaction/end') {
      const state = states.get(session.id)
      if (state !== undefined) {
        state.rebuildPending = true
        state.pendingAttached = undefined
        safeEnsure(state.agent)
      }
      return
    }
    if ((event.type as string).startsWith('revert/')) {
      // A rewind/restore changes the durable history; a pending same-turn
      // attach must not override the replayed durable set.
      const state = states.get(session.id)
      if (state !== undefined) {
        state.pendingAttached = undefined
        safeEnsure(state.agent)
      }
      return
    }
    if (event.type === 'turn/end') {
      const state = states.get(session.id)
      if (state !== undefined) {
        // The turn boundary is the latest point a same-turn attach may be
        // pending; the durable projection is authoritative from here.
        state.pendingAttached = undefined
        const groups = catalog()
        const durable = plannedAttached(state.agent, groups)
        if (durable === null) {
          state.usedThisTurn.clear()
        } else {
          const seat = seatOfAgent(state.agent)
          // Seat-declared pre-attachments (the creator's authoring trio) are
          // not user attachments and never auto-detach.
          const seatDefaults = new Set(preAttachFor(groups, seat))
          const tracked = groups.groups.filter(group => group.mode === 'on-demand'
            && group.enabled && durable.includes(group.id) && !seatDefaults.has(group.id))
          const limit = groups.autoDetachTurns
          const expired: string[] = []
          for (const group of tracked) {
            if (state.usedThisTurn.has(group.id)) {
              state.unusedTurns.set(group.id, 0)
              continue
            }
            if (limit === 0) continue
            const next = (state.unusedTurns.get(group.id) ?? 0) + 1
            state.unusedTurns.set(group.id, next)
            if (next >= limit) expired.push(group.id)
          }
          state.usedThisTurn.clear()
          if (expired.length > 0) scheduleAutoDetach(state, expired)
        }
        safeEnsure(state.agent)
      }
      return
    }
    // A preset switch rebinds the agent to the new preset's retained
    // generation, which already has its own mounted instance — that instance
    // never saw `agent/created` for this agent, so it has no state to re-ensure
    // and the first turn after the switch would keep the OLD seat's filter.
    // Resolve the live agent and install THIS instance's seat filter now (the
    // module-level registry lifts the previous one), so the first turn after a
    // switch already sees the new tool surface.
    if ((event.type as string) === PRESET_SELECTED_EVENT) {
      const live = states.get(session.id)?.agent
        ?? (ctx.get('agents') as { get?: (id: string) => Agent | undefined } | undefined)?.get?.(session.id)
      if (live !== undefined) safeEnsure(live)
    }
  })
}

export { resolveToolGroups, denyNames, groupVisibleTo, planGroupAction, preAttachFor, renderMenuText, seatOfDescriptorLabel, resolveDescriptorSeat, descriptorRoleOf, migrateAttachedGroupIds, expandLegacyGroupIds, LEGACY_GROUP_ALIASES, toolGroupRows, SHIPPED_TOOL_GROUPS } from './catalog.js'
export { toolGroupsProjection, applyToolGroupsProjection } from './projection.js'
export type { ResolvedToolGroups, ResolveToolGroupsOptions, ToolGroupDefinition, ToolGroupMode, ToolGroupRow } from './catalog.js'
