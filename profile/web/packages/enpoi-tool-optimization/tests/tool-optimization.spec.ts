/**
 * Tool optimization (W99): bounded, fold-triggered, session-local tool-surface
 * planning. Exercises triggers (after-fold / next-turn, root only), strict plan
 * validation/refusals, session-skill visibility across children, the
 * `optimize_tools` / `run_session_script` tools, MCP seams, and fail-open.
 */
import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { apply, OPTIMIZE_TOOLS_TOOL, RUN_SESSION_SCRIPT_TOOL, type ToolOptimizationSeams } from '../src/index.ts'
import { resolveToolGroups } from '../../enpoi-tool-groups/src/catalog.js'
import { createLlmPlanner, type PlannerInput } from '../src/prompt.ts'
import { readToolOptimizationSettings } from '../src/plan.ts'

interface FakeEvent {
  type: string
  seq: number
  data: unknown
  ignorable?: boolean
}

function fakeSession(
  id: string,
  header: Record<string, unknown> = {},
  events: FakeEvent[] = [],
): any {
  const log = [...events]
  const session: any = {
    id,
    header: { id, ...header },
    events: log,
    get seq() { return log.length },
    eventAt: (seq: number) => log[seq],
    snapshotEvents: () => [...log],
    ownEvents: () => [...log],
    surface: { nodes: [] },
    append(type: string, data: unknown, options?: { ignorable?: true; surfaceOp?: string }) {
      const event = { type, seq: log.length, data, ...(options?.ignorable === true ? { ignorable: true } : {}) }
      log.push(event)
      return event
    },
  }
  return session
}

function fakeAgent(session: any, options: Record<string, unknown> = {}): any {
  return {
    id: session.id,
    session,
    ctx: { tools: { restrict: () => () => {} } },
    model: { current: () => ({ provider: 'main', model: 'main-model' }) },
    options: { provider: 'main', model: 'main-model' },
    ...options,
  }
}

interface FakeToolDefinition {
  name: string
  execute: (args: unknown, exec?: unknown) => Promise<any>
  description?: string
  parameters?: unknown
}

function createFakeCtx() {
  const gets: Record<string, unknown> = {}
  const handlers = new Map<string, Array<(...args: any[]) => any>>()
  const lines: string[] = []
  const scheduled: Array<() => void> = []
  const registeredTools = new Map<string, FakeToolDefinition>()
  const diagnostics: Array<{ kind?: string; message?: string }> = []
  const ctx: any = {
    get: (name: string) => gets[name],
    provide: (name: string, value: unknown) => { gets[name] = value; return () => {} },
    logger: { warn: (line: string) => lines.push(line), error: (line: string) => lines.push(line) },
    on(name: string, handler: (...args: any[]) => any) {
      const list = handlers.get(name) ?? []
      list.push(handler)
      handlers.set(name, list)
      return () => {}
    },
    fire(name: string, ...args: any[]) {
      for (const handler of [...(handlers.get(name) ?? [])]) handler(...args)
    },
    async gate(name: string, payload: any) {
      const list = [...(handlers.get(name) ?? [])]
      let index = 0
      const step = async (): Promise<any> => {
        const handler = list[index]
        index += 1
        return handler === undefined ? { kind: 'allow' } : await handler(payload, step)
      }
      return await step()
    },
    inject: undefined,
    gets,
    lines,
    scheduled,
    registeredTools,
    diagnostics,
  }
  ctx[Context.root] = ctx
  return ctx
}

function installToolGroupHandler(
  ctx: any,
  seat: string,
  attachedRef: { attached: string[] },
  calls: Array<{ attach?: readonly string[]; detach?: readonly string[] }>,
) {
  const registry = ((globalThis as Record<symbol, unknown>)[Symbol.for('dsh.enpoi.toolGroupControl')]
    ??= new WeakMap<object, Map<string, unknown>>()) as WeakMap<object, Map<string, unknown>>
  let map = registry.get(ctx)
  if (map === undefined) {
    map = new Map()
    registry.set(ctx, map)
  }
  map.set(seat, async (_agent: unknown, selection: { attach?: readonly string[]; detach?: readonly string[] }) => {
    calls.push({ ...selection })
    const next = new Set(attachedRef.attached)
    for (const id of selection.attach ?? []) next.add(id)
    for (const id of selection.detach ?? []) next.delete(id)
    attachedRef.attached = [...next]
    return { attached: [...next] }
  })
}

interface MountOptions {
  document?: Record<string, unknown>
  planner?: (input: PlannerInput, route: { provider: string; model: string }) => Promise<unknown>
  globalSkills?: readonly { name: string; description: string }[]
  mcpRows?: { id: string; state: string; mode: string; enabled: boolean; toolCount: number }[]
  permissionPreset?: () => string
  schedule?: (task: () => void) => void
  beforeApply?: (ctx: any, agent: any) => void
}

async function mount(options: MountOptions = {}) {
  const ctx = createFakeCtx()
  let document: Record<string, unknown> = options.document ?? {}
  // These suites exercise the background mode unless a test names its trigger.
  document['toolOptimization'] = { trigger: 'after-fold', ...document['toolOptimization'] as Record<string, unknown> | undefined }
  const projectionsState = new Map<string, string[] | null>()
  const scheduledTasks: Array<() => void> = []
  const skillState = { provider: undefined as any, invalidations: 0 }
  const registeredProviders: any[] = []
  const toolsExecuteCalls: any[] = []
  const tools = {
    register(definition: FakeToolDefinition) {
      ctx.registeredTools.set(definition.name, definition)
      return () => {}
    },
    schemas(_scope?: unknown) {
      return [...ctx.registeredTools.values()].map(definition => ({ name: definition.name, description: definition.description ?? '' }))
    },
    definitions() {
      return [...ctx.registeredTools.values()]
    },
    get(name: string) {
      return ctx.registeredTools.get(name)
    },
    async execute(input: any) {
      toolsExecuteCalls.push(input)
      return {
        results: [{
          result: {
            isError: false,
            content: [{ type: 'text', text: `ran ${input.calls[0].name}` }],
          },
        }],
      }
    },
  }
  const calls: Array<{ attach?: readonly string[]; detach?: readonly string[] }> = []
  const attachedRef = { attached: [] as string[] }
  const mcpCalls: Array<{ op: string; id: string }> = []
  const mcpRows = options.mcpRows ?? []
  const settings = {
    get: (ns: string) => ns === 'enpoi-orchestration' ? document : undefined,
  }
  const skills = {
    registerProvider(create: (control: { invalidate: () => void }) => unknown) {
      const provider = create({ invalidate: () => { skillState.invalidations += 1 } })
      skillState.provider = provider
      registeredProviders.push(provider)
      return () => {}
    },
    async list() {
      return options.globalSkills ?? []
    },
  }
  const mcpMounts = {
    list: () => mcpRows,
    mount: async (_session: unknown, id: string) => {
      mcpCalls.push({ op: 'mount', id })
      const row = mcpRows.find(candidate => candidate.id === id)
      if (row !== undefined) row.state = 'mounted'
      return { ok: true, reason: '' }
    },
    unmount: async (_session: unknown, id: string) => {
      mcpCalls.push({ op: 'unmount', id })
      const row = mcpRows.find(candidate => candidate.id === id)
      if (row !== undefined) row.state = 'available'
      return { ok: true, reason: '' }
    },
  }
  const agents = new Map<string, any>()
  const agentsService = {
    get: (id: string) => agents.get(id),
    list: () => [...agents.values()],
  }
  const sessionsMap = new Map<string, any>()
  const sessionsService = {
    get: (id: string) => sessionsMap.get(id),
  }
  const projections = {
    stateOf: (_session: any, key: string) => {
      if (key !== 'toolGroups') return undefined
      const id = _session?.id
      const attached = projectionsState.has(id) ? projectionsState.get(id) : attachedRef.attached
      return { attached }
    },
  }
  ctx.gets['tools'] = tools
  ctx.gets['settings'] = settings
  ctx.gets['skills'] = skills
  ctx.gets['mcpMounts'] = mcpMounts
  ctx.gets['agents'] = agentsService
  ctx.gets['sessions'] = sessionsService
  ctx.gets['sessionProjections'] = projections
  ctx.gets['diagnostics'] = { report: (request: { kind?: string; message?: string }) => { ctx.diagnostics.push(request) } }
  if (options.permissionPreset !== undefined) {
    ctx.gets['permissionPresets'] = { current: options.permissionPreset }
  }
  const plannerCalls: Array<{ input: PlannerInput; route: { provider: string; model: string } }> = []
  const seams: ToolOptimizationSeams = {
    ...(options.planner === undefined ? {} : {
      planner: async (input, route) => {
        plannerCalls.push({ input, route })
        return options.planner!(input, route)
      },
    }),
    log: (line: string) => { ctx.lines.push(line) },
    now: () => 1_000,
    schedule: (task) => {
      if (options.schedule !== undefined) options.schedule(task)
      else scheduledTasks.push(task)
    },
  }
  apply(ctx, {}, seams)
  installToolGroupHandler(ctx, 'orchestrator', attachedRef, calls)
  installToolGroupHandler(ctx, 'creator', { attached: [] }, calls)
  const flush = async () => {
    while (scheduledTasks.length > 0) {
      const task = scheduledTasks.shift()!
      task()
      await new Promise(resolve => setTimeout(resolve, 0))
    }
    await Promise.resolve()
  }
  const addAgent = (session: any) => {
    const agent = fakeAgent(session)
    agents.set(session.id, agent)
    sessionsMap.set(session.id, session)
    ctx.fire('agent/created', { agent })
    return agent
  }
  const emit = (session: any, type: string, data: Record<string, unknown>) => {
    session.append(type, data, { ignorable: true })
    ctx.fire('session/event', session, { type, data, seq: session.seq - 1 })
  }
  return {
    ctx, document, tools, calls, attachedRef, projectionsState, mcpCalls, mcpRows, plannerCalls,
    skillState, toolsExecuteCalls, flush, addAgent, emit, agents, setDocument(next: Record<string, unknown>) { document = next },
    service: () => ctx.gets['toolOptimization'] as any,
  }
}

function rootSession(id = 'root-1', preset = 'orchestrator') {
  return fakeSession(id, { agentPreset: preset })
}

function childSession(id: string, parentId: string) {
  return fakeSession(id, { agentPreset: 'orchestrator', origin: 'subagent', delegationDepth: 1, parentSession: parentId })
}

describe('tool optimization triggers', () => {
  it('runs after a clean root fold only, once, and never on non-fold or child events', async () => {
    let received: PlannerInput | undefined
    const h = await mount({
      document: { toolOptimization: { minSchemaChars: 0, cooldownMs: 0 } },
      planner: async (input) => {
        received = input
        return JSON.stringify({ createSkill: [{ name: 'helper-skill', description: 'Reusable helper steps', body: 'Do the helper steps carefully.' }], note: 'kept it small' })
      },
    })
    const root = rootSession()
    const rootAgent = h.addAgent(root)
    const child = childSession('child-1', root.id)
    const childAgent = h.addAgent(child)
    expect(rootAgent).toBeDefined()
    expect(childAgent).toBeDefined()

    h.emit(root, 'turn/end', { turn: 1 })
    h.emit(child, 'compaction/end', { compactionId: 'c' })
    h.emit(root, 'compaction/end', { compactionId: 'failed', error: 'aborted' })
    await h.flush()
    expect(h.plannerCalls).toHaveLength(0)

    h.emit(root, 'compaction/end', { compactionId: 'fold-1' })
    expect(h.plannerCalls).toHaveLength(0) // scheduled, not synchronous
    await h.flush()
    expect(h.plannerCalls).toHaveLength(1)
    expect(received?.foldSummary).toBe('')
    expect(received?.permission.preset).toBe('')
    expect(received?.caps.allowCreate).toBe(true)

    const stateEvent = root.events.find((event: FakeEvent) => event.type === 'tool-optimization/state')
    expect(stateEvent).toBeDefined()
    expect((stateEvent!.data as any).skills.map((skill: any) => skill.name)).toEqual(['helper-skill'])

    const notice = root.events.find((event: FakeEvent) => event.type === 'user/message')
    expect(notice?.data).toMatchObject({
      source: { kind: 'tool-optimization', form: 'notice', summary: 'Tools optimized' },
    })
    expect(JSON.stringify(notice?.data.content)).toContain('Tools optimized: created session skill helper-skill')
    expect(JSON.stringify(notice?.data.content)).toContain('kept it small')

    const telemetry = root.events.filter((event: FakeEvent) => event.type === 'tool-optimization/telemetry')
    expect(telemetry).toHaveLength(1)
    expect(telemetry[0]!.data).toMatchObject({ ok: true, trigger: 'after-fold', changed: true })
  })

  it('next-turn mode holds the plan until the next root pre-step, never for a child', async () => {
    const h = await mount({
      document: { toolOptimization: { trigger: 'next-turn', minSchemaChars: 0, cooldownMs: 0 } },
      planner: async () => JSON.stringify({ createSkill: [{ name: 'next-turn-skill', description: 'Deferred', body: 'Deferred body' }] }),
    })
    const root = rootSession()
    h.addAgent(root)
    const child = childSession('child-nt', root.id)
    h.addAgent(child)

    h.emit(root, 'compaction/end', { compactionId: 'fold-nt' })
    h.emit(child, 'compaction/end', { compactionId: 'child-fold' })
    await h.flush()
    expect(h.plannerCalls).toHaveLength(0)
    expect(root.events.some((event: FakeEvent) => event.type === 'tool-optimization/state')).toBe(false)

    h.ctx.on('agent/pre-step', async () => ({ kind: 'enter', messages: [{ id: 'u' }] }))
    await h.ctx.gate('agent/pre-step', { agent: h.agents.get(child.id) })
    expect(h.plannerCalls).toHaveLength(0)

    await h.ctx.gate('agent/pre-step', { agent: h.agents.get(root.id) })
    await h.flush()
    expect(h.plannerCalls).toHaveLength(1)
    expect(root.events.some((event: FakeEvent) => event.type === 'tool-optimization/state')).toBe(true)

    // Pending marker was consumed: a second pre-step does not plan again.
    await h.ctx.gate('agent/pre-step', { agent: h.agents.get(root.id) })
    await h.flush()
    expect(h.plannerCalls).toHaveLength(1)
  })
})

describe('tool optimization plan validation and refusals', () => {
  it('attaches and detaches on-demand groups, mounts/unmounts MCP, and reports schema metrics', async () => {
    const h = await mount({
      document: { toolOptimization: { minSchemaChars: 0, cooldownMs: 0 } },
      planner: async () => JSON.stringify({
        attach: ['sessions'],
        mcpMount: ['hub'],
        mcpUnmount: ['browser'],
        createScript: [{ name: 'lint-check', description: 'Run lint', language: 'bash', body: 'npm test' }],
        note: 'lean spread',
      }),
      mcpRows: [
        { id: 'hub', state: 'available', mode: 'on-demand', enabled: true, toolCount: 2 },
        { id: 'browser', state: 'mounted', mode: 'always-on', enabled: true, toolCount: 4 },
      ],
    })
    const root = rootSession()
    h.addAgent(root)
    h.emit(root, 'compaction/end', { compactionId: 'fold-a' })
    await h.flush()

    expect(h.calls).toEqual([{ attach: ['sessions'], rebuildPresentation: true }])
    expect(h.mcpCalls).toEqual([{ op: 'mount', id: 'hub' }, { op: 'unmount', id: 'browser' }])
    expect(h.attachedRef.attached).toEqual(['sessions'])
    const notice = root.events.find((event: FakeEvent) => event.type === 'user/message')
    const noticeText = JSON.stringify(notice?.data.content)
    expect(noticeText).toContain('attached sessions')
    expect(noticeText).toContain('mounted MCP hub')
    expect(noticeText).toContain('unmounted MCP browser')
    expect(noticeText).toContain('created session script lint-check')
    const telemetry = root.events.find((event: FakeEvent) => event.type === 'tool-optimization/telemetry')
    expect(telemetry?.data).toMatchObject({ ok: true, afterTools: expect.any(Number), beforeSchemaChars: expect.any(Number), afterSchemaChars: expect.any(Number) })
  })

  it('refuses built-in tool targets, static groups and global skills without touching the surface', async () => {
    const h = await mount({
      globalSkills: [{ name: 'global-skill', description: 'Global operator skill' }],
      planner: async () => JSON.stringify({ remove: ['read'] }),
    })
    const root = rootSession()
    h.addAgent(root)
    const result = await h.service().optimize(h.agents.get(root.id), { trigger: 'manual', plan: { remove: ['read'] } })
    expect(result.ok).toBe(false)
    expect(result.reason).toMatch(/built-in|not a session-created/i)

    const staticAttempt = await h.service().optimize(h.agents.get(root.id), { trigger: 'manual', plan: { detach: ['core'] } })
    expect(staticAttempt.ok).toBe(false)
    expect(staticAttempt.reason).toMatch(/always on|nothing to detach/i)

    const globalCreate = await h.service().optimize(h.agents.get(root.id), {
      trigger: 'manual',
      plan: { createSkill: [{ name: 'global-skill', description: 'shadow', body: 'bad' }] },
    })
    expect(globalCreate.ok).toBe(false)
    expect(globalCreate.reason).toMatch(/global\/user skill/i)

    const globalRemove = await h.service().optimize(h.agents.get(root.id), { trigger: 'manual', plan: { remove: ['global-skill'] } })
    expect(globalRemove.ok).toBe(false)
    expect(globalRemove.reason).toMatch(/global\/user skill/i)

    expect(h.calls).toHaveLength(0)
    expect(root.events.some((event: FakeEvent) => event.type === 'user/message')).toBe(false)
    expect(root.events.some((event: FakeEvent) => event.type === 'tool-optimization/state')).toBe(false)
    expect(h.ctx.diagnostics.length).toBeGreaterThan(0)
  })

  it('refuses over-cap creation and respects the per-session item cap', async () => {
    const h = await mount({
      document: { toolOptimization: { maxItems: 2 } },
    })
    const root = rootSession()
    h.addAgent(root)
    const over = await h.service().optimize(h.agents.get(root.id), {
      trigger: 'manual',
      plan: {
        createSkill: [
          { name: 'one-skill', description: 'One', body: 'one' },
          { name: 'two-skill', description: 'Two', body: 'two' },
          { name: 'three-skill', description: 'Three', body: 'three' },
        ],
      },
    })
    expect(over.ok).toBe(false)
    expect(over.reason).toMatch(/cap exceeded/i)
    expect(root.events.some((event: FakeEvent) => event.type === 'tool-optimization/state')).toBe(false)

    const within = await h.service().optimize(h.agents.get(root.id), {
      trigger: 'manual',
      plan: {
        createSkill: [
          { name: 'one-skill', description: 'One', body: 'one' },
          { name: 'two-skill', description: 'Two', body: 'two' },
        ],
      },
    })
    expect(within.ok).toBe(true)
    const full = await h.service().optimize(h.agents.get(root.id), {
      trigger: 'manual',
      plan: { createSkill: [{ name: 'three-skill', description: 'Three', body: 'three' }] },
    })
    expect(full.ok).toBe(false)
    expect(full.reason).toMatch(/cap exceeded/i)
  })

  it('refuses creation/removal under the restrictive sandbox/plan permission preset, while attach/detach stays legal', async () => {
    const h = await mount({
      permissionPreset: () => 'read-only',
    })
    const root = rootSession()
    h.addAgent(root)
    const refused = await h.service().optimize(h.agents.get(root.id), {
      trigger: 'manual',
      plan: {
        createSkill: [{ name: 'blocked-skill', description: 'No', body: 'no' }],
        attach: ['sessions'],
      },
    })
    expect(refused.ok).toBe(false)
    expect(refused.reason).toMatch(/read-only\/plan mode|only attach\/detach/i)
    expect(h.calls).toHaveLength(0)
    expect(root.events.some((event: FakeEvent) => event.type === 'tool-optimization/state')).toBe(false)

    const allowed = await h.service().optimize(h.agents.get(root.id), {
      trigger: 'manual',
      plan: { attach: ['sessions'] },
    })
    expect(allowed.ok).toBe(true)
    expect(h.calls).toEqual([{ attach: ['sessions'], rebuildPresentation: true }])
  })
})

describe('session-created skills and scripts', () => {
  it('shows a session skill to the root session and its subagent children only, never globally', async () => {
    const h = await mount()
    const root = rootSession('root-skill')
    const rootAgent = h.addAgent(root)
    const child = childSession('child-skill', root.id)
    const childAgent = h.addAgent(child)
    const otherRoot = rootSession('root-other')
    h.addAgent(otherRoot)

    const created = await h.service().optimize(rootAgent, {
      trigger: 'manual',
      plan: { createSkill: [{ name: 'session-helper', description: 'Session local helper', body: 'Steps for this session only.' }] },
    })
    expect(created.ok).toBe(true)
    expect(h.skillState.invalidations).toBeGreaterThan(0)
    const provider = h.skillState.provider
    expect(provider).toBeDefined()

    const forRoot = await provider.list({ scope: rootAgent })
    expect(forRoot.map((candidate: any) => candidate.name)).toEqual(['session-helper'])
    const forChild = await provider.list({ scope: childAgent })
    expect(forChild.map((candidate: any) => candidate.name)).toEqual(['session-helper'])
    expect(await provider.list({ scope: h.agents.get(otherRoot.id) })).toEqual([])
    expect(await provider.list({})).toEqual([])

    const loaded = await provider.get(forChild[0], { scope: childAgent })
    expect(loaded).toMatchObject({
      name: 'session-helper',
      description: 'Session local helper',
      content: 'Steps for this session only.',
      provider: 'enpoi-session-skills',
    })

    const removed = await h.service().optimize(rootAgent, {
      trigger: 'manual',
      plan: { remove: ['session-helper'] },
    })
    expect(removed.ok).toBe(true)
    expect(await provider.list({ scope: rootAgent })).toEqual([])
  })

  it('marks session items stale after the configured unused folds and allows removing them', async () => {
    const h = await mount({ document: { toolOptimization: { staleFolds: 2, maxItems: 5 } } })
    const root = rootSession('root-stale')
    const rootAgent = h.addAgent(root)
    await h.service().optimize(rootAgent, {
      trigger: 'manual',
      plan: { createSkill: [{ name: 'stale-skill', description: 'Old helper', body: 'old' }] },
    })
    const stateAfterCreate = h.service().state(root)
    expect(stateAfterCreate.skills).toHaveLength(1)

    // Two clean folds advance the fold counter.
    h.emit(root, 'compaction/end', { compactionId: 'f1' })
    h.emit(root, 'compaction/end', { compactionId: 'f2' })
    await h.flush()
    const removed = await h.service().optimize(rootAgent, {
      trigger: 'manual',
      plan: { remove: ['stale-skill'] },
    })
    expect(removed.ok).toBe(true)
    expect(h.service().state(root).skills).toEqual([])
  })

  it('runs a session script through the normal bash tool pipeline and lets children run it too', async () => {
    const h = await mount()
    const root = rootSession('root-script')
    const rootAgent = h.addAgent(root)
    const child = childSession('child-script', root.id)
    const childAgent = h.addAgent(child)
    const created = await h.service().optimize(rootAgent, {
      trigger: 'manual',
      plan: { createScript: [{ name: 'say-hi', description: 'Print hi', language: 'bash', body: 'echo hi' }] },
    })
    expect(created.ok).toBe(true)

    const runner = h.ctx.registeredTools.get(RUN_SESSION_SCRIPT_TOOL)!
    expect(runner).toBeDefined()
    const ran = await runner.execute({ name: 'say-hi' }, { agent: rootAgent, signal: new AbortController().signal })
    expect(ran.ok).toBe(true)
    expect(ran.text).toBe('ran bash')
    expect(h.toolsExecuteCalls).toHaveLength(1)
    const call = h.toolsExecuteCalls[0]
    expect(call.calls[0]).toMatchObject({ name: 'bash' })
    expect(JSON.parse(call.calls[0].arguments)).toEqual({ command: 'echo hi' })

    const childRan = await runner.execute({ name: 'say-hi' }, { agent: childAgent, signal: new AbortController().signal })
    expect(childRan.ok).toBe(true)
    expect(h.toolsExecuteCalls).toHaveLength(2)

    const missing = await runner.execute({ name: 'nope' }, { agent: rootAgent, signal: new AbortController().signal })
    expect(missing.ok).toBe(false)
    expect(missing.reason).toMatch(/not found/i)
  })
})

describe('optimize_tools model tool', () => {
  it('applies a plan for a root seat and refuses children/other seats', async () => {
    const h = await mount()
    const root = rootSession('root-tool')
    const rootAgent = h.addAgent(root)
    const child = childSession('child-tool', root.id)
    const childAgent = h.addAgent(child)
    const jarvis = rootSession('jarvis-tool', 'jarvis')
    const jarvisAgent = h.addAgent(jarvis)

    const tool = h.ctx.registeredTools.get(OPTIMIZE_TOOLS_TOOL)!
    expect(tool).toBeDefined()
    const applied = await tool.execute({ attach: ['sessions'], note: 'called by model' }, { agent: rootAgent })
    expect(applied).toMatchObject({ ok: true, changed: true })
    expect(h.calls).toEqual([{ attach: ['sessions'], rebuildPresentation: true }])
    expect(root.events.some((event: FakeEvent) => event.type === 'user/message')).toBe(true)

    const fromChild = await tool.execute({ attach: ['debug'] }, { agent: childAgent })
    expect(fromChild.ok).toBe(false)
    expect(fromChild.reason).toMatch(/root orchestrator\/sysadmin\/creator/i)
    const fromJarvis = await tool.execute({ attach: ['debug'] }, { agent: jarvisAgent })
    expect(fromJarvis.ok).toBe(false)
    expect(h.calls).toHaveLength(1)

    // Pre-execute gate denies the same non-root callers (backstop for direct calls).
    const deniedChild = await h.ctx.gate('tools/pre-execute', { name: OPTIMIZE_TOOLS_TOOL, agent: childAgent, arguments: {} })
    expect(deniedChild.kind).toBe('deny')
    const deniedJarvis = await h.ctx.gate('tools/pre-execute', { name: OPTIMIZE_TOOLS_TOOL, agent: jarvisAgent, arguments: {} })
    expect(deniedJarvis.kind).toBe('deny')
    const allowedRoot = await h.ctx.gate('tools/pre-execute', { name: OPTIMIZE_TOOLS_TOOL, agent: rootAgent, arguments: {} })
    expect(allowedRoot.kind).toBe('allow')
  })

  it('keeps optimize_tools root-only while run_session_script stays visible to children', () => {
    const catalog = resolveToolGroups(undefined)
    const tuning = catalog.byId.get('tuning')
    expect(tuning?.mode).toBe('on-demand')
    expect(tuning?.seats).toEqual(['orchestrator', 'sysadmin', 'creator'])
    expect(tuning?.members).toContain(OPTIMIZE_TOOLS_TOOL)
    expect(tuning?.members).not.toContain(RUN_SESSION_SCRIPT_TOOL)
    const scripts = catalog.byId.get('scripts')
    expect(scripts?.mode).toBe('static')
    expect(scripts?.seats).toBeUndefined()
    expect(scripts?.members).toContain(RUN_SESSION_SCRIPT_TOOL)
    expect(catalog.byId.get('core')?.members).not.toContain(OPTIMIZE_TOOLS_TOOL)
  })
})

describe('fail-open behavior', () => {
  it('keeps the surface unchanged and logs when the planner fails or returns invalid JSON', async () => {
    for (const planner of [
      async () => { throw new Error('planner unavailable') },
      async () => 'not json at all',
      async () => JSON.stringify({ detach: ['sessions'], unknownKey: true }),
    ]) {
      const h = await mount({
        document: { toolOptimization: { minSchemaChars: 0, cooldownMs: 0 } },
        planner,
      })
      const root = rootSession('root-fail')
      h.addAgent(root)
      h.emit(root, 'compaction/end', { compactionId: 'fold-fail' })
      await h.flush()
      expect(h.calls).toHaveLength(0)
      expect(root.events.some((event: FakeEvent) => event.type === 'user/message')).toBe(false)
      expect(root.events.some((event: FakeEvent) => event.type === 'tool-optimization/state')).toBe(false)
      const telemetry = root.events.find((event: FakeEvent) => event.type === 'tool-optimization/telemetry')
      expect(telemetry?.data).toMatchObject({ ok: false })
      expect(h.ctx.diagnostics.length).toBeGreaterThan(0)
      expect(h.ctx.lines.some((line: string) => line.includes('tool-optimization/failed'))).toBe(true)
    }
  })

  it('fails open when the plan has a valid attachment but the tool-group control seam is missing', async () => {
    const h = await mount({
      planner: async () => JSON.stringify({ attach: ['sessions'] }),
    })
    const root = rootSession('root-missing-seam')
    const agent = fakeAgent(root)
    h.agents.set(root.id, agent)
    h.ctx.fire('agent/created', { agent })
    // Remove every registered control handler for this fake root.
    const registry = (globalThis as Record<symbol, unknown>)[Symbol.for('dsh.enpoi.toolGroupControl')] as
      | WeakMap<object, Map<string, unknown>>
      | undefined
    registry?.delete(h.ctx)
    const result = await h.service().optimize(agent, { trigger: 'manual', plan: { attach: ['sessions'] } })
    expect(result.ok).toBe(false)
    expect(result.reason).toMatch(/tool group control handler is unavailable/i)
    expect(root.events.some((event: FakeEvent) => event.type === 'user/message')).toBe(false)
  })
})


describe('tool optimization planner deadlines and failover (W102/w106)', () => {
  /** Adapter that stalls until its attempt aborts, then answers the fallback. */
  async function plannerContext(stallHang: boolean, liveHang: boolean) {
    const { default: LlmRuntime } = await import('@deepseek-ai/dsh-llm')
    const { LlmAdapter } = await import('@deepseek-ai/dsh-llm')
    const calls = { stall: 0, live: 0 }
    const liveChunks = [
      { type: 'block-start', index: 0, blockType: 'text' },
      { type: 'block-end', index: 0, block: { type: 'text', text: '{"note":"ok"}' } },
      { type: 'finish', reason: { kind: 'stop' } },
    ]
    class PlannerAdapter extends LlmAdapter {
      stream(options: { provider: string; signal?: AbortSignal }) {
        if (options.provider === 'stall') calls.stall += 1
        else calls.live += 1
        const hang = options.provider === 'stall' ? stallHang : liveHang
        const signal = options.signal
        return (async function* () {
          if (hang) {
            await new Promise<never>((_, reject) => {
              const stop = (): void => { reject(signal?.reason ?? new Error('aborted')) }
              if (signal?.aborted === true) { stop(); return }
              signal?.addEventListener('abort', stop, { once: true })
            })
          }
          yield* liveChunks as never
        })()
      }
    }
    const ctx = new Context()
    await ctx.plugin(LlmRuntime, { chainRetryBudgetMs: 0, firstByteTimeoutMs: 50, idleTimeoutMs: 50 })
    ctx.llm.registerAdapter(['stall', 'live'], new PlannerAdapter())
    ctx.provide('modelChains', {
      resolve: (id: string) => id === 'group'
        ? { id, links: [{ provider: 'stall', model: 'a' }, { provider: 'live', model: 'b' }] }
        : undefined,
    } as never)
    const settings = readToolOptimizationSettings({
      toolOptimization: {
        timeoutMs: 1000,
        firstByteTimeoutMs: 50,
        idleTimeoutMs: 50,
        failoverRounds: 1,
        maxOutputTokens: 400,
      },
    })
    return { ctx, calls, settings }
  }

  it('fails over from a stalled first group link and returns the second answer', async () => {
    const { ctx, calls, settings } = await plannerContext(true, false)
    const planner = createLlmPlanner(ctx as never, settings)
    const startedAt = Date.now()
    const output = await planner({} as PlannerInput, { provider: 'stall', model: 'a', chain: 'group' })
    expect(output).toBe('{"note":"ok"}')
    expect(Date.now() - startedAt).toBeLessThan(900)
    expect(calls.stall).toBe(1)
    expect(calls.live).toBe(1)
  })

  it('reports a failure only after every group link is tried', async () => {
    const { ctx, calls, settings } = await plannerContext(true, true)
    const planner = createLlmPlanner(ctx as never, settings)
    const error = await planner({} as PlannerInput, { provider: 'stall', model: 'a', chain: 'group' })
      .catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(Error)
    expect((error as Error).message).toContain('stall/a')
    expect((error as Error).message).toContain('live/b')
    expect(calls.stall).toBe(1)
    expect(calls.live).toBe(1)
  })
})

describe('platform-aware script dialect', () => {
  it('uses bash on POSIX and pwsh on win32, with dialect-correct quoting', async () => {
    const { shellQuote, scriptCommand, scriptToolName, scriptShellDialect } = await import('../src/index.ts')
    const { defaultScriptLanguages } = await import('../src/plan.ts')
    expect(scriptShellDialect('linux')).toBe('bash')
    expect(scriptToolName('linux')).toBe('bash')
    expect(scriptShellDialect('win32')).toBe('pwsh')
    expect(scriptToolName('win32')).toBe('pwsh')
    expect(shellQuote("it's", 'bash')).toBe("'it'\\''s'")
    expect(shellQuote("it's", 'pwsh')).toBe("'it''s'")
    expect(scriptCommand('node', "console.log('hi')", 'linux')).toEqual({
      command: "node --input-type=module -e 'console.log('\\''hi'\\'')'",
    })
    expect(scriptCommand('node', "console.log('hi')", 'win32')).toEqual({
      command: "node --input-type=module -e 'console.log(''hi'')'",
    })
    expect(scriptCommand('python', "print('hi')", 'linux')).toEqual({
      command: "python3 -c 'print('\\''hi'\\'')'",
    })
    expect(scriptCommand('python', "print('hi')", 'win32')).toEqual({
      command: "py -3 -c 'print(''hi'')'",
    })
    expect(scriptCommand('pwsh', 'Get-ChildItem', 'win32')).toEqual({ command: 'Get-ChildItem' })
    expect(defaultScriptLanguages('linux')).toEqual(['bash', 'node', 'python'])
    expect(defaultScriptLanguages('win32')).toEqual(['pwsh', 'node', 'python'])
  })
})
