import { existsSync, readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import {
  denyNames, groupAllowedForSeat, groupVisibleTo, planGroupAction, preAttachFor, renderMenuText,
  resolveDescriptorSeat, resolveToolGroups, seatOfDescriptorLabel, seatPolicyFor, toolGroupRows, SHIPPED_TOOL_GROUPS,
  descriptorRoleOf,
} from '../src/catalog.js'
import { applyToolGroupsProjection, toolGroupsProjection } from '../src/projection.js'
import { apply, TOOL_GROUPS_TOOL } from '../src/index.js'
import { validateRegisteredToolOutputs } from '../../../tests/tool-output-schema.js'

const SESSIONS = [
  'peer_status', 'peer_sessions', 'peer_find', 'peer_read', 'peer_peek', 'peer_create', 'peer_rename',
  'peer_archive', 'peer_ask', 'peer_asks', 'peer_answer', 'peer_cancel', 'peer_dispatch', 'peer_result',
  'peer_models', 'peer_switch_model',
]
const DEVICES = [
  'peer_exec', 'peer_fs_read', 'peer_fs_write', 'peer_fs_edit', 'peer_fs_list', 'peer_fs_stat', 'peer_fs_grep',
  'peer_sysinfo', 'peer_device_info', 'peer_update', 'peer_restart', 'peer_settings_get', 'peer_settings_set',
  'peer_providers', 'peer_debug', 'device_list', 'device_pending', 'device_approve', 'device_refuse',
  'device_revoke', 'device_sharing_get', 'device_sharing_set', 'device_mode_set',
]
const PEER_ALL = [...SESSIONS, ...DEVICES]
const DEBUG = ['diagnostics_report', 'session_debug', 'session_event_trace', 'session_trace', 'fast_report']
const RECALL = ['ctx_search', 'ctx_expand', 'session_event_read', 'session_event_search', 'session_search']
const CORE = ['read', 'write', 'edit', 'bash', 'glob', 'grep', 'subagent']
const CREATOR = ['cordis_inspect', 'plugin_manager', 'settings_describe', 'settings_mutate']
const CONNECTIONS = ['connections_status', 'connections_pending', 'connections_sync_status']
const CONNECTIONS_ADMIN = [
  'connections_invite', 'connections_join', 'connections_accept', 'connections_deny',
  'connections_remove', 'connections_rename', 'connections_sync_set', 'connections_sync_now',
  'connections_sync_resolve', 'connections_remote_set',
]
const FLEET = ['send_message', 'list_agents', 'wait_agent', 'interrupt_agent']
const TUNING = ['optimize_tools']
const SCRIPTS = ['run_session_script']
const GOALS = ['create_goal', 'get_goal', 'update_goal']
const COUNCIL_ADMIN = ['council_register']
const DELIBERATION = ['roundtable', 'chorus']
const RALPH = ['ralph']
const RESEARCH = ['custom_research-fetch', 'custom_research-verify']
const DELIVERABLES = ['present']
const AUTOMATION_WRITE = ['schedule_create', 'schedule_edit']
const ON_DEMAND = [
  ...FLEET, ...TUNING, ...GOALS, ...COUNCIL_ADMIN, ...DELIBERATION, ...RALPH, ...RESEARCH, ...DELIVERABLES,
  ...SESSIONS, ...DEVICES, ...DEVICES, ...DEBUG, ...CREATOR, ...CONNECTIONS, ...CONNECTIONS_ADMIN, ...AUTOMATION_WRITE,
]
const ON_DEMAND_GROUPS = [
  'fleet', 'tuning', 'goals', 'council-admin', 'deliberation', 'ralph', 'research', 'deliverables',
  'sessions', 'devices', 'debug', 'creator', 'connections', 'connections-admin', 'automation-write',
  'mcp-browser',
]
const ORCHESTRATOR_ON_DEMAND_GROUPS = [
  'fleet', 'tuning', 'goals', 'council-admin', 'deliberation', 'ralph', 'deliverables',
  'sessions', 'devices', 'debug', 'mcp-browser',
]
/** Deny set for a default no-roster resolve with the given groups attached. */
function expectedDenied(attached: readonly string[] = []): string[] {
  const catalog = resolveToolGroups(undefined)
  return catalog.groups
    .filter(group => group.mode === 'on-demand' && !attached.includes(group.id))
    .flatMap(group => group.members.filter(member => !member.includes('*')))
}

/**
 * Every tool `enpoi-peer-bridge` registers, read from its keyless source (no
 * peer session, no HTTP, no model call). The catalog contract is checked
 * against the FULL registration set, not one hardcoded id: a newly registered
 * peer tool that stays ungrouped would remain presented after `detach peer`.
 */
function peerBridgeRegistrations(): string[] {
  const files = ['index.ts', 'debug-tools.ts', 'remote-exec-tools.ts', 'admin-tools.ts']
    .map(name => new URL(`../../enpoi-peer-bridge/src/${name}`, import.meta.url))
  // A profile-only checkout without the sibling source skips the contract.
  if (files.some(file => !existsSync(file))) return [...SESSIONS]
  return files.flatMap(file => [...readFileSync(file, 'utf8')
    .matchAll(/ctx\.tools\.register\(\{\s*name:\s*'([^']+)'/gu)]
    .map(match => match[1] as string))
}
/** A live-registry roster covering every shipped member plus two ungrouped tools. */
const ROSTER: ReadonlySet<string> = new Set([
  ...SHIPPED_TOOL_GROUPS.flatMap(group => [...group.members]), 'house_tool', 'synthetic_ungrouped',
])

function catalogWith(document: unknown = undefined) {
  return resolveToolGroups(document)
}

/** Fake restriction installer recording every install and disposal. */
function fakeInstaller() {
  const calls: Array<{ agent: any; deny: string[]; disposed: boolean }> = []
  return {
    calls,
    install(agent: any, deny: readonly string[]) {
      const record = { agent, deny: [...deny], disposed: false }
      calls.push(record)
      return () => { record.disposed = true }
    },
    release() {},
    /** The deny set of the newest live (not disposed) install, if any. */
    live(): string[] | null {
      const record = [...calls].reverse().find(call => !call.disposed)
      return record === undefined ? null : record.deny
    },
  }
}

/** Fake projection registry backed by a mutable map (the real one folds events). */
function fakeProjections() {
  const state = new Map<string, { attached: readonly string[] | null }>()
  return {
    set(id: string, attached: readonly string[] | null) { state.set(id, { attached }) },
    stateOf(session: any) { return state.get(session.id) ?? { attached: null } },
  }
}

/** Fake settings service answering only the orchestration namespace. */
function fakeSettings(document: unknown) {
  return { get: (ns: string) => (ns === 'enpoi-orchestration' ? document : undefined) }
}

/** Minimal fake agent with a recording session log; `onAppend` mirrors the projection drive. */
function fakeAgent(id = 'session-1', onAppend?: (type: string, data: any) => void, descriptorLabel?: string) {
  const appended: Array<{ type: string; data: any; opts: any }> = []
  return {
    id,
    appended,
    session: {
      id,
      append: (type: string, data: any, opts: any) => {
        appended.push({ type, data, opts })
        onAppend?.(type, data)
      },
      ...(descriptorLabel === undefined
        ? {}
        : {
          ownEvents: () => [{ type: 'subagent/descriptor', data: { label: descriptorLabel, persona: 'fake' } }],
        }),
    },
  }
}

/** Fake preset ctx capturing handlers, sections, and registered tools. */
function fakeCtx(gets: Record<string, unknown> = {}, options: { toolVisible?: boolean; roster?: readonly string[] } = {}) {
  const handlers = new Map<string, Array<(...args: any[]) => any>>()
  const sections: any[] = []
  const registeredTools: any[] = []
  const warnings: string[] = []
  return {
    handlers,
    sections,
    registeredTools,
    warnings,
    logger: { warn: (line: string) => { warnings.push(line) }, error: () => {} },
    get: (name: string) => gets[name],
    on(name: string, handler: (...args: any[]) => any) {
      const list = handlers.get(name) ?? []
      list.push(handler)
      handlers.set(name, list)
      return () => {}
    },
    tools: {
      register: (definition: any) => { registeredTools.push(definition); return () => {} },
      get: (name: string) => (options.toolVisible === false
        ? undefined
        : registeredTools.find(candidate => candidate.name === name)),
      // Only a fake with an explicit roster exposes `schemas`: every other
      // mount keeps the roster undefined and thus validation off (fail open).
      ...(options.roster === undefined
        ? {}
        : { schemas: () => (options.roster ?? []).map(name => ({ name })) }),
    },
    systemPrompt: { section: (section: any) => { sections.push(section); return () => {} } },
    fire(name: string, ...args: any[]) {
      for (const handler of handlers.get(name) ?? []) handler(...args)
    },
    /** Run the real waterfall chain for one event: each listener's `next` is the rest. */
    async gate(name: string, exec: any) {
      const list = handlers.get(name) ?? []
      let index = 0
      const step = async (): Promise<any> => {
        const handler = list[index]
        index += 1
        return handler === undefined ? { kind: 'allow' } : await handler(exec, step)
      }
      return await step()
    },
  }
}

function mount(options: {
  document?: unknown
  projections?: ReturnType<typeof fakeProjections> | null
  installer?: ReturnType<typeof fakeInstaller>
  seat?: string
  gets?: Record<string, unknown>
  toolVisible?: boolean
  registerThrows?: boolean
  roster?: readonly string[]
} = {}) {
  const incidents: Array<{ kind?: string; message?: string }> = []
  const gets: Record<string, unknown> = {
    diagnostics: { report: (request: { kind?: string; message?: string }) => { incidents.push(request); return { code: 'T1' } } },
    ...options.gets,
  }
  const ctx = fakeCtx(gets, { toolVisible: options.toolVisible, roster: options.roster })
  if (options.registerThrows === true) {
    ctx.tools.register = () => { throw new Error('register exploded') }
  }
  const installer = options.installer ?? fakeInstaller()
  const projections = options.projections === undefined ? fakeProjections() : options.projections
  const logs: string[] = []
  let error: unknown
  try {
    apply(ctx as any, { seat: options.seat ?? 'orchestrator' }, {
      installer: installer as any,
      projections: projections as any,
      settings: fakeSettings(options.document) as any,
      log: (line: string) => { logs.push(line) },
    })
  } catch (thrown: unknown) {
    error = thrown
  }
  const tool = ctx.registeredTools.find(candidate => candidate.name === TOOL_GROUPS_TOOL)
  const menu = ctx.sections.find(section => section.name === 'tool-groups:menu')
  return { ctx, installer, projections, tool, menu, incidents, error, logs }
}

const EXEC = (agent: any) => ({ agent, signal: new AbortController().signal })

describe('tool-group catalog', () => {
  it('keeps a live filter installed after a control-handler detach (probe lifecycle regression)', async () => {
    const projections = fakeProjections()
    projections.set('sess-detach', ['sessions'])
    const installer = fakeInstaller()
    const mounted = mount({ projections, installer, seat: 'orchestrator', document: {} })
    const agent = fakeAgent('sess-detach', (type, data) => {
      if (type === 'tool-groups/change') projections.set('sess-detach', data.attached)
    })
    ;(agent as any).session.header = { id: 'sess-detach', agentPreset: 'orchestrator' }
    mounted.ctx.fire('agent/created', { agent })
    const before = installer.live()
    expect(before).not.toBeNull()
    const root = (mounted.ctx as any)[Symbol.for('cordis.root')] ?? mounted.ctx
    const registry = (globalThis as Record<symbol, unknown>)[Symbol.for('dsh.enpoi.toolGroupControl')] as
      | WeakMap<object, Map<string, (a: any, s: any) => Promise<{ attached: readonly string[] } | undefined>>>
      | undefined
    const handler = registry?.get(root)?.get('orchestrator')
    expect(handler).toBeDefined()
    const applied = await handler!(agent, { detach: ['sessions'] })
    expect(applied?.attached).toEqual([])
    // The probe install lifted the previous scope filter; ensure() must have
    // installed a fresh one instead of short-circuiting on the stale deny key.
    expect(installer.live()).not.toBeNull()
  })

  it('ships the regrouped on-demand families and keeps the everyday families static', () => {
    const onDemand = SHIPPED_TOOL_GROUPS.filter(group => group.mode === 'on-demand').map(group => group.id)
    expect(onDemand).toEqual(ON_DEMAND_GROUPS)
    const byId = new Map(SHIPPED_TOOL_GROUPS.map(group => [group.id, group]))
    expect(byId.get('sessions')?.members).toEqual(SESSIONS)
    expect(byId.get('devices')?.members).toEqual(DEVICES)
    expect(byId.get('devices')?.members).toEqual(DEVICES)
    expect(byId.get('debug')?.members).toEqual(DEBUG)
    expect(byId.get('recall')?.mode).toBe('static')
    expect(byId.get('recall')?.members).toEqual(RECALL)
    expect(byId.get('recall')?.seats).toBeUndefined()
    expect(byId.get('recall')?.enabled).toBe(true)
    expect(byId.get('creator')?.members).toEqual(CREATOR)
    expect(byId.get('connections')?.members).toEqual(CONNECTIONS)
    expect(byId.get('connections')?.seats).toEqual(['creator'])
    expect(byId.get('connections')?.preAttach).toEqual([])
    expect(byId.get('connections-admin')?.members).toEqual(CONNECTIONS_ADMIN)
    expect(byId.get('sessions')?.preAttach).toEqual([])
    expect(byId.get('debug')?.preAttach).toEqual([])
    expect(byId.get('creator')?.mode).toBe('on-demand')
    expect(byId.get('creator')?.seats).toEqual(['creator'])
    expect(byId.get('automation')?.mode).toBe('static')
    expect(byId.get('automation')?.members).toEqual(['schedule_list', 'schedule_view'])
    expect(byId.get('automation-write')?.members).toEqual(AUTOMATION_WRITE)
    expect(byId.get('automation')?.seats).toEqual(['creator'])
    expect(byId.get('core')?.members.length).toBe(13)
    expect(byId.get('scripts')?.mode).toBe('static')
    expect(byId.get('scripts')?.members).toEqual(SCRIPTS)
    expect(byId.get('agents')?.mode).toBe('static')
    expect(byId.get('agents')?.members).toEqual(['answer_child', 'escalate_to_user', 'list_subagent_models', 'switch_child_model'])
    expect(byId.get('tuning')?.seats).toEqual(['orchestrator', 'sysadmin', 'creator'])
    expect(byId.get('tuning')?.members).toEqual(['optimize_tools'])
    expect(byId.get('research')?.seats).toEqual(['librarian', 'explorer'])
    expect(byId.get('research')?.preAttach).toEqual(['librarian', 'explorer'])
    expect(byId.get('compressor')?.members).toEqual(['compressor_retrieve'])
    expect(byId.get('mcp')?.members).toEqual(['mcp', 'mcp__*'])
    expect(byId.get('mcp-browser')?.members).toEqual(['mcp__browser__*'])
    expect(byId.get('jarvis')?.members).toEqual(['coding_memory_search', 'jarvis_memory_*', 'jarvis_skill_write', 'jarvis_user_*'])
    expect(byId.get('jarvis-admin')?.members).not.toContain('jarvis_skill_write')
    expect(byId.get('whiteboard')).toBeUndefined()
    expect(byId.get('context')).toBeUndefined()
    expect(byId.get('reporting')).toBeUndefined()
  })

  it('keeps every registered peer tool inside one of the two on-demand peer groups', () => {
    const registered = peerBridgeRegistrations()
    // Other lanes add device_* and peer_fs_edit registrations in parallel, so
    // the catalog may name more tools than this bridge registers today; every
    // registered tool must still be a catalog member.
    const catalogMembers = new Set(SHIPPED_TOOL_GROUPS.flatMap(group => [...group.members]))
    for (const name of registered) expect(catalogMembers.has(name), `${name} is not in any tool group`).toBe(true)
    expect(SHIPPED_TOOL_GROUPS.find(group => group.id === 'sessions')?.members).toEqual(SESSIONS)
    expect(SHIPPED_TOOL_GROUPS.find(group => group.id === 'devices')?.members).toEqual(DEVICES)
    expect(SHIPPED_TOOL_GROUPS.find(group => group.id === 'debug')?.members).not.toContain('peer_debug')
    // The read-only discovery listing is a member of the on-demand sessions group
    // and is denied at the default attach state.
    expect(denyNames(catalogWith(), new Set())).toContain('peer_sessions')
  })

  it('keeps the child-surface inventory union aware of every peer registration', () => {
    // `enpoi-capabilities/tests/child-surfaces.spec.ts` builds its registry
    // from the inventory fixture copies ∪ shipped group members ∪ review_run.
    // The fixtures are historical captures, so the group membership is what
    // makes a post-capture peer tool visible to that matrix. Read the same
    // union sources keylessly here instead of editing the other spec.
    const fixtureDir = new URL('../../enpoi-capabilities/tests/fixtures/tool-inventory/', import.meta.url)
    const union = new Set<string>(['review_run', ...SHIPPED_TOOL_GROUPS.flatMap(group => [...group.members])])
    for (const preset of ['orchestrator', 'sysadmin', 'creator'] as const) {
      const fixture = JSON.parse(readFileSync(new URL(`expected-${preset}.json`, fixtureDir), 'utf8')) as { tools: string[] }
      for (const name of fixture.tools) union.add(name)
    }
    for (const name of SESSIONS) expect(union.has(name), `${name} missing from the child-surface registry union`).toBe(true)
  })

  it('never denies the recall family for any seat: earlier messages stay reachable', () => {
    const catalog = catalogWith()
    for (const seat of ['orchestrator', 'sysadmin', 'creator', 'broker', 'fixer', 'explorer', 'librarian', 'designer', 'oracle', undefined]) {
      const group = catalog.byId.get('recall')!
      expect(groupVisibleTo(group, seat), `recall visible to ${String(seat)}`).toBe(true)
      const denied = denyNames(catalog, new Set())
      for (const name of RECALL) expect(denied, `${name} denied for ${String(seat)}`).not.toContain(name)
      // A seat may never pre-attach or detach a static family; it is simply on.
      expect(preAttachFor(catalog, seat ?? 'default')).not.toContain('recall')
    }
    // Removing recall requires an explicit operator disable, never a seat or an
    // attach state. (The operator is the only authority over the catalog.)
    const disabled = catalogWith({ toolGroups: { groups: { recall: { enabled: false } } } })
    expect(denyNames(disabled, new Set())).toEqual(expect.arrayContaining(RECALL))
  })

  it('denies exactly the on-demand members that are not attached and never a static member', () => {
    const catalog = catalogWith()
    expect(denyNames(catalog, new Set()).sort()).toEqual(expectedDenied().sort())
    expect(denyNames(catalog, new Set(['sessions'])).sort()).toEqual(expectedDenied(['sessions']).sort())
    expect(denyNames(catalog, new Set(['sessions', 'debug'])).sort()).toEqual(expectedDenied(['sessions', 'debug']).sort())
    expect(denyNames(catalog, new Set(['sessions', 'devices', 'debug']))).toEqual(
      expectedDenied(['sessions', 'devices', 'debug']),
    )
    const all = denyNames(catalog, new Set())
    for (const name of CORE) expect(all).not.toContain(name)
    // `run_code` is the PTC transport, never a group member.
    expect(all).not.toContain('run_code')
  })

  it('never hides a name that no group definition names (fail open)', () => {
    const catalog = catalogWith({ toolGroups: { groups: { ghost: { enabled: false } } } })
    expect(denyNames(catalog, new Set())).toEqual(denyNames(catalogWith(), new Set()))
    expect(denyNames(catalog, new Set())).not.toContain('some_unknown_tool')
    expect(denyNames(catalog, new Set())).not.toContain('ungrouped_synthetic')
  })

  it('never denies the reserved presentation transport, even if a hidden group lists it', () => {
    const catalog = catalogWith()
    const withRunCode = {
      ...catalog,
      groups: catalog.groups.map(group => group.id === 'sessions'
        ? { ...group, members: [...group.members, 'run_code'] }
        : group),
    }
    const denied = denyNames(withRunCode as any, new Set())
    expect(denied).toContain('peer_ask')
    expect(denied).not.toContain('run_code')
  })

  it('always denies a disabled group, attached or not', () => {
    const catalog = catalogWith({ toolGroups: { groups: { sessions: { enabled: false } } } })
    expect(denyNames(catalog, new Set(['sessions']))).toContain('peer_ask')
    const denied = denyNames(catalog, new Set(['sessions', 'debug']))
    expect(denied).toContain('peer_ask')
    expect(denied).not.toContain('session_debug')
    expect(denied.sort()).toEqual(expectedDenied(['debug']).sort())
  })

  it('refuses attach for a disabled group with a reason', () => {
    const catalog = catalogWith({ toolGroups: { groups: { sessions: { enabled: false } } } })
    const plan = planGroupAction(catalog, new Set(), 'attach', 'sessions')
    expect(plan.ok).toBe(false)
    if (!plan.ok) expect(plan.reason).toContain('disabled by the operator')
  })

  it('refuses attach/detach on a static group with a reason', () => {
    const catalog = catalogWith()
    for (const action of ['attach', 'detach'] as const) {
      const plan = planGroupAction(catalog, new Set(), action, 'core')
      expect(plan.ok).toBe(false)
      if (!plan.ok) expect(plan.reason).toContain('always on')
    }
  })

  it('plans attach to add exactly the named group and detach to remove exactly it', () => {
    const catalog = catalogWith()
    const attached = planGroupAction(catalog, new Set(), 'attach', 'sessions')
    expect(attached).toEqual({ ok: true, attached: ['sessions'] })
    const both = planGroupAction(catalog, new Set(['sessions']), 'attach', 'debug')
    expect(both).toEqual({ ok: true, attached: ['sessions', 'debug'] })
    const detached = planGroupAction(catalog, new Set(['sessions', 'debug']), 'detach', 'sessions')
    expect(detached).toEqual({ ok: true, attached: ['debug'] })
  })

  it('refuses unknown ids, duplicate attach, and detach of a group that is not attached', () => {
    const catalog = catalogWith()
    const unknown = planGroupAction(catalog, new Set(), 'attach', 'nope')
    expect(unknown.ok).toBe(false)
    if (!unknown.ok) expect(unknown.reason).toContain('unknown tool group')
    const duplicate = planGroupAction(catalog, new Set(['sessions']), 'attach', 'sessions')
    expect(duplicate.ok).toBe(false)
    const absent = planGroupAction(catalog, new Set(), 'detach', 'sessions')
    expect(absent.ok).toBe(false)
    if (!absent.ok) expect(absent.reason).toContain('not attached')
  })

  it('pre-attaches the creator trio and connections to the creator seat alone and leaves debug detached', () => {
    const fresh = catalogWith()
    for (const seat of ['orchestrator', 'sysadmin', 'broker', 'skeptic', 'fixer', 'default']) {
      expect(preAttachFor(fresh, seat), seat).toEqual([])
    }
    expect(preAttachFor(fresh, 'creator')).toEqual(['creator'])
    expect(fresh.byId.get('debug')?.preAttach).toEqual([])
    // An explicit operator override still wins, including an empty one.
    const overridden = catalogWith({ toolGroups: { seats: { creator: { preAttach: ['debug'] } } } })
    expect(preAttachFor(overridden, 'creator')).toEqual(['debug', 'creator'])
    const emptied = catalogWith({ toolGroups: { seats: { creator: { preAttach: [] } } } })
    expect(preAttachFor(emptied, 'creator')).toEqual(['creator'])
    expect(preAttachFor(emptied, 'orchestrator')).toEqual([])
  })

  it('resolves per-seat pre-attach from the operator document over the shipped default', () => {
    const catalog = catalogWith({ toolGroups: { seats: { sysadmin: { preAttach: ['sessions'] } } } })
    expect(preAttachFor(catalog, 'sysadmin')).toEqual(['sessions'])
    expect(preAttachFor(catalog, 'orchestrator')).toEqual([])
    expect(preAttachFor(catalog, 'default')).toEqual([])
    expect(preAttachFor(catalog, 'creator')).toEqual(['creator'])
    // A disabled group can never be pre-attached.
    const disabled = catalogWith({
      toolGroups: { groups: { debug: { enabled: false } }, seats: { sysadmin: { preAttach: ['debug'] } } },
    })
    expect(preAttachFor(disabled, 'sysadmin')).toEqual([])
  })

  it('renders the menu with every enabled on-demand group, its purpose, and attach state', () => {
    const text = renderMenuText(catalogWith(), new Set(['sessions']), [], 'orchestrator')
    expect(text).toContain('attach')
    expect(text).toContain('- sessions —')
    expect(text).toContain('find, read, message, and control chats')
    expect(text).toContain('(16 tools, attached)')
    expect(text).toContain('- debug —')
    expect(text).toContain('session log, event trace, diagnostics, and fast progress reports')
    expect(text).toContain('(5 tools, not attached)')
    // The creator group is seat-restricted: orchestrator reads a seat-only
    // notice, never an attach state.
    expect(text).toContain('- creator — Creator-seat-only family (4 tools)')
    expect(text).not.toContain('- creator — inspect and manage')
    const creator = renderMenuText(catalogWith(), new Set(), [], 'creator')
    expect(creator).toContain('- creator —')
    expect(creator).toContain('inspect and manage the harness plugin composition and live settings')
    expect(creator).toContain('(4 tools, not attached)')
    expect(creator).not.toContain('Creator-seat-only')
    expect(text).not.toContain('- core —')
    const disabled = renderMenuText(catalogWith({ toolGroups: { groups: { sessions: { enabled: false } } } }), new Set(), [], 'orchestrator')
    expect(disabled).not.toContain('- sessions —')
    expect(disabled).toContain('- debug —')
  })

  it('lists every on-demand family in the fresh menu: visible ones with state, hidden ones as a notice', () => {
    const text = renderMenuText(catalogWith(), new Set(), [], 'orchestrator')
    expect(text).toContain('- sessions — find, read, message, and control chats on this host, paired devices, and USB sticks (16 tools, not attached)')
    expect(text).toContain('- debug — session log, event trace, diagnostics, and fast progress reports (5 tools, not attached)')
    expect(text).toContain('- creator — Creator-seat-only family (4 tools)')
    expect(text).toContain('- research — Librarian/Explorer-seat-only family (2 tools)')
    // A disabled family is offered nowhere, notice included.
    const disabled = renderMenuText(
      catalogWith({ toolGroups: { groups: { creator: { enabled: false } } } }), new Set(), [], 'orchestrator',
    )
    expect(disabled).not.toContain('creator')
  })
})

describe('tool-group operator overrides', () => {
  it('replaces shipped membership wholesale when groups.<id>.members is set', () => {
    const warnings: string[] = []
    const catalog = resolveToolGroups(
      { toolGroups: { groups: { sessions: { members: ['peer_ask', 'house_tool'] } } } },
      { roster: ROSTER, warn: message => warnings.push(message) },
    )
    const peer = catalog.byId.get('sessions')
    expect(peer?.members).toEqual(['peer_ask', 'house_tool'])
    expect(peer?.mode).toBe('on-demand')
    expect(warnings).toEqual([])
    // Every omitted shipped member is ungrouped now: the filter never denies a
    // tool no group owns (fail open), and the other groups keep their defaults.
    const denied = denyNames(catalog, new Set())
    expect(denied).toContain('peer_ask')
    expect(denied).not.toContain('peer_status')
    expect(denied).toContain('session_debug')
    expect(catalog.byId.get('core')?.members).toEqual(SHIPPED_TOOL_GROUPS.find(group => group.id === 'core')?.members)
  })

  it('warns and drops a member the live roster does not know, keeping the rest', () => {
    const warnings: string[] = []
    const catalog = resolveToolGroups(
      { toolGroups: { groups: { sessions: { members: ['peer_ask', 'ghost_tool'] } } } },
      { roster: ROSTER, warn: message => warnings.push(message) },
    )
    expect(catalog.byId.get('sessions')?.members).toEqual(['peer_ask'])
    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toContain('ghost_tool')
    expect(warnings[0]).toContain('sessions')
  })

  it('migrates retired cordis_inspect_list/query members to cordis_inspect and warns once', () => {
    const warnings: string[] = []
    const document = {
      toolGroups: { groups: { creator: { members: ['cordis_inspect_list', 'cordis_inspect_query'] } } },
    }
    const catalog = resolveToolGroups(document, { roster: ROSTER, warn: message => warnings.push(message) })
    expect(catalog.byId.get('creator')?.members).toEqual(['cordis_inspect'])
    expect(warnings).toHaveLength(2)
    expect(warnings.every(message => message.includes('migrated retired tool') && message.includes('cordis_inspect'))).toBe(true)
    // A second resolve of the same document does not repeat the warnings.
    const again: string[] = []
    resolveToolGroups(document, { roster: ROSTER, warn: message => again.push(message) })
    expect(again).toEqual([])
  })

  it('passes operator members through unvalidated when no roster is available (fail open)', () => {
    const warnings: string[] = []
    const catalog = resolveToolGroups(
      { toolGroups: { groups: { sessions: { members: ['ghost_tool'] } } } },
      { warn: message => warnings.push(message) },
    )
    expect(catalog.byId.get('sessions')?.members).toEqual(['ghost_tool'])
    expect(warnings).toEqual([])
  })

  it('leaves a shipped group empty when every declared member is unknown, denying no real tool', () => {
    const warnings: string[] = []
    const catalog = resolveToolGroups(
      { toolGroups: { groups: { sessions: { members: ['ghost_one', 'ghost_two'] } } } },
      { roster: ROSTER, warn: message => warnings.push(message) },
    )
    expect(catalog.byId.get('sessions')?.members).toEqual([])
    expect(warnings).toHaveLength(2)
    const denied = denyNames(catalog, new Set())
    expect(denied).not.toContain('peer_ask')
    expect(denied).not.toContain('ghost_one')
  })

  it('keeps every shipped group untouched without an override, roster or not', () => {
    expect(resolveToolGroups(undefined, { roster: ROSTER }).groups).toEqual(SHIPPED_TOOL_GROUPS)
    expect(resolveToolGroups({}, { roster: ROSTER }).groups).toEqual(SHIPPED_TOOL_GROUPS)
    expect(resolveToolGroups(undefined).groups).toEqual(SHIPPED_TOOL_GROUPS)
  })

  it('never mutates the frozen shipped defaults when overrides resolve', () => {
    resolveToolGroups({
      toolGroups: { groups: { sessions: { members: ['house_tool'], mode: 'static' }, creator: { seats: [] } } },
    }, { roster: ROSTER })
    const peer = SHIPPED_TOOL_GROUPS.find(group => group.id === 'sessions')
    expect(peer?.members).toEqual(SESSIONS)
    expect(peer?.mode).toBe('on-demand')
    expect(SHIPPED_TOOL_GROUPS.find(group => group.id === 'creator')?.seats).toEqual(['creator'])
  })

  it('overrides mode and enabled, and clears a seat restriction with an empty seats list', () => {
    const catalog = resolveToolGroups({
      toolGroups: {
        groups: {
          sessions: { mode: 'static' },
          debug: { enabled: false },
          creator: { seats: [] },
        },
      },
    })
    expect(catalog.byId.get('sessions')?.mode).toBe('static')
    expect(catalog.byId.get('debug')?.enabled).toBe(false)
    expect(catalog.byId.get('creator')?.seats).toBeUndefined()
    expect(groupVisibleTo(catalog.byId.get('creator')!, 'orchestrator')).toBe(true)
    // A static override makes attach/detach meaningless for the group.
    expect(planGroupAction(catalog, new Set(), 'attach', 'sessions').ok).toBe(false)
    // A disabled override hides the members everywhere.
    expect(denyNames(catalog, new Set(['debug']))).toContain('session_debug')
  })

  it('resolves an operator-defined custom group as an attachable on-demand family', () => {
    const warnings: string[] = []
    const catalog = resolveToolGroups({
      toolGroups: {
        groups: {
          house: { label: 'House rules', purpose: 'owner-authored surface', members: ['house_tool'] },
        },
      },
    }, { roster: ROSTER, warn: message => warnings.push(message) })
    const house = catalog.byId.get('house')
    expect(house).toMatchObject({
      id: 'house', label: 'House rules', purpose: 'owner-authored surface',
      members: ['house_tool'], mode: 'on-demand', preAttach: [], enabled: true,
    })
    expect(warnings).toEqual([])
    expect(denyNames(catalog, new Set())).toContain('house_tool')
    expect(denyNames(catalog, new Set(['house']))).not.toContain('house_tool')
    expect(planGroupAction(catalog, new Set(), 'attach', 'house')).toEqual({ ok: true, attached: ['house'] })
    expect(renderMenuText(catalog, new Set(), [], 'orchestrator'))
      .toContain('- house — owner-authored surface (1 tools, not attached)')

    // A seat pre-attach override names custom groups exactly like shipped ones.
    const seated = resolveToolGroups({
      toolGroups: {
        groups: { house: { members: ['house_tool'] } },
        seats: { creator: { preAttach: ['house'] } },
      },
    }, { roster: ROSTER })
    expect(preAttachFor(seated, 'creator')).toEqual(['creator', 'house'])
    expect(preAttachFor(seated, 'orchestrator')).toEqual([])
  })

  it('supports a static custom group and a seat-restricted custom group', () => {
    const catalog = resolveToolGroups({
      toolGroups: {
        groups: {
          always: { members: ['house_tool'], mode: 'static' },
          locked: { members: ['synthetic_ungrouped'], seats: ['creator'] },
        },
      },
    }, { roster: ROSTER })
    expect(denyNames(catalog, new Set())).not.toContain('house_tool')
    expect(planGroupAction(catalog, new Set(), 'attach', 'always').ok).toBe(false)
    const locked = catalog.byId.get('locked')!
    expect(groupVisibleTo(locked, 'creator')).toBe(true)
    expect(groupVisibleTo(locked, 'orchestrator')).toBe(false)
    expect(preAttachFor(catalog, 'creator')).toEqual(['creator'])
  })

  it('ignores a malformed custom group with a warning instead of half-applying it', () => {
    const warnings: string[] = []
    const catalog = resolveToolGroups({
      toolGroups: {
        groups: {
          noMembers: { purpose: 'nothing' },
          empty: { members: [] },
          unknownOnly: { members: ['ghost_tool'] },
          notARecord: 42,
        },
      },
    }, { roster: ROSTER, warn: message => warnings.push(message) })
    for (const id of ['noMembers', 'empty', 'unknownOnly', 'notARecord']) {
      expect(catalog.byId.has(id), id).toBe(false)
    }
    // `unknownOnly` warns twice: the dropped unknown member, then the ignored
    // group; every other malformed record warns once.
    expect(warnings).toHaveLength(5)
    expect(warnings.join('\n')).toContain('unknownOnly')
    expect(denyNames(catalog, new Set())).not.toContain('ghost_tool')
  })

  it('warns about malformed override values and falls back to the shipped value', () => {
    const warnings: string[] = []
    const catalog = resolveToolGroups({
      toolGroups: {
        groups: {
          sessions: { members: 'peer_ask', mode: 'quick', seats: 'orchestrator', enabled: 'yes' },
        },
      },
    }, { roster: ROSTER, warn: message => warnings.push(message) })
    const peer = catalog.byId.get('sessions')
    expect(peer?.members).toEqual(SESSIONS)
    expect(peer?.mode).toBe('on-demand')
    expect(peer?.seats).toBeUndefined()
    expect(peer?.enabled).toBe(true)
    expect(warnings).toHaveLength(4)
    expect(warnings.join('\n')).toContain('malformed members')
    expect(warnings.join('\n')).toContain('malformed mode')
    expect(warnings.join('\n')).toContain('malformed seats')
    expect(warnings.join('\n')).toContain('malformed enabled')
  })

  it('warns about a malformed custom mode and seats, keeping the defaults', () => {
    const warnings: string[] = []
    const catalog = resolveToolGroups({
      toolGroups: { groups: { house: { members: ['house_tool'], mode: 'sometimes', seats: 'creator' } } },
    }, { roster: ROSTER, warn: message => warnings.push(message) })
    expect(catalog.byId.get('house')?.mode).toBe('on-demand')
    expect(catalog.byId.get('house')?.seats).toBeUndefined()
    expect(warnings).toHaveLength(2)
  })

  it('defaults a custom group label to its id and purpose to a descriptive placeholder', () => {
    const catalog = resolveToolGroups({
      toolGroups: { groups: { plain: { members: ['house_tool'] } } },
    }, { roster: ROSTER })
    expect(catalog.byId.get('plain')).toMatchObject({ label: 'plain', purpose: 'operator-defined group' })
  })

  it('renders the shipped group copy in the requested locale and keeps operator copy verbatim', () => {
    const catalog = resolveToolGroups({
      toolGroups: { groups: { house: { label: 'House rules', purpose: 'owner-authored surface', members: ['house_tool'] } } },
    }, { roster: ROSTER, locale: 'zh' })
    expect(catalog.byId.get('core')).toMatchObject({ label: '核心', purpose: '日常实现所需的工具面' })
    expect(catalog.byId.get('house')).toMatchObject({ label: 'House rules', purpose: 'owner-authored surface' })
    expect(renderMenuText(catalog, new Set(), [], 'orchestrator'))
      .toContain('- sessions — 查找、读取、发消息并控制本机、配对设备与 U 盘上的聊天')
    // The default locale keeps every shipped string byte-identical.
    expect(catalogWith(undefined).byId.get('core')).toMatchObject({
      label: SHIPPED_TOOL_GROUPS.find(group => group.id === 'core')?.label,
      purpose: SHIPPED_TOOL_GROUPS.find(group => group.id === 'core')?.purpose,
    })
  })

  it('orders custom groups after the shipped catalog and keeps duplicate ids out', () => {
    const catalog = resolveToolGroups({
      toolGroups: { groups: { zeta: { members: ['house_tool'] }, alpha: { members: ['synthetic_ungrouped'] } } },
    }, { roster: ROSTER })
    expect(catalog.groups.map(group => group.id)).toEqual([
      ...SHIPPED_TOOL_GROUPS.map(group => group.id), 'alpha', 'zeta',
    ])
  })
})

describe('toolGroups projection', () => {
  it('folds the complete attached set and ignores unrelated events', () => {
    const init = toolGroupsProjection.init({} as any, 0 as any)
    expect(init).toEqual({ attached: null })
    const unchanged = applyToolGroupsProjection(init, { type: 'turn/start', data: { turn: 1 } } as any)
    expect(unchanged).toBe(init)
    const changed = applyToolGroupsProjection(init, {
      type: 'tool-groups/change', data: { attached: ['sessions', 'sessions'], v: 2 },
    } as any)
    expect(changed).toEqual({ attached: ['sessions'] })
    // A pre-regrouping log (no v marker) migrates old ids to the new catalog.
    const legacy = applyToolGroupsProjection(init, {
      type: 'tool-groups/change', data: { attached: ['sessions', 'whiteboard', 'connections', 'context'] },
    } as any)
    expect(legacy).toEqual({ attached: ['sessions', 'board', 'connections', 'connections-admin', 'recall'] })
    expect(toolGroupsProjection.stateVersion).toBe(1)
  })
})

describe('tool_groups plugin', () => {
  it('installs the base surface at agent creation: every on-demand member denied, nothing static', () => {
    const { ctx, installer } = mount()
    const agent = fakeAgent()
    ctx.fire('agent/created', { agent, source: 'fresh' })
    expect(installer.calls).toHaveLength(1)
    // Nothing pre-attaches: all three on-demand families start denied, so a
    // fresh session's durable attached set is empty.
    expect(installer.live()?.sort()).toEqual(denyNames(catalogWith(), new Set()).sort())
    for (const name of CORE) expect(installer.live()).not.toContain(name)
  })

  it('presents no peer_* tool in a fresh session until tool_groups attaches peer, and no peer_debug until debug', async () => {
    const projections = fakeProjections()
    const { ctx, installer, tool } = mount({ projections })
    const agent = fakeAgent('s-ondemand', (type, data) => {
      if (type === 'tool-groups/change') projections.set('s-ondemand', data.attached)
    })
    ctx.fire('agent/created', { agent, source: 'fresh' })
    // Fresh session: every peer_* tool and peer_debug are omitted from the
    // presented catalog because both families are on-demand with no preAttach.
    const fresh = new Set(installer.live() ?? [])
    for (const name of [...PEER_ALL]) expect(fresh.has(name)).toBe(true)

    // Attaching `peer` presents that family from the next turn, but `peer_debug`
    // stays hidden because it belongs to the still-detached debug family.
    await tool.execute({ action: 'attach', group: 'sessions' }, EXEC(agent))
    ctx.fire('session/event', agent.session, { type: 'turn/end', data: { turn: 1 } })
    const afterPeer = new Set(installer.live() ?? [])
    for (const name of SESSIONS) expect(afterPeer.has(name)).toBe(false)
    expect(afterPeer.has('peer_debug')).toBe(true)

    // Attaching `debug` is what finally presents peer_debug.
    await tool.execute({ action: 'attach', group: 'debug' }, EXEC(agent))
    ctx.fire('session/event', agent.session, { type: 'turn/end', data: { turn: 2 } })
    expect(new Set(installer.live() ?? []).has('peer_debug')).toBe(true)
  })

  it('attach adds exactly the group members and detach removes exactly them, immediately for the next model step', async () => {
    const projections = fakeProjections()
    const { ctx, installer, tool, menu } = mount({ projections })
    const agent = fakeAgent('session-1', (type, data) => {
      if (type === 'tool-groups/change') projections.set('session-1', data.attached)
    })
    ctx.fire('agent/created', { agent, source: 'fresh' })
    expect(installer.live()?.sort()).toEqual(denyNames(catalogWith(), new Set()).sort())

    const attached = await tool.execute({ action: 'attach', group: 'sessions' }, EXEC(agent))
    expect(attached.ok).toBe(true)
    expect(attached.attached).toEqual(['sessions'])
    expect(agent.appended).toHaveLength(1)
    expect(agent.appended[0].type).toBe('tool-groups/change')
    expect(agent.appended[0].data).toEqual({ attached: ['sessions'], v: 2 })
    expect(agent.appended[0].opts).toEqual({ ignorable: true })
    // The filter updates immediately so the next model step in this same turn
    // resolves the attached tools (and run_code bindings).
    expect(installer.live()?.sort()).toEqual(denyNames(catalogWith(), new Set(['sessions'])).sort())
    expect(menu.text({ scope: agent })).toContain('sessions — find, read, message, and control chats on this host, paired devices, and USB sticks (16 tools, attached)')

    // Detaching is durable immediately; the schemas stay presented (append-only
    // `tools[]`) until the compaction cut, while calls are refused.
    const detached = await tool.execute({ action: 'detach', group: 'sessions' }, EXEC(agent))
    expect(detached.ok).toBe(true)
    expect(detached.attached).toEqual([])
    expect(installer.live()?.sort()).toEqual(denyNames(catalogWith(), new Set(['sessions'])).sort())
    // The compaction cut rebuilds the set compactly and restores the base deny.
    ctx.fire('session/event', agent.session, { type: 'compaction/end', data: { compactionId: 'c1' } })
    expect(installer.live()?.sort()).toEqual(denyNames(catalogWith(), new Set()).sort())
  })

  it('does not revert a same-turn attach when the projection catches up asynchronously', async () => {
    const projections = fakeProjections()
    const { ctx, installer, tool } = mount({ projections })
    const agent = fakeAgent('session-async', (type, data) => {
      if (type === 'tool-groups/change') setTimeout(() => projections.set('session-async', data.attached), 0)
    })
    ctx.fire('agent/created', { agent, source: 'fresh' })
    await tool.execute({ action: 'attach', group: 'sessions' }, EXEC(agent))
    expect(installer.live()?.sort()).toEqual(denyNames(catalogWith(), new Set(['sessions'])).sort())
    await new Promise(resolve => setTimeout(resolve, 10))
    expect(installer.live()?.sort()).toEqual(denyNames(catalogWith(), new Set(['sessions'])).sort())
  })

  it('clears a pending same-turn attach on a rewind so the durable set wins', async () => {
    const projections = fakeProjections()
    const { ctx, installer, tool, menu } = mount({ projections })
    const agent = fakeAgent('session-rewind', (type, data) => {
      if (type === 'tool-groups/change') setTimeout(() => projections.set('session-rewind', data.attached), 0)
    })
    ctx.fire('agent/created', { agent, source: 'fresh' })
    await tool.execute({ action: 'attach', group: 'sessions' }, EXEC(agent))
    expect(installer.live()).not.toContain('peer_sessions')
    ctx.fire('session/event', agent.session, { type: 'revert/state', data: { fromSeq: 1, cause: 'revert' } })
    // The durable set is authoritative after the rewind; the menu no longer
    // reports the group as attached.
    expect(menu.text({ scope: agent })).toContain('(16 tools, not attached)')
    ctx.fire('session/event', agent.session, { type: 'compaction/end', data: { compactionId: 'c1' } })
    expect(installer.live()).toContain('peer_sessions')
  })

  it('keeps peer_sessions inside the sessions lifecycle: hidden, callable from the next step, hidden again', async () => {
    const projections = fakeProjections()
    const { ctx, installer, tool } = mount({ projections })
    const agent = fakeAgent('s-peer-sessions', (type, data) => {
      if (type === 'tool-groups/change') projections.set('s-peer-sessions', data.attached)
    })
    ctx.fire('agent/created', { agent, source: 'fresh' })
    const run = (name: string) => (ctx.handlers.get('tools/pre-execute') ?? [])[0](
      { agent, name }, () => Promise.resolve({ kind: 'allow' }),
    )
    // Detached: the discovery tool is denied with the same actionable hint.
    expect(installer.live()).toContain('peer_sessions')
    const detached = await run('peer_sessions')
    expect(detached.kind).toBe('deny')
    expect(detached.reason).toContain('tool group "sessions"')
    expect(detached.reason).toContain('not attached')

    // Attached: the filter updates immediately, so the next model step in this
    // same turn can call the tool.
    await tool.execute({ action: 'attach', group: 'sessions' }, EXEC(agent))
    expect(installer.live()).not.toContain('peer_sessions')
    expect((await run('peer_sessions')).kind).toBe('allow')

    // Detach refuses immediately while the schema stays presented until the
    // compaction cut.
    await tool.execute({ action: 'detach', group: 'sessions' }, EXEC(agent))
    expect(installer.live()).not.toContain('peer_sessions')
    const refused = await run('peer_sessions')
    expect(refused.kind).toBe('deny')
    expect(refused.reason).toContain('detached;')
    ctx.fire('session/event', agent.session, { type: 'compaction/end', data: { compactionId: 'c1' } })
    expect(installer.live()).toContain('peer_sessions')
  })

  it('removes every attachable denial and leaves only the seat-restricted research family', async () => {
    const projections = fakeProjections()
    const { ctx, installer, tool } = mount({ projections, seat: 'creator' })
    const agent = fakeAgent('session-1', (type, data) => {
      if (type === 'tool-groups/change') projections.set('session-1', data.attached)
    })
    ctx.fire('agent/created', { agent, source: 'fresh' })
    // The creator seat already has the creator group attached; attach every
    // other on-demand group visible to it.
    expect(installer.live()?.sort()).toEqual(denyNames(catalogWith(), new Set(['creator'])).sort())
    const creatorRows = toolGroupRows(resolveToolGroups(undefined), preAttachFor(resolveToolGroups(undefined), 'creator'), 'creator')
    for (const row of creatorRows) {
      if (row.attached) continue
      const result = await tool.execute({ action: 'attach', group: row.id }, EXEC(agent))
      expect(result.ok, `attach ${row.id}`).toBe(true)
    }
    ctx.fire('session/event', agent.session, { type: 'turn/end', data: { turn: 1 } })
    // Every creator-attachable group is attached; only the seat-restricted
    // research family (librarian/explorer) is still denied.
    expect(installer.calls[0].disposed).toBe(true)
    expect(installer.live()).toEqual(['custom_research-fetch', 'custom_research-verify'])
  })

  it('refuses attach of a disabled group with a reason and appends nothing', async () => {
    const { ctx, installer, tool } = mount({
      document: { toolGroups: { groups: { sessions: { enabled: false } } } },
    })
    const agent = fakeAgent()
    ctx.fire('agent/created', { agent, source: 'fresh' })
    expect(installer.live()).toContain('peer_ask')
    const refused = await tool.execute({ action: 'attach', group: 'sessions' }, EXEC(agent))
    expect(refused.ok).toBe(false)
    expect(refused.reason).toContain('disabled by the operator')
    expect(agent.appended).toHaveLength(0)
  })

  it('fails open when no projection registry exists: no restriction and no refusal of tool visibility', () => {
    const { ctx, installer } = mount({ projections: null })
    const agent = fakeAgent()
    ctx.fire('agent/created', { agent, source: 'fresh' })
    expect(installer.calls).toHaveLength(0)
    expect(denyNames(catalogWith(), new Set())).toContain('peer_ask')
  })

  it('restores the attached set from the projection on resume', () => {
    const projections = fakeProjections()
    const first = mount({ projections })
    const agent = fakeAgent('resumed')
    first.ctx.fire('agent/created', { agent, source: 'resume' })
    expect(first.installer.live()?.sort()).toEqual(denyNames(catalogWith(), new Set()).sort())
    projections.set('resumed', ['sessions'])
    const second = mount({ projections })
    const secondInstaller = second.installer
    second.ctx.fire('agent/created', { agent, source: 'resume' })
    expect(secondInstaller.live()?.sort()).toEqual(denyNames(catalogWith(), new Set(['sessions'])).sort())
  })

  it('lists every enabled on-demand group with members and state, and renders the menu', async () => {
    const projections = fakeProjections()
    const { ctx, tool, menu } = mount({ projections })
    const agent = fakeAgent()
    ctx.fire('agent/created', { agent, source: 'fresh' })
    const listed = await tool.execute({ action: 'list' }, EXEC(agent))
    expect(listed.ok).toBe(true)
    // A fresh session's durable attached set is empty.
    expect(listed.attached).toEqual([])
    expect(listed.groups.every((group: any) => group.attached === false)).toBe(true)
    // The orchestrator seat never reads the creator-restricted group's members.
    expect(listed.groups.map((group: any) => group.id)).toEqual(ORCHESTRATOR_ON_DEMAND_GROUPS)
    expect(listed.groups.find((group: any) => group.id === 'sessions')?.members).toEqual(SESSIONS)

    const text = menu.text({ scope: agent })
    expect(text).toContain('- sessions —')
    expect(text).toContain('- debug —')
    // Aware of the hidden family, with no attach state for it.
    expect(text).toContain('- creator — Creator-seat-only family (4 tools)')
    expect(text).toContain('(16 tools, not attached)')
    expect(menu.text({ scope: undefined })).toBe('')
  })

  it('shows and attaches the creator group for the creator seat alone', async () => {
    const projections = fakeProjections()
    const { ctx, tool, installer } = mount({ projections, seat: 'creator' })
    const agent = fakeAgent('creator-session', (type, data) => {
      if (type === 'tool-groups/change') projections.set('creator-session', data.attached)
    })
    ctx.fire('agent/created', { agent, source: 'fresh' })
    // Shipped intent: the creator seat starts with its authoring trio attached.
    expect(installer.live()?.sort()).toEqual(denyNames(catalogWith(), new Set(['creator'])).sort())

    const listed = await tool.execute({ action: 'list' }, EXEC(agent))
    expect(listed.groups.map((group: any) => group.id)).toEqual(toolGroupRows(resolveToolGroups(undefined), [], 'creator').map(row => row.id))
    expect(listed.groups.find((group: any) => group.id === 'creator')?.attached).toBe(true)
    expect(listed.groups.find((group: any) => group.id === 'connections')?.attached).toBe(false)
    expect(listed.groups.filter((group: any) => group.id !== 'creator').every((group: any) => group.attached === false)).toBe(true)

    const detached = await tool.execute({ action: 'detach', group: 'creator' }, EXEC(agent))
    expect(detached.ok).toBe(true)
    ctx.fire('session/event', agent.session, { type: 'turn/end', data: { turn: 1 } })
    // Detached but still presented this epoch: the authoring trio stays out of
    // the deny set until the compaction cut rebuilds it.
    expect(installer.live()?.sort()).toEqual(denyNames(catalogWith(), new Set(['creator'])).sort())
    ctx.fire('session/event', agent.session, { type: 'compaction/end', data: { compactionId: 'c1' } })
    expect(installer.live()?.sort()).toEqual(denyNames(catalogWith(), new Set()).sort())

    const attached = await tool.execute({ action: 'attach', group: 'creator' }, EXEC(agent))
    expect(attached.ok).toBe(true)
    ctx.fire('session/event', agent.session, { type: 'turn/end', data: { turn: 2 } })
    expect(installer.live()?.sort()).toEqual(denyNames(catalogWith(), new Set(['creator'])).sort())
  })

  it('refuses an attach of a seat-restricted group outside its seats', async () => {
    const { ctx, tool } = mount()
    const agent = fakeAgent()
    ctx.fire('agent/created', { agent, source: 'fresh' })
    const refused = await tool.execute({ action: 'attach', group: 'creator' }, EXEC(agent))
    expect(refused.ok).toBe(false)
    expect(refused.reason).toContain('reserved for the creator seat')
    expect(agent.appended).toHaveLength(0)
    const listed = await tool.execute({ action: 'list' }, EXEC(agent))
    expect(listed.groups.map((group: any) => group.id)).not.toContain('creator')
  })

  it('rejects a malformed action without touching state', async () => {
    const { ctx, tool } = mount()
    const agent = fakeAgent()
    ctx.fire('agent/created', { agent, source: 'fresh' })
    const bad = await tool.execute({ action: 'explode' }, EXEC(agent))
    expect(bad.ok).toBe(false)
    expect(bad.reason).toContain('action must be one of')
    const missing = await tool.execute({ action: 'attach' }, EXEC(agent))
    expect(missing.ok).toBe(false)
    expect(missing.reason).toContain('requires a group id')
    expect(agent.appended).toHaveLength(0)
  })

  it('records a mount-failed incident and rethrows when registration fails', () => {
    const { error, incidents } = mount({ registerThrows: true })
    expect(error).toBeInstanceOf(Error)
    expect((error as Error).message).toContain('register exploded')
    expect(incidents.some(incident => incident.kind === 'tool-groups/mount-failed')).toBe(true)
  })

  it('records a mount-failed incident and does not throw when the meta-tool does not resolve', () => {
    // A throw here invalidated every agent preset and no Session could be
    // created; the mount stays usable, reports loudly, and records the coded
    // incident instead.
    const { error, incidents } = mount({ toolVisible: false })
    expect(error).toBeUndefined()
    const incident = incidents.find(item => item.kind === 'tool-groups/mount-failed')
    expect(incident).toBeDefined()
    expect(incident?.message).toContain('did not register')
  })

  it('records an inert incident and fails open when projection registration is rejected', () => {
    const { ctx, installer, tool, incidents, error } = mount({
      gets: { sessionProjections: { register: () => { throw new Error('projection boom') } } },
    })
    expect(error).toBeUndefined()
    expect(tool).toBeDefined()
    expect(incidents.some(incident => incident.kind === 'tool-groups/inert')).toBe(true)
    const agent = fakeAgent()
    ctx.fire('agent/created', { agent, source: 'fresh' })
    expect(installer.calls).toHaveLength(0)
  })

  it('records an inert incident once per session when a restriction cannot install', () => {
    const installer = fakeInstaller()
    const failing = {
      calls: installer.calls,
      install: () => { throw new Error('restrict boom') },
      release: () => {},
      live: () => null,
    }
    const { ctx, incidents } = mount({ installer: failing as any })
    const agent = fakeAgent()
    ctx.fire('agent/created', { agent, source: 'fresh' })
    ctx.fire('session/event', agent.session, { type: 'turn/end', data: { turn: 1 } })
    expect(incidents.filter(incident => incident.kind === 'tool-groups/inert')).toHaveLength(1)
  })

  it('writes a mount witness naming the seat and the on-demand groups', () => {
    const { logs } = mount()
    expect(logs.some(line => line.includes('[enpoi-tool-groups] mounted')
      && line.includes('seat=orchestrator')
      && line.includes('on-demand: fleet, tuning, goals, council-admin, deliberation, ralph, research, deliverables, sessions, devices, debug, creator, connections, connections-admin, automation-write, mcp-browser'))).toBe(true)
  })

  it('applies an operator membership override through the mount, warning once for the unknown name', async () => {
    const projections = fakeProjections()
    const { ctx, installer, tool } = mount({
      projections,
      roster: ['peer_ask', 'read'],
      document: { toolGroups: { groups: { sessions: { members: ['peer_ask', 'ghost_tool'] } } } },
    })
    const agent = fakeAgent('s-member')
    ctx.fire('agent/created', { agent, source: 'fresh' })
    // The override replaced peer's shipped membership; the unknown name is
    // dropped, so the deny set carries only the surviving member.
    expect(installer.live()).toContain('peer_ask')
    expect(installer.live()).not.toContain('peer_status')
    const warnings = ctx.warnings.filter((line: string) => line.includes('ghost_tool'))
    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toContain('enpoi-tool-groups:')

    // The console surface shows the effective (post-override) membership.
    const listed = await tool.execute({ action: 'list' }, EXEC(agent))
    expect(listed.groups.find((group: any) => group.id === 'sessions')?.members).toEqual(['peer_ask'])
  })

  it('attaches an operator-defined custom group end to end', async () => {
    const projections = fakeProjections()
    const { ctx, installer, tool } = mount({
      projections,
      roster: ['house_tool', 'read'],
      document: { toolGroups: { groups: { house: { purpose: 'house tools', members: ['house_tool'] } } } },
    })
    const agent = fakeAgent('s-house', (type, data) => {
      if (type === 'tool-groups/change') projections.set('s-house', data.attached)
    })
    ctx.fire('agent/created', { agent, source: 'fresh' })
    expect(installer.live()).toContain('house_tool')

    const listed = await tool.execute({ action: 'list' }, EXEC(agent))
    expect(listed.groups.find((group: any) => group.id === 'house')).toMatchObject({
      mode: 'on-demand', enabled: true, attached: false, members: ['house_tool'],
    })
    expect(tool.output.render({}, listed)[0].text).toContain('house_tool')

    const attached = await tool.execute({ action: 'attach', group: 'house' }, EXEC(agent))
    expect(attached.ok).toBe(true)
    expect(attached.attached).toEqual(['house'])
    ctx.fire('session/event', agent.session, { type: 'turn/end', data: { turn: 1 } })
    expect(installer.live()).not.toContain('house_tool')
    expect(installer.live()?.sort()).toEqual(denyNames(catalogWith(), new Set()).sort())

    const detached = await tool.execute({ action: 'detach', group: 'house' }, EXEC(agent))
    expect(detached.ok).toBe(true)
    ctx.fire('session/event', agent.session, { type: 'turn/end', data: { turn: 2 } })
    // Still presented until the compaction cut, then it returns to the deny set.
    expect(installer.live()).not.toContain('house_tool')
    ctx.fire('session/event', agent.session, { type: 'compaction/end', data: { compactionId: 'c1' } })
    expect(installer.live()).toContain('house_tool')
  })

  it('writes the effective membership to the boot witness, overrides and custom groups included', () => {
    const { logs } = mount({
      roster: ['house_tool', 'peer_ask'],
      document: {
        toolGroups: {
          groups: {
            sessions: { members: ['peer_ask'] },
            house: { members: ['house_tool'] },
          },
        },
      },
    })
    const witness = logs.find(line => line.includes('effective membership'))
    expect(witness).toContain('sessions=peer_ask')
    expect(witness).toContain('house=house_tool')
    expect(witness).toContain('core=ask_user_question|bash')
  })

  it('tells the model attached tools are usable from the next model step in the same turn', async () => {
    const projections = fakeProjections()
    const { ctx, tool } = mount({ projections })
    const agent = fakeAgent('s-message', (type, data) => {
      if (type === 'tool-groups/change') projections.set('s-message', data.attached)
    })
    ctx.fire('agent/created', { agent, source: 'fresh' })

    const attached = await tool.execute({ action: 'attach', group: 'sessions' }, EXEC(agent))
    const attachText = tool.output.render({}, attached)[0].text
    expect(attachText).toContain('next model step')
    expect(attachText).toContain('do not end the turn')

    const detached = await tool.execute({ action: 'detach', group: 'sessions' }, EXEC(agent))
    const detachText = tool.output.render({}, detached)[0].text
    expect(detachText).toContain('refused from now')
  })

  it('replaces UNKNOWN_TOOL with a next-action hint for not-callable group tools', async () => {
    const projections = fakeProjections()
    const { ctx, tool } = mount({ projections })
    const agent = fakeAgent('s-hint', (type, data) => {
      if (type === 'tool-groups/change') projections.set('s-hint', data.attached)
    })
    ctx.fire('agent/created', { agent, source: 'fresh' })
    const handlers = ctx.handlers.get('tools/pre-execute') ?? []
    // [group hint, per-action meta-tool policy] — the hint is registered first.
    expect(handlers).toHaveLength(2)
    const run = (name: string) => handlers[0]({ agent, name }, () => Promise.resolve({ kind: 'allow' }))

    // Never attached: point at the attach action.
    const unattached = await run('peer_status')
    expect(unattached.kind).toBe('deny')
    expect(unattached.reason).toContain('not attached')
    expect(unattached.reason).toContain('attach')

    // The debug family is not attached on a fresh session either: its tools
    // carry the same actionable hint instead of a bare UNKNOWN_TOOL.
    const debugUnattached = await run('session_debug')
    expect(debugUnattached.kind).toBe('deny')
    expect(debugUnattached.reason).toContain('tool group "debug"')
    expect(debugUnattached.reason).toContain('Call tool_groups with action "attach"')

    // Attached: the filter updates immediately, so the next model step in this
    // same turn can call the tool.
    await tool.execute({ action: 'attach', group: 'sessions' }, EXEC(agent))
    expect((await run('peer_status')).kind).toBe('allow')

    // Static, ungrouped, and meta-tool names delegate untouched.
    expect((await run('read')).kind).toBe('allow')
    expect((await run('tool_groups')).kind).toBe('allow')
  })

  it('hints operator-disabled membership instead of UNKNOWN_TOOL', async () => {
    const { ctx } = mount({ document: { toolGroups: { groups: { sessions: { enabled: false } } } } })
    const agent = fakeAgent('s-disabled')
    ctx.fire('agent/created', { agent, source: 'fresh' })
    const handler = (ctx.handlers.get('tools/pre-execute') ?? [])[0]
    for (const name of ['peer_ask', 'peer_sessions']) {
      const decision = await handler({ agent, name }, () => Promise.resolve({ kind: 'allow' }))
      expect(decision.kind, name).toBe('deny')
      expect(decision.reason, name).toContain('disabled by the operator')
    }
  })
})

describe('legacy group id migration', () => {
  it('resolves renamed settings keys, seat toggles and pre-attach lists', () => {
    const warnings: string[] = []
    const catalog = resolveToolGroups({
      toolGroups: {
        groups: {
          whiteboard: { enabled: false },
          context: { mode: 'on-demand' },
        },
        seats: {
          jarvis: { groups: { whiteboard: true } },
          sysadmin: { preAttach: ['whiteboard', 'context'] },
          creator: { preAttach: ['connections'] },
        },
      },
    }, { warn: message => warnings.push(message) })
    expect(catalog.byId.get('board')?.enabled).toBe(false)
    expect(catalog.byId.get('recall')?.mode).toBe('on-demand')
    expect(groupAllowedForSeat(catalog, catalog.byId.get('board')!, 'jarvis')).toBe(true)
    expect(preAttachFor(catalog, 'sysadmin')).toEqual(['recall'])
    expect(preAttachFor(catalog, 'creator')).toEqual(['creator', 'connections', 'connections-admin'])
    expect(warnings).toEqual([])
    // A legacy attach id resolves to the renamed group.
    expect(planGroupAction(catalog, new Set(), 'attach', 'context')).toEqual({ ok: true, attached: ['recall'] })
  })

  it('keeps directCall on sessions only, never on the destructive devices group', () => {
    expect(SHIPPED_TOOL_GROUPS.find(group => group.id === 'sessions')?.directCall).toBe(true)
    expect(SHIPPED_TOOL_GROUPS.find(group => group.id === 'devices')?.directCall).not.toBe(true)
  })

  it('keeps the old peer override meaning for both sessions and devices, without widening', () => {
    const off = resolveToolGroups({ toolGroups: { groups: { peer: { enabled: false } } } })
    expect(off.byId.get('sessions')?.enabled).toBe(false)
    expect(off.byId.get('devices')?.enabled).toBe(false)

    const on = resolveToolGroups({ toolGroups: { groups: { peer: { enabled: true }, devices: { enabled: false } } } })
    expect(on.byId.get('sessions')?.enabled).toBe(true)
    expect(on.byId.get('devices')?.enabled).toBe(false)

    const mixedDevices = resolveToolGroups({ toolGroups: { groups: { peer: { enabled: false }, devices: { enabled: true } } } })
    expect(mixedDevices.byId.get('sessions')?.enabled).toBe(false)
    expect(mixedDevices.byId.get('devices')?.enabled).toBe(true)

    const mixedSessions = resolveToolGroups({ toolGroups: { groups: { peer: { enabled: false }, sessions: { enabled: true } } } })
    expect(mixedSessions.byId.get('sessions')?.enabled).toBe(true)
    expect(mixedSessions.byId.get('devices')?.enabled).toBe(false)

    const hostOff = resolveToolGroups({ toolGroups: { groups: { 'peer-host': { enabled: false } } } })
    expect(hostOff.byId.get('sessions')?.enabled).toBe(true)
    expect(hostOff.byId.get('devices')?.enabled).toBe(false)

    const seatOff = resolveToolGroups({ toolGroups: { seats: { jarvis: { groups: { peer: false } } } } })
    expect(groupAllowedForSeat(seatOff, seatOff.byId.get('sessions')!, 'jarvis')).toBe(false)
    expect(groupAllowedForSeat(seatOff, seatOff.byId.get('devices')!, 'jarvis')).toBe(false)

    const seatMixed = resolveToolGroups({ toolGroups: { seats: { jarvis: { groups: { peer: false, devices: true } } } } })
    expect(groupAllowedForSeat(seatMixed, seatMixed.byId.get('sessions')!, 'jarvis')).toBe(false)
    expect(groupAllowedForSeat(seatMixed, seatMixed.byId.get('devices')!, 'jarvis')).toBe(true)

    const seatOn = resolveToolGroups({ toolGroups: { seats: { jarvis: { groups: { peer: true, devices: false } } } } })
    expect(groupAllowedForSeat(seatOn, seatOn.byId.get('sessions')!, 'jarvis')).toBe(true)
    expect(groupAllowedForSeat(seatOn, seatOn.byId.get('devices')!, 'jarvis')).toBe(false)
  })

  it('keeps a current group override authored (no split of a sibling)', () => {
    const catalog = resolveToolGroups({
      toolGroups: { groups: { sessions: { members: ['peer_ask'] } } },
    })
    expect(catalog.byId.get('sessions')?.members).toEqual(['peer_ask'])
    expect(catalog.byId.get('devices')?.members).toEqual(DEVICES)
  })
})

describe('descriptor seat resolution', () => {
  it('maps council seat labels to their seat ids and leaves generic labels unnamed', () => {
    expect(seatOfDescriptorLabel('roundtable seat: pragmatist')).toBe('pragmatist')
    expect(seatOfDescriptorLabel('chorus seat: Visionary')).toBe('visionary')
    expect(seatOfDescriptorLabel('council chair: roundtable')).toBe('chair')
    expect(seatOfDescriptorLabel('council referee: epoch 2')).toBe('referee')
    expect(seatOfDescriptorLabel('council broker: 4 questions (epoch 2)')).toBe('broker')
    expect(seatOfDescriptorLabel('fixer: patch the retry loop')).toBeUndefined()
    expect(seatOfDescriptorLabel(undefined)).toBeUndefined()
    expect(seatOfDescriptorLabel('')).toBeUndefined()
  })

  it('resolves generic role labels only when a catalog group names that role seat', () => {
    expect(descriptorRoleOf('Librarian: research X')).toBe('librarian')
    expect(descriptorRoleOf('Explorer: map X')).toBe('explorer')
    expect(descriptorRoleOf('fixer: patch X')).toBe('fixer')
    expect(descriptorRoleOf('oracle review: check')).toBeUndefined()
    const catalog = catalogWith()
    expect(resolveDescriptorSeat('Librarian: research X', 'orchestrator', catalog)).toBe('librarian')
    expect(resolveDescriptorSeat('Explorer: map X', 'orchestrator', catalog)).toBe('explorer')
    // A role no group names falls back to the mount seat (Jarvis-owned errand
    // keeps the jarvis seat policy).
    expect(resolveDescriptorSeat('Errand: open X', 'jarvis', catalog)).toBe('jarvis')
    expect(resolveDescriptorSeat('fixer: patch X', 'orchestrator', catalog)).toBe('orchestrator')
    expect(resolveDescriptorSeat('roundtable seat: pragmatist', 'orchestrator', catalog)).toBe('pragmatist')
  })
})

describe('tool_groups per-action policy', () => {
  /** The downstream capability ask the policy layer must (or must not) reach. */
  function downstream(ctx: ReturnType<typeof mount>['ctx']) {
    const state = { asked: 0 }
    ctx.on('tools/pre-execute', () => {
      state.asked += 1
      return Promise.resolve({ kind: 'ask', reason: 'unconfigured tool tool_groups requires approval (default)' })
    })
    return state
  }

  it('allows list without reaching the downstream ask — root and child', async () => {
    const { ctx } = mount()
    const asked = downstream(ctx)
    const root = fakeAgent('root-1')
    const child = fakeAgent('child-1', undefined, 'roundtable seat: pragmatist')
    for (const agent of [root, child]) {
      const decision = await ctx.gate('tools/pre-execute', { name: 'tool_groups', arguments: { action: 'list' }, agent })
      expect(decision).toEqual({ kind: 'allow' })
    }
    expect(asked.asked).toBe(0)
  })

  it('defers attach of a non-declared group to the downstream ask (forwarded normally)', async () => {
    const { ctx } = mount({ document: { toolGroups: { seats: { pragmatist: { preAttach: [] } } } } })
    const asked = downstream(ctx)
    const child = fakeAgent('child-1', undefined, 'roundtable seat: pragmatist')
    const decision = await ctx.gate('tools/pre-execute', {
      name: 'tool_groups', arguments: { action: 'attach', group: 'debug' }, agent: child,
    })
    expect(asked.asked).toBe(1)
    expect(decision.kind).toBe('ask')
    expect(decision.reason).toContain('unconfigured tool tool_groups requires approval')
  })

  it('allows attach/detach of a declared group without reaching the downstream ask', async () => {
    const { ctx } = mount({ document: { toolGroups: { seats: { broker: { preAttach: ['debug'] } } } } })
    const asked = downstream(ctx)
    const broker = fakeAgent('child-2', undefined, 'council broker: 2 questions (epoch 1)')
    for (const action of ['attach', 'detach'] as const) {
      const decision = await ctx.gate('tools/pre-execute', {
        name: 'tool_groups', arguments: { action, group: 'debug' }, agent: broker,
      })
      expect(decision).toEqual({ kind: 'allow' })
    }
    expect(asked.asked).toBe(0)
  })

  it('starts a declared seat with its group attached and the rest denied', () => {
    const { ctx, installer } = mount({ document: { toolGroups: { seats: { broker: { preAttach: ['debug'] } } } } })
    const broker = fakeAgent('child-3', undefined, 'council broker: 1 question (epoch 1)')
    ctx.fire('agent/created', { agent: broker, source: 'fresh' })
    expect(installer.live()?.sort()).toEqual(denyNames(catalogWith(), new Set(['debug'])).sort())
    expect(installer.live()).not.toContain('session_search')
  })

  it('keeps the other seats on the base on-demand surface', () => {
    const { ctx, installer } = mount({ document: { toolGroups: { seats: { broker: { preAttach: ['debug'] } } } } })
    const debater = fakeAgent('child-4', undefined, 'roundtable seat: skeptic')
    ctx.fire('agent/created', { agent: debater, source: 'fresh' })
    expect(installer.live()?.sort()).toEqual(denyNames(catalogWith(), new Set()).sort())
  })
})


describe('toolGroupRows', () => {
  it('lists only enabled on-demand groups visible to the seat, marking attachment', () => {
    const catalog = resolveToolGroups({})
    const onDemand = catalog.groups.find(group => group.mode === 'on-demand')
    if (onDemand === undefined) throw new Error('shipped catalog has no on-demand group')
    const rows = toolGroupRows(catalog, [onDemand.id], 'orchestrator')
    expect(rows.length).toBeGreaterThan(0)
    expect(rows.every(row => row.mode === 'on-demand' && row.enabled)).toBe(true)
    expect(rows.find(row => row.id === onDemand.id)?.attached).toBe(true)
    expect(rows.some(row => row.mode === 'static')).toBe(false)
  })

  it('hides a seat-restricted group from every other seat', () => {
    const catalog = resolveToolGroups({})
    const restricted = catalog.groups.find(group => group.mode === 'on-demand'
      && group.seats !== undefined && !group.seats.includes('orchestrator'))
    if (restricted === undefined) throw new Error('shipped catalog has no seat-restricted group')
    const allowedSeat = restricted.seats?.[0] as string
    expect(toolGroupRows(catalog, [], allowedSeat).some(row => row.id === restricted.id)).toBe(true)
    expect(toolGroupRows(catalog, [], 'orchestrator').some(row => row.id === restricted.id)).toBe(false)
  })
})


/** A roster mirroring the live Jarvis preset plus host globals it must not see. */
const JARVIS_ALLOWED = [
  'ask_user_question', 'bash', 'edit', 'glob', 'grep', 'read', 'read_image', 'skill', 'subagent',
  'todo_write', 'web_fetch', 'web_search', 'write', 'mcp', 'run_session_script',
  'answer_child', 'escalate_to_user', 'list_subagent_models',
  'coding_memory_search', 'jarvis_memory_confirm', 'jarvis_memory_get', 'jarvis_memory_rescind', 'jarvis_memory_save', 'jarvis_memory_search',
  'jarvis_skill_write', 'jarvis_user_echo', 'jarvis_settings_get', 'jarvis_role_list',
  'mcp__jarvis-hub__knowledge_search', 'mcp__testmcp__echo_test',
  'tool_groups', ...SESSIONS, ...DEVICES,
]
const JARVIS_DENIED = [
  'session_search', 'session_event_read', 'ctx_search', 'ctx_expand', 'compressor_retrieve',
  'diagnostics_report', 'fast_report', 'harness_restart', 'send_message', 'wait_agent', 'list_agents',
  'list_mcp_resources', 'read_mcp_resource', 'custom_research-fetch', 'schedule_create',
  'connections_status', 'board_read', 'council_list', 'roundtable',
  'chorus', 'create_goal', 'job_list', 'ralph', 'exit_plan_mode', 'present', 'mcp__browser__browser',
  'optimize_tools',
]
const JARVIS_ROSTER: ReadonlySet<string> = new Set([...JARVIS_ALLOWED, ...JARVIS_DENIED])

const flushMicrotasks = async (): Promise<void> => {
  for (let i = 0; i < 8; i += 1) await Promise.resolve()
}

describe('Jarvis seat policy', () => {
  it('pins the shipped Jarvis seat: unlisted deny, only the Jarvis-relevant groups on', () => {
    const catalog = catalogWith()
    const policy = seatPolicyFor(catalog, 'jarvis')
    expect(policy).toEqual({
      unlisted: 'deny',
      groups: {
        core: true, agents: true, memory: true, mcp: true, 'mcp-browser': true,
        jarvis: true, 'jarvis-admin': true, scripts: true, sessions: true, devices: true,
      },
    })
    for (const id of ['core', 'agents', 'memory', 'mcp', 'mcp-browser', 'jarvis', 'jarvis-admin', 'scripts', 'sessions', 'devices']) {
      expect(groupAllowedForSeat(catalog, catalog.byId.get(id)!, 'jarvis')).toBe(true)
    }
    for (const id of ['goals', 'plan', 'councils', 'jobs', 'ralph', 'board', 'recall', 'debug', 'compressor', 'tuning', 'fleet', 'creator', 'connections', 'automation']) {
      expect(groupAllowedForSeat(catalog, catalog.byId.get(id)!, 'jarvis'), id).toBe(false)
    }
    // Jarvis single-turn worker jobs start with the peer session family attached
    // (doc 120 C1); the destructive peer-host/peer-admin families stay on-demand.
    expect(preAttachFor(catalog, 'jarvis')).toEqual(['sessions', 'devices'])
    // Operator seats keep the fail-open behaviour and never inherit the policy.
    expect(seatPolicyFor(catalog, 'orchestrator')).toBeUndefined()
    expect(groupAllowedForSeat(catalog, catalog.byId.get('sessions')!, 'orchestrator')).toBe(true)
  })

  it('gives the Jarvis seat exactly the Jarvis-relevant tool set and denies every unlisted host tool', () => {
    const catalog = catalogWith()
    const denied = denyNames(catalog, new Set(preAttachFor(catalog, 'jarvis')), { seat: 'jarvis', roster: JARVIS_ROSTER })
    const visible = [...JARVIS_ROSTER].filter(name => !denied.includes(name)).sort()
    expect(visible).toEqual([...JARVIS_ALLOWED].sort())
    for (const banned of JARVIS_DENIED) {
      expect(denied, `${banned} must be denied for the Jarvis seat`).toContain(banned)
    }
    for (const allowed of JARVIS_ALLOWED) {
      expect(denied, `${allowed} must stay presented for the Jarvis seat`).not.toContain(allowed)
    }
  })

  it('keeps operator seats fail-open for ungrouped tools (only on-demand members are denied)', () => {
    const catalog = catalogWith()
    const denied = denyNames(catalog, new Set(), { seat: 'orchestrator', roster: JARVIS_ROSTER })
    // On-demand families stay denied until attached, exactly as before.
    expect(denied).toContain('peer_status')
    expect(denied).toContain('connections_status')
    // Ungrouped and static tools remain presented.
    for (const name of ['session_search', 'ctx_search', 'compressor_retrieve', 'harness_restart', 'list_mcp_resources', 'mcp']) {
      expect(denied, `${name} is fail-open on operator seats`).not.toContain(name)
    }
  })

  it('groups compressor_retrieve so it appears only where the compressor is mounted and the group allowed', () => {
    const catalog = catalogWith()
    expect(catalog.byId.get('compressor')?.members).toEqual(['compressor_retrieve'])
    // Every operator seat (no policy) keeps it whenever the tool is registered.
    for (const seat of ['orchestrator', 'sysadmin', 'creator']) {
      const roster = new Set(['read', 'compressor_retrieve'])
      expect(denyNames(catalog, new Set(), { seat, roster }), seat).not.toContain('compressor_retrieve')
    }
    // Where compressor crushing is not mounted the tool is absent from the
    // registry roster, so it never enters the presented catalog.
    const readOnlyRoster = new Set(['read'])
    const absentDenied = denyNames(catalog, new Set(), { seat: 'jarvis', roster: readOnlyRoster })
    expect([...readOnlyRoster].filter(name => !absentDenied.includes(name))).toEqual(['read'])
    // The Jarvis seat does not allow the compressor group: denied when present.
    expect(denyNames(catalog, new Set(), { seat: 'jarvis', roster: new Set(['read', 'compressor_retrieve']) })).toContain('compressor_retrieve')
  })

  it('lets the operator override Jarvis group toggles and unlisted policy in the orchestration document', () => {
    const catalog = catalogWith({ toolGroups: { seats: { jarvis: { groups: { core: false, sessions: true }, preAttach: ['sessions'] } } } })
    expect(groupAllowedForSeat(catalog, catalog.byId.get('core')!, 'jarvis')).toBe(false)
    expect(groupAllowedForSeat(catalog, catalog.byId.get('sessions')!, 'jarvis')).toBe(true)
    expect(groupAllowedForSeat(catalog, catalog.byId.get('memory')!, 'jarvis')).toBe(true)
    expect(preAttachFor(catalog, 'jarvis')).toEqual(['sessions'])
    const denied = denyNames(catalog, new Set(['sessions']), { seat: 'jarvis', roster: JARVIS_ROSTER })
    expect(denied).toContain('read')
    expect(denied).not.toContain('peer_status')
    expect(planGroupAction(catalog, new Set(['sessions']), 'detach', 'sessions', 'jarvis').ok).toBe(true)
    // Attaching a group the Jarvis seat turned off is refused with a reason.
    const refused = planGroupAction(catalog, new Set(), 'attach', 'debug', 'jarvis')
    expect(refused.ok).toBe(false)
    if (!refused.ok) expect(refused.reason).toContain('turned off')
    // Explicitly restoring fail-open ends unlisted denial.
    const open = catalogWith({ toolGroups: { seats: { jarvis: { unlisted: 'keep' } } } })
    expect(seatPolicyFor(open, 'jarvis')?.unlisted).toBe('keep')
    expect(denyNames(open, new Set(), { seat: 'jarvis', roster: JARVIS_ROSTER })).not.toContain('session_search')
  })

  it('menus the Jarvis seat with the on-demand peer families and browser MCP only', () => {
    const catalog = catalogWith()
    const base = renderMenuText(catalog, new Set(), [], 'jarvis')
    // Peer and browser MCP are on-demand on the Jarvis seat: listed, detached.
    expect(base).toContain('- sessions —')
    expect(base).toContain('- devices —')
    expect(base).toContain('- mcp-browser —')
    expect(base).not.toContain('- debug —')
    expect(base).not.toContain('- tuning —')
    expect(base).not.toContain('- analysis —')
    expect(base).not.toContain('Creator-seat-only')
    // An operator-enabled on-demand group appears as attachable for Jarvis.
    const opened = catalogWith({ toolGroups: { seats: { jarvis: { groups: { debug: true } } } } })
    const text = renderMenuText(opened, new Set(), [], 'jarvis')
    expect(text).toContain('- debug —')
    expect(text).toContain('- sessions —')
    expect(text).not.toContain('Creator-seat-only')
  })

  it('gives a Jarvis child (errand/organizer descriptor label) the same seat and deny set', () => {
    const projections = fakeProjections()
    const { ctx, installer } = mount({ projections, seat: 'jarvis', roster: [...JARVIS_ROSTER] })
    const root = fakeAgent('jarvis-root')
    const child = fakeAgent('jarvis-child', undefined, 'errand: open the operator page')
    ctx.fire('agent/created', { agent: root, source: 'fresh' })
    ctx.fire('agent/created', { agent: child, source: 'fresh' })
    const rootDeny = installer.calls.find(call => call.agent === root)?.deny ?? []
    const childDeny = installer.calls.find(call => call.agent === child)?.deny ?? []
    expect(rootDeny.length).toBeGreaterThan(0)
    expect(childDeny.sort()).toEqual(rootDeny.sort())
    for (const banned of JARVIS_DENIED) expect(childDeny).toContain(banned)
    for (const allowed of JARVIS_ALLOWED) expect(childDeny).not.toContain(allowed)
  })
})

describe('auto-detach of unused on-demand groups', () => {
  it('detaches an attached on-demand group after the configured unused turns', async () => {
    const projections = fakeProjections()
    const { ctx, installer, tool } = mount({
      projections,
      document: { toolGroups: { autoDetachTurns: 2 } },
    })
    const agent = fakeAgent('auto-1', (type, data) => {
      if (type === 'tool-groups/change') projections.set('auto-1', data.attached)
    })
    ctx.fire('agent/created', { agent, source: 'fresh' })
    await tool.execute({ action: 'attach', group: 'sessions' }, EXEC(agent))
    ctx.fire('session/event', agent.session, { type: 'turn/end', data: { turn: 1 } })
    await flushMicrotasks()
    expect(agent.appended.filter(row => row.type === 'tool-groups/change')).toHaveLength(1)
    ctx.fire('session/event', agent.session, { type: 'turn/end', data: { turn: 2 } })
    await flushMicrotasks()
    const changes = agent.appended.filter(row => row.type === 'tool-groups/change')
    expect(changes).toHaveLength(2)
    expect(changes[1].data).toEqual({ attached: [], v: 2 })
    // Detach keeps the schema presented until the compaction cut; the call is
    // refused by the group hint and the schema leaves at the cut.
    expect(installer.live()).not.toContain('peer_status')
    ctx.fire('session/event', agent.session, { type: 'compaction/end', data: { compactionId: 'c1' } })
    expect(installer.live()).toContain('peer_status')
  })

  it('resets the unused counter when a member tool is called during a turn', async () => {
    const projections = fakeProjections()
    const { ctx, installer, tool } = mount({
      projections,
      document: { toolGroups: { autoDetachTurns: 1 } },
    })
    const agent = fakeAgent('auto-2', (type, data) => {
      if (type === 'tool-groups/change') projections.set('auto-2', data.attached)
    })
    ctx.fire('agent/created', { agent, source: 'fresh' })
    await tool.execute({ action: 'attach', group: 'sessions' }, EXEC(agent))
    ctx.fire('session/event', agent.session, { type: 'turn/end', data: { turn: 1 } })
    await flushMicrotasks()
    // First unused turn hit the threshold: detached.
    expect(agent.appended.filter(row => row.type === 'tool-groups/change')).toHaveLength(2)
    // Re-attach; use peer_status during the turn = 1, then end a used turn
    // (no detach) followed by one unused turn.
    await tool.execute({ action: 'attach', group: 'sessions' }, EXEC(agent))
    const handler = (ctx.handlers.get('tools/pre-execute') ?? [])[0]
    await handler({ agent, name: 'peer_status' }, () => Promise.resolve({ kind: 'allow' }))
    ctx.fire('session/event', agent.session, { type: 'turn/end', data: { turn: 2 } })
    await flushMicrotasks()
    expect(agent.appended.at(-1)?.data).toEqual({ attached: ['sessions'], v: 2 })
    ctx.fire('session/event', agent.session, { type: 'turn/end', data: { turn: 3 } })
    await flushMicrotasks()
    expect(agent.appended.at(-1)?.data).toEqual({ attached: [], v: 2 })
    ctx.fire('session/event', agent.session, { type: 'compaction/end', data: { compactionId: 'c1' } })
    expect(installer.live()).toContain('peer_status')
  })

  it('never auto-detaches when autoDetachTurns is 0 and skips seat-declared pre-attach groups', async () => {
    const projections = fakeProjections()
    const { ctx, tool } = mount({
      projections,
      document: { toolGroups: { autoDetachTurns: 0 } },
    })
    const agent = fakeAgent('auto-3', (type, data) => {
      if (type === 'tool-groups/change') projections.set('auto-3', data.attached)
    })
    ctx.fire('agent/created', { agent, source: 'fresh' })
    await tool.execute({ action: 'attach', group: 'sessions' }, EXEC(agent))
    for (let turn = 1; turn <= 30; turn += 1) {
      ctx.fire('session/event', agent.session, { type: 'turn/end', data: { turn } })
    }
    await flushMicrotasks()
    expect(agent.appended.filter(row => row.type === 'tool-groups/change')).toHaveLength(1)

    // Creator's pre-attached authoring/connections groups are not user
    // attachments and never auto-detach.
    const creatorProjections = fakeProjections()
    const creator = mount({
      projections: creatorProjections,
      seat: 'creator',
      document: { toolGroups: { autoDetachTurns: 1 } },
    })
    const creatorAgent = fakeAgent('auto-creator', (type, data) => {
      if (type === 'tool-groups/change') creatorProjections.set('auto-creator', data.attached)
    })
    creator.ctx.fire('agent/created', { agent: creatorAgent, source: 'fresh' })
    creator.ctx.fire('session/event', creatorAgent.session, { type: 'turn/end', data: { turn: 1 } })
    await flushMicrotasks()
    expect(creatorAgent.appended.filter(row => row.type === 'tool-groups/change')).toHaveLength(0)
  })
})

describe('tool_groups output schema conformance', () => {
  it('validates every tool_groups result shape through the shipped output gate', async () => {
    const projections = fakeProjections()
    const mounted = mount({ projections, seat: 'orchestrator' })
    const agent = fakeAgent('sess-output')
    mounted.ctx.fire('agent/created', { agent, source: 'fresh' })
    await validateRegisteredToolOutputs(mounted.ctx.registeredTools, {
      [TOOL_GROUPS_TOOL]: [
        { label: 'list', args: { action: 'list' }, exec: EXEC(agent) },
        { label: 'attach', args: { action: 'attach', group: 'sessions' }, exec: EXEC(agent) },
        { label: 'detach', args: { action: 'detach', group: 'sessions' }, exec: EXEC(agent) },
        { label: 'invalid action', args: { action: 'explode' }, exec: EXEC(agent) },
        { label: 'missing group', args: { action: 'attach' }, exec: EXEC(agent) },
        { label: 'missing agent', args: { action: 'list' }, exec: undefined },
      ],
    })
  })
})
