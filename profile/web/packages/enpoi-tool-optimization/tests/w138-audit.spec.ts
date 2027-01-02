/**
 * Lane W138 live-audit regressions: deterministic optimizer gate, free model
 * group default route, reset-hint preservation, detach-churn guard and planner
 * history, honest tool-set metrics, output-token budget, conditional script
 * visibility/listing and post-run usage marking, non-advertised analyze_tools,
 * automatic seat eligibility, transactional MCP apply, and failure telemetry.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { deterministicResetHintOf, LlmAdapter, MODEL_CHAIN_EXHAUSTED_CODE } from '@deepseek-ai/dsh-llm'
import {
  ANALYZE_TOOLS_TOOL,
} from '../src/analyze.ts'
import {
  apply,
  OPTIMIZE_TOOLS_TOOL,
  RUN_SESSION_SCRIPT_TOOL,
  type ToolOptimizationSeams,
} from '../src/index.ts'
import {
  DEFAULT_TOOL_OPTIMIZATION_SETTINGS,
  parsePlan,
  readToolOptimizationSettings,
} from '../src/plan.ts'
import { createLlmPlanner, resolvePlannerRoute, type PlannerInput } from '../src/prompt.ts'
import { resolveToolGroups } from '../../enpoi-tool-groups/src/catalog.js'
import { MAINTENANCE_EVENT } from '../src/state.ts'

interface FakeEvent {
  type: string
  seq: number
  time?: number
  data: unknown
  ignorable?: boolean
}

function fakeSession(id: string, header: Record<string, unknown> = {}, clock?: { now: number }): any {
  const log: FakeEvent[] = []
  const session: any = {
    id,
    header: { id, ...header },
    events: log,
    get seq() { return log.length },
    eventAt: (seq: number) => log[seq],
    snapshotEvents: () => [...log],
    ownEvents: () => [...log],
    surface: { nodes: [] },
    append(type: string, data: unknown, options?: { ignorable?: true }) {
      const event: FakeEvent = { type, seq: log.length, data, ...(clock === undefined ? {} : { time: clock.now }), ...(options?.ignorable === true ? { ignorable: true } : {}) }
      log.push(event)
      return event
    },
  }
  return session
}

function fakeAgent(session: any): any {
  return {
    id: session.id,
    session,
    ctx: { tools: { restrict: () => () => {} } },
    model: { current: () => ({ provider: 'main', model: 'main-model' }) },
    options: { provider: 'main', model: 'main-model' },
  }
}

function installToolGroupHandler(
  ctx: any,
  seat: string,
  attachedRef: { attached: string[] },
  calls: Array<{ attach?: readonly string[]; detach?: readonly string[] }>,
  options: { throwOnCall?: boolean } = {},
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
    if (options.throwOnCall === true) throw new Error('group control exploded')
    const next = new Set(attachedRef.attached)
    for (const id of selection.attach ?? []) next.add(id)
    for (const id of selection.detach ?? []) next.delete(id)
    attachedRef.attached = [...next]
    return { attached: [...next] }
  })
}

interface RegisteredTool {
  definition: any
  when?: (context: any) => boolean | Promise<boolean>
}

function createFakeCtx() {
  const gets: Record<string, unknown> = {}
  const handlers = new Map<string, Array<(...args: any[]) => any>>()
  const diagnostics: Array<{ kind?: string; message?: string }> = []
  const ctx: any = {
    get: (name: string) => gets[name],
    provide: (name: string, value: unknown) => { gets[name] = value; return () => {} },
    logger: { warn: () => {}, error: () => {} },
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
    diagnostics,
  }
  ctx[Context.root] = ctx
  return ctx
}

interface MountOptions {
  document?: Record<string, unknown>
  planner?: (input: PlannerInput, route: { provider: string; model: string; chain?: string }) => Promise<unknown>
  extraTools?: readonly { name: string; description?: string; parameters?: unknown }[]
  analysisPlanner?: (input: unknown, route: unknown, options: { signal: AbortSignal }) => Promise<unknown>
  mcpRows?: { id: string; state: string; mode: string; enabled: boolean; toolCount: number }[]
  failMountIds?: readonly string[]
  throwGroupControl?: boolean
  onMcpMount?: (id: string) => void | Promise<void>
}

async function mount(options: MountOptions = {}) {
  const ctx = createFakeCtx()
  const clock = { now: 1_000_000 }
  const document: Record<string, unknown> = options.document ?? {}
  // These suites exercise the background mode unless a test names its trigger.
  document['toolOptimization'] = { trigger: 'after-fold', ...document['toolOptimization'] as Record<string, unknown> | undefined }
  const sections = new Map<string, any>()
  const registered = new Map<string, RegisteredTool>()
  const executeResult = { isError: false, text: 'ran' }
  const toolsExecuteCalls: any[] = []
  const tools = {
    register(definition: any, registration: { when?: (context: any) => boolean | Promise<boolean> } = {}) {
      registered.set(definition.name, { definition, when: registration.when })
      return () => {}
    },
    schemas(scope?: any, toolSet?: { names?: readonly string[] }) {
      const entries = toolSet?.names === undefined
        ? [...registered.values()]
        : toolSet.names.map(name => registered.get(name)).filter((entry): entry is RegisteredTool => entry !== undefined)
      return entries.map(entry => ({
        name: entry.definition.name,
        description: entry.definition.description ?? '',
        parameters: entry.definition.parameters,
      }))
    },
    definitions(scope?: any, toolSet?: { names?: readonly string[] }) {
      const entries = toolSet?.names === undefined
        ? [...registered.values()]
        : toolSet.names.map(name => registered.get(name)).filter((entry): entry is RegisteredTool => entry !== undefined)
      return entries.map(entry => entry.definition)
    },
    get(name: string) { return registered.get(name)?.definition },
    async resolve(context: { agent: any }) {
      const names: string[] = []
      for (const [name, entry] of registered) {
        const enabled = entry.when === undefined || await entry.when({ agent: context.agent, modelSelection: {}, signal: new AbortController().signal })
        if (enabled) names.push(name)
      }
      return { names, dispose: () => {} }
    },
    async execute(input: any) {
      toolsExecuteCalls.push(input)
      return {
        results: [{
          result: {
            isError: executeResult.isError,
            content: [{ type: 'text', text: executeResult.text }],
          },
        }],
      }
    },
  }
  for (const extra of options.extraTools ?? []) {
    registered.set(extra.name, {
      definition: {
        name: extra.name,
        description: extra.description ?? '',
        parameters: extra.parameters ?? { type: 'object', properties: {} },
      },
    })
  }
  const settings = { get: (ns: string) => ns === 'enpoi-orchestration' ? document : undefined }
  const skills = {
    registerProvider(create: (control: { invalidate: () => void }) => unknown) {
      create({ invalidate: () => {} })
      return () => {}
    },
    async list() { return [] },
  }
  const mcpRows = (options.mcpRows ?? []).map(row => ({ ...row }))
  const mcpCalls: Array<{ op: string; id: string }> = []
  const mcpMounts = {
    list: () => mcpRows,
    mount: async (_session: unknown, id: string) => {
      mcpCalls.push({ op: 'mount', id })
      if (options.onMcpMount !== undefined) await options.onMcpMount(id)
      if (options.failMountIds?.includes(id) === true) return { ok: false, reason: 'boom' }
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
  const sessionsMap = new Map<string, any>()
  const attachedRef = { attached: [] as string[] }
  const projections = {
    stateOf: (_session: any, key: string) => key === 'toolGroups' ? { attached: attachedRef.attached } : undefined,
  }
  const systemPrompt = {
    section(section: any) {
      sections.set(section.name, section)
      return () => { sections.delete(section.name) }
    },
  }
  ctx.gets['tools'] = tools
  ctx.gets['settings'] = settings
  ctx.gets['skills'] = skills
  ctx.gets['mcpMounts'] = mcpMounts
  ctx.gets['agents'] = { get: (id: string) => agents.get(id), list: () => [...agents.values()] }
  ctx.gets['sessions'] = { get: (id: string) => sessionsMap.get(id) }
  ctx.gets['sessionProjections'] = projections
  ctx.gets['systemPrompt'] = systemPrompt
  ctx.gets['diagnostics'] = { report: (request: { kind?: string; message?: string }) => { ctx.diagnostics.push(request) } }
  const plannerCalls: Array<{ input: PlannerInput; route: any }> = []
  const lines: string[] = []
  const scheduledTasks: Array<() => void> = []
  const seams: ToolOptimizationSeams = {
    ...(options.planner === undefined ? {} : {
      planner: async (input, route) => {
        plannerCalls.push({ input, route })
        return options.planner!(input, route)
      },
    }),
    ...(options.analysisPlanner === undefined ? {} : { analysisPlanner: options.analysisPlanner }),
    log: (line: string) => { lines.push(line) },
    now: () => clock.now,
    schedule: (task) => { scheduledTasks.push(task) },
  }
  apply(ctx, {}, seams)
  const groupCalls: Array<{ attach?: readonly string[]; detach?: readonly string[] }> = []
  installToolGroupHandler(ctx, 'orchestrator', attachedRef, groupCalls, { throwOnCall: options.throwGroupControl === true })
  installToolGroupHandler(ctx, 'jarvis', attachedRef, groupCalls, { throwOnCall: options.throwGroupControl === true })
  installToolGroupHandler(ctx, 'librarian', attachedRef, groupCalls, { throwOnCall: options.throwGroupControl === true })
  const addAgent = (session: any) => {
    const agent = fakeAgent(session)
    agents.set(session.id, agent)
    sessionsMap.set(session.id, session)
    ctx.fire('agent/created', { agent })
    return agent
  }
  const emit = (session: any, type: string, data: Record<string, unknown>) => {
    const event = session.append(type, data, { ignorable: true })
    ctx.fire('session/event', session, { type, data, seq: event.seq })
  }
  const flush = async () => {
    while (scheduledTasks.length > 0) {
      const task = scheduledTasks.shift()!
      task()
      await new Promise(resolve => setTimeout(resolve, 0))
    }
    await Promise.resolve()
  }
  return {
    ctx, clock, document, registered, sections, tools, toolsExecuteCalls, executeResult,
    mcpRows, mcpCalls, attachedRef, projections, groupCalls, agentModel: () => undefined,
    plannerCalls, lines, addAgent, emit, flush, agents,
    service: () => ctx.gets['toolOptimization'] as any,
  }
}

afterEach(() => {
  vi.useRealTimers()
})

function rootSession(id = 'root-w138', preset = 'orchestrator', clock?: { now: number }) {
  return fakeSession(id, { agentPreset: preset }, clock)
}

function childSession(id: string, parentId: string, clock?: { now: number }) {
  return fakeSession(id, { agentPreset: 'orchestrator', origin: 'subagent', delegationDepth: 1, parentSession: parentId }, clock)
}

describe('W138 item 1: deterministic automatic gate', () => {
  it('skips a repeat fold when the surface did not change since the last run', async () => {
    const h = await mount({
      document: { toolOptimization: { minSchemaChars: 0, cooldownMs: 0 } },
      planner: async () => JSON.stringify({ note: 'nothing' }),
    })
    const root = rootSession('g-unchanged', 'orchestrator', h.clock)
    h.addAgent(root)
    h.emit(root, 'compaction/end', { compactionId: 'f1' })
    await h.flush()
    expect(h.plannerCalls).toHaveLength(1)
    h.emit(root, 'compaction/end', { compactionId: 'f2' })
    await h.flush()
    expect(h.plannerCalls).toHaveLength(1)
    const telemetry = root.events.filter((event: FakeEvent) => event.type === 'tool-optimization/telemetry')
    expect(telemetry).toHaveLength(2)
    expect(telemetry[1]!.data).toMatchObject({ ok: true, changed: false, skipped: 'surface-unchanged', modelCall: false })
  })

  it('enforces a configurable cooldown between automatic model calls', async () => {
    const h = await mount({
      document: { toolOptimization: { minSchemaChars: 0, cooldownMs: 60_000 } },
      planner: async () => JSON.stringify({ note: 'nothing' }),
    })
    const root = rootSession('g-cooldown', 'orchestrator', h.clock)
    h.addAgent(root)
    h.emit(root, 'compaction/end', { compactionId: 'f1' })
    await h.flush()
    expect(h.plannerCalls).toHaveLength(1)
    h.clock.now += 30_000
    h.attachedRef.attached = ['fleet']
    h.emit(root, 'tool-groups/change', { attached: ['fleet'] })
    h.emit(root, 'compaction/end', { compactionId: 'f2' })
    await h.flush()
    expect(h.plannerCalls).toHaveLength(1)
    h.clock.now += 40_000
    h.emit(root, 'compaction/end', { compactionId: 'f3' })
    await h.flush()
    expect(h.plannerCalls).toHaveLength(2)
  })

  it('requires enough schema size or a payback-positive unused attached on-demand group', async () => {
    const h = await mount({
      document: { toolOptimization: { minSchemaChars: 50_000, cooldownMs: 0 } },
      extraTools: ['send_message', 'list_agents', 'wait_agent', 'interrupt_agent'].map(name => ({
        name,
        description: `${name} ${'x'.repeat(12_500)}`,
        parameters: { type: 'object', properties: {} },
      })),
      planner: async () => JSON.stringify({ note: 'nothing' }),
    })
    const root = rootSession('g-size', 'orchestrator', h.clock)
    h.addAgent(root)
    for (let index = 0; index < 50; index += 1) {
      root.append('assistant/message', {
        turn: 1,
        step: index + 1,
        message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }] },
        stream: [],
        usage: { inputTokens: 1_000, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0 },
      }, { ignorable: true })
    }
    root.append('compaction/end', { compactionId: 'seed-fold' }, { ignorable: true })
    h.emit(root, 'compaction/end', { compactionId: 'f1' })
    await h.flush()
    expect(h.plannerCalls).toHaveLength(0)
    const telemetry = root.events.filter((event: FakeEvent) => event.type === 'tool-optimization/telemetry')
    expect(telemetry[0]!.data).toMatchObject({ ok: true, changed: false, skipped: 'no-plausible-gain', modelCall: false })

    h.attachedRef.attached = ['fleet']
    h.emit(root, 'tool-groups/change', { attached: ['fleet'] })
    h.emit(root, 'compaction/end', { compactionId: 'f2' })
    await h.flush()
    expect(h.plannerCalls).toHaveLength(1)
  })

  it('exposes working configurable defaults', () => {
    const defaults = DEFAULT_TOOL_OPTIMIZATION_SETTINGS
    expect(defaults.cooldownMs).toBeGreaterThan(0)
    expect(defaults.minSchemaChars).toBeGreaterThan(0)
    expect(defaults.recentDetachMs).toBeGreaterThan(0)
    expect(defaults.freeUnavailableCooldownMs).toBeGreaterThan(0)
    const parsed = readToolOptimizationSettings({
      toolOptimization: { cooldownMs: 1234, minSchemaChars: 4321, recentDetachMs: 9999, freeUnavailableCooldownMs: 777 },
    })
    expect(parsed).toMatchObject({ cooldownMs: 1234, minSchemaChars: 4321, recentDetachMs: 9999, freeUnavailableCooldownMs: 777 })
  })
})

describe('W138 disabling the feature still works', () => {
  it('makes no model call and refuses manual optimization while disabled', async () => {
    const h = await mount({
      document: { toolOptimization: { enabled: false, minSchemaChars: 0, cooldownMs: 0 } },
      planner: async () => JSON.stringify({ note: 'never' }),
    })
    const root = rootSession('disabled-root', 'orchestrator', h.clock)
    const agent = h.addAgent(root)
    h.emit(root, 'compaction/end', { compactionId: 'f1' })
    await h.flush()
    expect(h.plannerCalls).toHaveLength(0)
    const result = await h.service().optimize(agent, { trigger: 'manual', plan: { attach: ['sessions'] } })
    expect(result.ok).toBe(false)
    expect(result.reason).toMatch(/disabled/i)
    expect(h.groupCalls).toHaveLength(0)
  })
})

describe('planner route', () => {
  it('plans with the main session model, and with the free group only when no model is selected', async () => {
    const h = await mount({
      document: { toolOptimization: { minSchemaChars: 0, cooldownMs: 0 } },
      planner: async () => JSON.stringify({ note: 'nothing' }),
    })
    const root = rootSession('r-free', 'orchestrator', h.clock)
    const agent = h.addAgent(root)
    h.emit(root, 'compaction/end', { compactionId: 'f1' })
    await h.flush()
    expect(h.plannerCalls).toHaveLength(1)
    expect(h.plannerCalls[0]!.route).toMatchObject({ provider: 'main' })

    const direct = resolvePlannerRoute(h.ctx as never, { session: root } as never, readToolOptimizationSettings({}))
    expect(direct).toEqual({ provider: '', model: '', chain: 'free' })

    const configured = resolvePlannerRoute(h.ctx as never, agent as never, readToolOptimizationSettings({
      toolOptimization: { route: 'prov/model-x' },
    }))
    expect(configured).toEqual({ provider: 'prov', model: 'model-x' })
    const selected = { ...agent, model: { current: () => ({ provider: 'main', model: 'big', chain: 'work' }) } }
    expect(resolvePlannerRoute(h.ctx as never, selected as never, readToolOptimizationSettings({})))
      .toEqual({ provider: 'main', model: 'big', chain: 'work' })
    expect(resolvePlannerRoute(h.ctx as never, selected as never, readToolOptimizationSettings({ toolOptimization: { route: 'chain:free' } })))
      .toEqual({ provider: '', model: '', chain: 'free' })
    expect(DEFAULT_TOOL_OPTIMIZATION_SETTINGS.trigger).toBe('next-turn')
  })

  it('skips quietly and remembers the reset time when the free group is unavailable', async () => {
    let calls = 0
    const h = await mount({
      document: { toolOptimization: { route: 'chain:free', minSchemaChars: 0, cooldownMs: 0 } },
      planner: async () => {
        calls += 1
        const error = new Error('free group has no ready member') as Error & { providerRetryAfterMs?: number; providerRetryAfterSource?: string }
        error.providerRetryAfterMs = 30_000
        error.providerRetryAfterSource = 'free-reset'
        throw error
      },
    })
    const root = rootSession('r-reset', 'orchestrator', h.clock)
    h.addAgent(root)
    h.emit(root, 'compaction/end', { compactionId: 'f1' })
    await h.flush()
    expect(calls).toBe(1)
    const telemetry = root.events.filter((event: FakeEvent) => event.type === 'tool-optimization/telemetry')
    expect(telemetry[0]!.data).toMatchObject({ ok: false, route: 'chain:free', resetAt: h.clock.now + 30_000 })
    expect(h.ctx.diagnostics.length).toBe(0)

    h.clock.now += 10_000
    h.attachedRef.attached = ['fleet']
    h.emit(root, 'tool-groups/change', { attached: ['fleet'] })
    h.emit(root, 'compaction/end', { compactionId: 'f2' })
    await h.flush()
    expect(calls).toBe(1)

    h.clock.now += 25_000
    h.emit(root, 'compaction/end', { compactionId: 'f3' })
    await h.flush()
    expect(calls).toBe(2)
  })

  it('uses the default free-unavailable cooldown when there is no provider reset hint', async () => {
    let calls = 0
    const h = await mount({
      document: { toolOptimization: { route: 'chain:free', minSchemaChars: 0, cooldownMs: 0, freeUnavailableCooldownMs: 5_000 } },
      planner: async () => {
        calls += 1
        throw Object.assign(new Error('all route links failed'), { code: MODEL_CHAIN_EXHAUSTED_CODE })
      },
    })
    const root = rootSession('r-nohint', 'orchestrator', h.clock)
    h.addAgent(root)
    h.emit(root, 'compaction/end', { compactionId: 'f1' })
    await h.flush()
    expect(calls).toBe(1)
    const telemetry = root.events.filter((event: FakeEvent) => event.type === 'tool-optimization/telemetry')
    expect(telemetry[0]!.data).toMatchObject({ ok: false, route: 'chain:free', resetAt: h.clock.now + 5_000 })
    expect(h.ctx.diagnostics).toHaveLength(0)
  })
})

describe('W138 item 3: reset hint survives the planner call', () => {
  it('preserves providerRetryAfterMs on the thrown planner error and does not retry a reset hint', async () => {
    let calls = 0
    const ctx: any = {
      get: (name: string) => name === 'llm' ? {
        stream() {
          calls += 1
          return {
            [Symbol.asyncIterator]() {
              return {
                async next() {
                  const error = new Error('quota') as Error & { providerRetryAfterMs?: number; providerRetryAfterSource?: string }
                  error.providerRetryAfterMs = 5_000
                  error.providerRetryAfterSource = 'reset-header'
                  throw error
                },
              }
            },
          }
        },
      } : undefined,
    }
    const planner = createLlmPlanner(ctx, readToolOptimizationSettings({ toolOptimization: { failoverRounds: 3 } }))
    const error = await planner({} as PlannerInput, { provider: '', model: '', chain: 'free' })
      .catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(Error)
    expect(calls).toBe(1)
    const hint = deterministicResetHintOf(error)
    expect(hint).toEqual({ delayMs: 5_000, source: 'reset-header' })
  })
})

describe('W138 item 3b: skipped-quota path and reset cooldown', () => {
  it('fires skipped-quota on a configured route and does not retry while cooling', async () => {
    let calls = 0
    const h = await mount({
      document: { toolOptimization: { route: 'prov/model-x', minSchemaChars: 0, cooldownMs: 0 } },
      planner: async () => {
        calls += 1
        const error = new Error('rate limited') as Error & { providerRetryAfterMs?: number; providerRetryAfterSource?: string }
        error.providerRetryAfterMs = 20_000
        error.providerRetryAfterSource = 'retry-after'
        throw error
      },
    })
    const root = rootSession('r-quota', 'orchestrator', h.clock)
    h.addAgent(root)
    h.emit(root, 'compaction/end', { compactionId: 'f1' })
    await h.flush()
    expect(calls).toBe(1)
    expect(h.ctx.diagnostics.some((entry: { kind?: string }) => entry.kind === 'tool-optimization/skipped-quota')).toBe(true)
    const telemetry = root.events.find((event: FakeEvent) => event.type === 'tool-optimization/telemetry')
    expect(telemetry?.data).toMatchObject({ ok: false, route: 'prov/model-x', resetAt: h.clock.now + 20_000 })
    h.clock.now += 5_000
    h.attachedRef.attached = ['fleet']
    h.emit(root, 'tool-groups/change', { attached: ['fleet'] })
    h.emit(root, 'compaction/end', { compactionId: 'f2' })
    await h.flush()
    expect(calls).toBe(1)
    const rows = root.events.filter((event: FakeEvent) => event.type === 'tool-optimization/telemetry')
    expect(rows[1]!.data).toMatchObject({ skipped: 'reset-window', modelCall: false })
  })
})

describe('W138 item 4: detach churn guard and planner history', () => {
  it('attaches a recently detached group at once for a manual request', async () => {
    const h = await mount({
      document: { toolOptimization: { minSchemaChars: 0, cooldownMs: 0 } },
    })
    const root = rootSession('c-churn-manual', 'orchestrator', h.clock)
    const agent = h.addAgent(root)
    // Detach happened 5 minutes ago (recent).
    root.append('tool-groups/change', { attached: ['debug'] }, { ignorable: true })
    h.clock.now += 300_000
    root.append('tool-groups/change', { attached: [] }, { ignorable: true })

    const attached = await h.service().optimize(agent, { trigger: 'manual', plan: { attach: ['debug'] } })
    expect(attached.ok).toBe(true)
    expect(attached.changed).toBe(true)
    expect(h.attachedRef.attached).toEqual(['debug'])
  })

  it('drops only the blocked attach from an automatic plan, applies the rest and records the dropped group', async () => {
    const h = await mount({
      document: { toolOptimization: { minSchemaChars: 0, cooldownMs: 0 } },
      planner: async () => JSON.stringify({ attach: ['debug'], detach: ['sessions'], note: 'drop debug keep detach' }),
    })
    const root = rootSession('c-churn-partial', 'orchestrator', h.clock)
    h.addAgent(root)
    h.attachedRef.attached = ['sessions']
    root.append('tool-groups/change', { attached: ['sessions', 'debug'] }, { ignorable: true })
    h.clock.now += 300_000
    root.append('tool-groups/change', { attached: ['sessions'] }, { ignorable: true })
    h.emit(root, 'compaction/end', { compactionId: 'f1' })
    await h.flush()
    expect(h.plannerCalls).toHaveLength(1)
    expect(h.groupCalls).toEqual([{ detach: ['sessions'], rebuildPresentation: true }])
    expect(h.attachedRef.attached).toEqual([])
    const telemetry = root.events.find((event: FakeEvent) => event.type === 'tool-optimization/telemetry')
    expect(telemetry?.data).toMatchObject({ ok: true, changed: true })
    expect((telemetry?.data as any).actions).toMatchObject({
      attach: [],
      detach: ['sessions'],
      droppedAttach: ['debug'],
    })
  })

  it('attaches an automatic re-request at once when a call showed real evidence', async () => {
    const h = await mount({
      document: { toolOptimization: { minSchemaChars: 0, cooldownMs: 0 } },
      planner: async () => JSON.stringify({ attach: ['debug'], note: 'needed' }),
    })
    const root = rootSession('c-churn-evidence', 'orchestrator', h.clock)
    h.addAgent(root)
    root.append('tool-groups/change', { attached: ['debug'] }, { ignorable: true })
    h.clock.now += 300_000
    root.append('tool-groups/change', { attached: [] }, { ignorable: true })
    root.append('tool/call', { name: 'diagnostics_report' }, { ignorable: true })
    h.emit(root, 'compaction/end', { compactionId: 'f1' })
    await h.flush()
    expect(h.plannerCalls).toHaveLength(1)
    expect(h.attachedRef.attached).toEqual(['debug'])
    const telemetry = root.events.find((event: FakeEvent) => event.type === 'tool-optimization/telemetry')
    expect((telemetry?.data as any).actions.droppedAttach).toEqual([])
  })

  it('shows the planner its own earlier decisions and recently detached groups', async () => {
    const h = await mount({
      document: { toolOptimization: { minSchemaChars: 0, cooldownMs: 0 } },
      planner: async () => JSON.stringify({ note: 'nothing' }),
    })
    const root = rootSession('c-history', 'orchestrator', h.clock)
    h.addAgent(root)
    root.append('tool-groups/change', { attached: ['fleet'] }, { ignorable: true })
    root.append('tool-groups/change', { attached: [] }, { ignorable: true })
    h.emit(root, 'compaction/end', { compactionId: 'f1' })
    await h.flush()
    expect(h.plannerCalls).toHaveLength(1)
    const input = h.plannerCalls[0]!.input as any
    expect(input.recentlyDetached).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: 'fleet', hasEvidence: false }),
    ]))
    expect(Array.isArray(input.recentDecisions)).toBe(true)
    expect(input.history).toBeUndefined()

    // A second run after a changed surface includes the prior decision.
    h.attachedRef.attached = ['sessions']
    h.emit(root, 'tool-groups/change', { attached: ['sessions'] })
    h.clock.now += 1_000
    h.emit(root, 'compaction/end', { compactionId: 'f2' })
    await h.flush()
    expect(h.plannerCalls).toHaveLength(2)
    const second = h.plannerCalls[1]!.input as any
    expect(second.recentDecisions.length).toBeGreaterThanOrEqual(1)
    expect(second.recentDecisions[0]).toMatchObject({ trigger: 'after-fold', changed: false })
  })
})

describe('W138 follow-up 1: planner time limits cover group walk and full answer', () => {
  it('succeeds through two silent group members then a healthy one with the default budget', async () => {
    const { default: LlmRuntime } = await import('@deepseek-ai/dsh-llm')
    const calls: string[] = []
    const liveChunks = [
      { type: 'block-start', index: 0, blockType: 'text' },
      { type: 'block-end', index: 0, block: { type: 'text', text: '{"note":"ok"}' } },
      { type: 'finish', reason: { kind: 'stop' } },
    ]
    class GroupAdapter extends LlmAdapter {
      stream(options: { provider: string; signal?: AbortSignal }) {
        calls.push(options.provider)
        if (options.provider === 'silent1' || options.provider === 'silent2') {
          const signal = options.signal
          return (async function* () {
            await new Promise<never>((_, reject) => {
              const stop = (): void => { reject(signal?.reason ?? new Error('aborted')) }
              if (signal?.aborted === true) { stop(); return }
              signal?.addEventListener('abort', stop, { once: true })
            })
          })()
        }
        return (async function* () { yield* liveChunks as never })()
      }
    }
    const ctx = new Context()
    await ctx.plugin(LlmRuntime, { chainRetryBudgetMs: 0 })
    ctx.llm.registerAdapter(['silent1', 'silent2', 'healthy'], new GroupAdapter())
    ctx.provide('modelChains', {
      declared: (id: string) => id === 'free',
      resolve: (id: string) => id === 'free'
        ? {
          id,
          links: [
            { provider: 'silent1', model: 'a' },
            { provider: 'silent2', model: 'b' },
            { provider: 'healthy', model: 'c' },
          ],
        }
        : undefined,
    } as never)
    const settings = readToolOptimizationSettings({})
    expect(settings.timeoutMs).toBeGreaterThanOrEqual(settings.firstByteTimeoutMs * 4 + 60_000)
    expect(settings.idleTimeoutMs).toBeGreaterThanOrEqual(30_000)
    const planner = createLlmPlanner(ctx as never, settings)
    vi.useFakeTimers()
    try {
      const pending = planner({} as PlannerInput, { provider: 'silent1', model: 'a', chain: 'free' })
        .then(value => ({ ok: true as const, value }), error => ({ ok: false as const, error }))
      await vi.advanceTimersByTimeAsync(41_000)
      const outcome = await pending
      expect(outcome.ok).toBe(true)
      if (outcome.ok) expect(outcome.value).toBe('{"note":"ok"}')
      expect(calls).toEqual(['silent1', 'silent2', 'healthy'])
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('W138 follow-up 2: structured failure classification', () => {
  it('keeps a normal diagnostic for a non-chain failure whose message mentions chain:free', async () => {
    let calls = 0
    const h = await mount({
      document: { toolOptimization: { minSchemaChars: 0, cooldownMs: 0 } },
      planner: async () => {
        calls += 1
        throw Object.assign(new Error('tool-optimization planner failed on every link: chain:free round 1: timeout'), { code: 'TIMEOUT' })
      },
    })
    const root = rootSession('f-timeout', 'orchestrator', h.clock)
    h.addAgent(root)
    h.emit(root, 'compaction/end', { compactionId: 'f1' })
    await h.flush()
    expect(calls).toBe(1)
    expect(h.ctx.diagnostics.some((entry: { kind?: string }) => entry.kind === 'tool-optimization/failed')).toBe(true)
    const telemetry = root.events.find((event: FakeEvent) => event.type === 'tool-optimization/telemetry')
    expect(telemetry?.data).toMatchObject({ ok: false, modelCall: true })
    expect((telemetry?.data as any).resetAt).toBeUndefined()
    // Not blocked for 15 minutes: a changed surface retries immediately.
    h.clock.now += 1_000
    h.attachedRef.attached = ['fleet']
    h.emit(root, 'tool-groups/change', { attached: ['fleet'] })
    h.emit(root, 'compaction/end', { compactionId: 'f2' })
    await h.flush()
    expect(calls).toBe(2)
  })

  it('treats MODEL_CHAIN_EXHAUSTED as free-unavailable without relying on message words', async () => {
    const h = await mount({
      document: { toolOptimization: { route: 'chain:free', minSchemaChars: 0, cooldownMs: 0 } },
      planner: async () => {
        throw Object.assign(new Error('all route links failed'), { code: MODEL_CHAIN_EXHAUSTED_CODE })
      },
    })
    const root = rootSession('f-exhausted', 'orchestrator', h.clock)
    h.addAgent(root)
    h.emit(root, 'compaction/end', { compactionId: 'f1' })
    await h.flush()
    expect(h.ctx.diagnostics).toHaveLength(0)
    const telemetry = root.events.find((event: FakeEvent) => event.type === 'tool-optimization/telemetry')
    expect(telemetry?.data).toMatchObject({
      ok: false,
      route: 'chain:free',
      resetAt: h.clock.now + DEFAULT_TOOL_OPTIMIZATION_SETTINGS.freeUnavailableCooldownMs,
    })
  })

  it('carries the structured failure code on the planner error and does not retry an exhausted chain', async () => {
    let calls = 0
    const ctx: any = {
      get: (name: string) => name === 'llm' ? {
        stream() {
          calls += 1
          let emitted = false
          return {
            [Symbol.asyncIterator]() {
              return {
                async next() {
                  if (emitted) return { done: true as const, value: undefined }
                  emitted = true
                  return {
                    done: false as const,
                    value: {
                      type: 'finish',
                      reason: {
                        kind: 'error',
                        failure: { message: 'all route links failed', code: MODEL_CHAIN_EXHAUSTED_CODE },
                      },
                    },
                  }
                },
              }
            },
          }
        },
      } : undefined,
    }
    const planner = createLlmPlanner(ctx, readToolOptimizationSettings({}))
    const error = await planner({} as PlannerInput, { provider: '', model: '', chain: 'free' })
      .catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(Error)
    expect(calls).toBe(1)
    expect((error as { code?: string }).code).toBe(MODEL_CHAIN_EXHAUSTED_CODE)
  })
})

describe('W138 item 5: honest tool-set metrics', () => {
  it('counts only the tools admitted by the resolved tool set', async () => {
    const h = await mount({
      document: { toolOptimization: { minSchemaChars: 0, cooldownMs: 0 } },
    })
    h.tools.register({ name: 'never_sent_tool', description: 'hidden', parameters: {} }, { when: () => false })
    const root = rootSession('m-toolset', 'orchestrator', h.clock)
    const agent = h.addAgent(root)
    const result = await h.service().optimize(agent, { trigger: 'manual', plan: { note: 'none' } })
    expect(result.ok).toBe(true)
    const allTools = h.tools.schemas(agent).length
    const resolved = await h.tools.resolve({ agent })
    const admitted = h.tools.schemas(agent, { names: resolved.names }).length
    expect(allTools).toBeGreaterThan(admitted)
    const telemetry = root.events.find((event: FakeEvent) => event.type === 'tool-optimization/telemetry')
    expect(telemetry?.data).toMatchObject({ beforeTools: admitted, afterTools: admitted })
  })
})

describe('W138 item 6: output token budget for a 4,000-character body', () => {
  it('ships a default planning budget that can carry a 4,000-character script/skill', () => {
    expect(DEFAULT_TOOL_OPTIMIZATION_SETTINGS.maxOutputTokens).toBeGreaterThanOrEqual(4096)
  })
})

describe('W138 item 7: run_session_script visibility, listing, readOnly and usage timing', () => {
  it('offers run_session_script only while the root session has scripts, and lists them', async () => {
    const h = await mount()
    const root = rootSession('s-scripts', 'orchestrator', h.clock)
    const agent = h.addAgent(root)
    const entry = h.registered.get(RUN_SESSION_SCRIPT_TOOL)
    expect(entry?.when).toBeTypeOf('function')
    expect(await entry!.when!({ agent })).toBe(false)
    const section = h.sections.get('tool-optimization:session-scripts')
    expect(section).toBeDefined()
    expect(section.text({ scope: agent })).toBe('')

    const created = await h.service().optimize(agent, {
      trigger: 'manual',
      plan: { createScript: [{ name: 'say-hi', description: 'Print hi', language: 'bash', body: 'echo hi' }] },
    })
    expect(created.ok).toBe(true)
    expect(await entry!.when!({ agent })).toBe(true)
    const listed = section.text({ scope: agent })
    expect(listed).toContain('say-hi')
    expect(listed).toContain('Print hi')
    const child = childSession('s-child', root.id, h.clock)
    const childAgent = h.addAgent(child)
    expect(await entry!.when!({ agent: childAgent })).toBe(true)
    expect(section.text({ scope: childAgent })).toContain('say-hi')

    await h.service().optimize(agent, { trigger: 'manual', plan: { remove: ['say-hi'] } })
    expect(await entry!.when!({ agent })).toBe(false)
  })

  it('removes the unenforceable readOnly field from the plan and tool schema', async () => {
    const h = await mount()
    const optimize = h.registered.get(OPTIMIZE_TOOLS_TOOL)!.definition
    const props = optimize.parameters.properties.createScript.items.properties
    expect(props.readOnly).toBeUndefined()
    expect(() => parsePlan(JSON.stringify({
      createScript: [{ name: 'x', description: 'x', language: 'bash', body: 'echo x', readOnly: true }],
    }))).toThrow(/unknown field/i)
  })

  it('marks a script used only after it runs successfully', async () => {
    const h = await mount()
    const root = rootSession('s-used', 'orchestrator', h.clock)
    const agent = h.addAgent(root)
    await h.service().optimize(agent, {
      trigger: 'manual',
      plan: { createScript: [{ name: 'run-me', description: 'Run me', language: 'bash', body: 'echo hi' }] },
    })
    root.append('compaction/end', { compactionId: 'fold-1', turn: 1 })
    expect(h.service().state(root).scripts[0].lastUsedFold).toBe(0)
    const runner = h.registered.get(RUN_SESSION_SCRIPT_TOOL)!.definition
    h.executeResult.isError = true
    h.executeResult.text = 'boom'
    const failed = await runner.execute({ name: 'run-me' }, { agent, signal: new AbortController().signal })
    expect(failed.ok).toBe(false)
    expect(h.service().state(root).scripts[0].lastUsedFold).toBe(0)
    h.executeResult.isError = false
    h.executeResult.text = 'ok'
    const ok = await runner.execute({ name: 'run-me' }, { agent, signal: new AbortController().signal })
    expect(ok.ok).toBe(true)
    expect(h.service().state(root).scripts[0].lastUsedFold).toBe(1)
  })
})

describe('W138 item 8: analyze_tools stops being advertised and validates before marking', () => {
  it('removes the analysis group and never offers analyze_tools to a model step', async () => {
    const h = await mount()
    const catalog = resolveToolGroups(undefined)
    expect(catalog.byId.has('analysis')).toBe(false)
    const entry = h.registered.get(ANALYZE_TOOLS_TOOL)
    if (entry?.when !== undefined) {
      const agent = h.addAgent(rootSession('a-hidden', 'orchestrator', h.clock))
      expect(await entry.when({ agent })).toBe(false)
    } else {
      expect(entry).toBeUndefined()
    }
  })

  it('does not write a maintenance marker when validation refuses the proposal', async () => {
    const h = await mount({
      analysisPlanner: async () => JSON.stringify({ detach: ['core'], note: 'bad' }),
    })
    const cleanRoot = rootSession('a-invalid', 'orchestrator', h.clock)
    const agent = h.addAgent(cleanRoot)
    const result = await h.service().analyze(agent, { scope: 'warden' })
    expect(result.ok).toBe(false)
    expect(result.refusal?.code).toBe('plan_invalid')
    expect(cleanRoot.events.some((event: FakeEvent) => event.type === MAINTENANCE_EVENT)).toBe(false)
  })
})

describe('W138 item 9: automatic runs use the manual tool eligible seats', () => {
  it('never runs the automatic optimizer on non-root seats', async () => {
    const h = await mount({
      document: { toolOptimization: { minSchemaChars: 0, cooldownMs: 0 } },
      planner: async () => JSON.stringify({ note: 'nothing' }),
    })
    for (const seat of ['jarvis', 'librarian']) {
      const root = rootSession(`seat-${seat}`, seat, h.clock)
      h.addAgent(root)
      h.emit(root, 'compaction/end', { compactionId: `fold-${seat}` })
    }
    await h.flush()
    expect(h.plannerCalls).toHaveLength(0)

    const root = rootSession('seat-orchestrator', 'orchestrator', h.clock)
    h.addAgent(root)
    h.emit(root, 'compaction/end', { compactionId: 'fold-ok' })
    await h.flush()
    expect(h.plannerCalls).toHaveLength(1)
  })
})

describe('W138 item 10: MCP changes roll back on later failure', () => {
  it('does not touch MCP when a required tool-group seam is missing', async () => {
    const h = await mount({
      mcpRows: [{ id: 'hub', state: 'available', mode: 'on-demand', enabled: true, toolCount: 2 }],
    })
    const root = rootSession('mcp-precheck', 'orchestrator', h.clock)
    const agent = h.addAgent(root)
    const registry = (globalThis as Record<symbol, unknown>)[Symbol.for('dsh.enpoi.toolGroupControl')] as
      | WeakMap<object, Map<string, unknown>>
      | undefined
    registry?.delete(h.ctx)
    const result = await h.service().optimize(agent, {
      trigger: 'manual',
      plan: { attach: ['sessions'], mcpMount: ['hub'] },
    })
    expect(result.ok).toBe(false)
    expect(h.mcpCalls).toEqual([])
    expect(h.mcpRows[0]!.state).toBe('available')
  })

  it('rolls back MCP mounts when the tool-group apply fails', async () => {
    const h = await mount({
      mcpRows: [{ id: 'hub', state: 'available', mode: 'on-demand', enabled: true, toolCount: 2 }],
      throwGroupControl: true,
    })
    const root = rootSession('mcp-rollback', 'orchestrator', h.clock)
    const agent = h.addAgent(root)
    const result = await h.service().optimize(agent, {
      trigger: 'manual',
      plan: { attach: ['sessions'], mcpMount: ['hub'] },
    })
    expect(result.ok).toBe(false)
    expect(h.mcpCalls).toEqual([{ op: 'mount', id: 'hub' }, { op: 'unmount', id: 'hub' }])
    expect(h.mcpRows[0]!.state).toBe('available')
  })

  it('rolls back earlier MCP operations when a later mount fails', async () => {
    const h = await mount({
      mcpRows: [
        { id: 'hub', state: 'available', mode: 'on-demand', enabled: true, toolCount: 2 },
        { id: 'bad', state: 'available', mode: 'on-demand', enabled: true, toolCount: 2 },
      ],
      failMountIds: ['bad'],
    })
    const root = rootSession('mcp-partial', 'orchestrator', h.clock)
    const agent = h.addAgent(root)
    const result = await h.service().optimize(agent, {
      trigger: 'manual',
      plan: { mcpMount: ['hub', 'bad'] },
    })
    expect(result.ok).toBe(false)
    expect(h.mcpRows.find(row => row.id === 'hub')!.state).toBe('available')
    expect(h.mcpRows.find(row => row.id === 'bad')!.state).toBe('available')
  })
})

describe('W138 item 11: failed runs record route and size telemetry', () => {
  it('records route and schema metrics on an automatic failure', async () => {
    const h = await mount({
      document: { toolOptimization: { route: 'chain:free', minSchemaChars: 0, cooldownMs: 0 } },
      planner: async () => { throw new Error('provider exploded') },
    })
    const root = rootSession('t-fail', 'orchestrator', h.clock)
    h.addAgent(root)
    h.emit(root, 'compaction/end', { compactionId: 'f1' })
    await h.flush()
    expect(h.plannerCalls).toHaveLength(1)
    const telemetry = root.events.find((event: FakeEvent) => event.type === 'tool-optimization/telemetry')
    expect(telemetry?.data).toMatchObject({
      ok: false,
      trigger: 'after-fold',
      route: 'chain:free',
      beforeTools: expect.any(Number),
      afterTools: expect.any(Number),
      beforeSchemaChars: expect.any(Number),
      afterSchemaChars: expect.any(Number),
    })
  })
})

describe('planner call shape', () => {
  it('asks the exact route for its lowest reasoning effort', async () => {
    const seen: any[] = []
    const llm = {
      prepareCall: async (_config: unknown, _signal: unknown, configure: (controls: object, model: object) => object) =>
        configure({}, { reasoning: { efforts: [{ id: 'low' }, { id: 'high' }] } }),
      stream: (options: unknown) => {
        seen.push(options)
        return (async function* () { throw new Error('stop here') })()
      },
    }
    const planner = createLlmPlanner(
      { get: (name: string) => name === 'llm' ? llm : undefined } as never,
      { ...DEFAULT_TOOL_OPTIMIZATION_SETTINGS, failoverRounds: 1 },
    )
    await expect(planner({} as PlannerInput, { provider: 'main', model: 'big', chain: 'work' })).rejects.toThrow()
    expect(seen).toHaveLength(1)
    expect(seen[0]).toMatchObject({ provider: 'main', model: 'big', chain: 'work', reasoningEffort: 'low', operatorReasoningEffort: null })
    expect(seen[0].selectMemberEffort({ reasoning: { efforts: [{ id: 'minimal' }] } })).toBe('minimal')
    expect(seen[0].temperature).toBeUndefined()
  })
})

describe('waking request after a fold', () => {
  const wake = async (h: any, agent: any, extra: Record<string, unknown> = {}) => await h.ctx.gate('agent/pre-step', { agent, ...extra })

  it('waits for the plan and carries the notice and the new tools itself', async () => {
    const h = await mount({
      document: { toolOptimization: { trigger: 'next-turn', minSchemaChars: 0, cooldownMs: 0 } },
      planner: async () => JSON.stringify({ attach: ['sessions'] }),
    })
    const user = { id: 'u1' }
    h.ctx.on('agent/pre-step', async () => ({ kind: 'enter', messages: [user] }))
    const root = rootSession('wake', 'orchestrator', h.clock)
    const agent = h.addAgent(root)
    h.emit(root, 'compaction/end', { compactionId: 'f1' })
    await h.flush()
    expect(h.plannerCalls).toHaveLength(0)
    const decision = await wake(h, agent)
    expect(h.plannerCalls).toHaveLength(1)
    expect(h.groupCalls).toHaveLength(1)
    expect(decision.toolsChanged).toBe(true)
    expect(decision.messages).toHaveLength(2)
    expect(decision.messages[0].source.kind).toBe('tool-optimization')
    expect(decision.messages[1]).toBe(user)
    expect(root.events.some((event: FakeEvent) => event.type === 'user/message')).toBe(false)
    expect(await wake(h, agent)).toEqual({ kind: 'enter', messages: [user] })
    expect(h.plannerCalls).toHaveLength(1)
  })

  it('continues unchanged when the plan is slower than wakeTimeoutMs, and ignores the late plan', async () => {
    let release: ((value: unknown) => void) | undefined
    const h = await mount({
      document: { toolOptimization: { trigger: 'next-turn', minSchemaChars: 0, cooldownMs: 0, wakeTimeoutMs: 20 } },
      planner: async () => await new Promise(resolve => { release = resolve }),
    })
    h.ctx.on('agent/pre-step', async () => ({ kind: 'enter', messages: [{ id: 'u1' }] }))
    const root = rootSession('wake-slow', 'orchestrator', h.clock)
    const agent = h.addAgent(root)
    h.emit(root, 'compaction/end', { compactionId: 'f1' })
    expect(await wake(h, agent)).toEqual({ kind: 'enter', messages: [{ id: 'u1' }] })
    release?.(JSON.stringify({ attach: ['sessions'] }))
    await new Promise(resolve => setTimeout(resolve, 10))
    expect(h.groupCalls).toHaveLength(0)
  })

  it('stops waiting when the user cancels the turn', async () => {
    const h = await mount({
      document: { toolOptimization: { trigger: 'next-turn', minSchemaChars: 0, cooldownMs: 0 } },
      planner: async () => await new Promise(() => {}),
    })
    h.ctx.on('agent/pre-step', async () => ({ kind: 'enter', messages: [{ id: 'u1' }] }))
    const root = rootSession('wake-cancel', 'orchestrator', h.clock)
    const agent = h.addAgent(root)
    h.emit(root, 'compaction/end', { compactionId: 'f1' })
    const controller = new AbortController()
    setTimeout(() => { controller.abort() }, 10)
    expect((await wake(h, agent, { signal: controller.signal })).toolsChanged).toBeUndefined()
    expect(h.groupCalls).toHaveLength(0)
  })

  it('handles a fold that completes inside the same pre-step', async () => {
    const h = await mount({
      document: { toolOptimization: { trigger: 'next-turn', minSchemaChars: 0, cooldownMs: 0 } },
      planner: async () => JSON.stringify({ attach: ['sessions'] }),
    })
    const root = rootSession('wake-inner', 'orchestrator', h.clock)
    const agent = h.addAgent(root)
    h.ctx.on('agent/pre-step', async () => {
      h.emit(root, 'compaction/end', { compactionId: 'f1' })
      return { kind: 'enter', messages: [] }
    })
    expect((await wake(h, agent, { step: 2 })).toolsChanged).toBe(true)
  })
})

describe('W138 follow-up 4: one automatic run in flight per session', () => {
  it('skips a second automatic trigger with telemetry while the first planner call is pending', async () => {
    const pending: Array<(value: unknown) => void> = []
    const h = await mount({
      document: { toolOptimization: { minSchemaChars: 0, cooldownMs: 0 } },
      planner: async () => await new Promise(resolve => { pending.push(resolve) }),
    })
    const root = rootSession('overlap', 'orchestrator', h.clock)
    const agent = h.addAgent(root)
    h.emit(root, 'compaction/end', { compactionId: 'f1' })
    await h.flush()
    expect(h.plannerCalls).toHaveLength(1)

    h.emit(root, 'compaction/end', { compactionId: 'f2' })
    await h.flush()
    expect(h.plannerCalls).toHaveLength(1)
    const skipped = root.events.filter((event: FakeEvent) => event.type === 'tool-optimization/telemetry')
      .find((event: FakeEvent) => (event.data as any).skipped === 'run-in-flight')
    expect(skipped?.data).toMatchObject({ ok: true, changed: false, skipped: 'run-in-flight', modelCall: false })

    // Manual optimize_tools is not blocked by the running automatic call.
    const manual = await h.service().optimize(agent, { trigger: 'manual', plan: { attach: ['fleet'] } })
    expect(manual.ok).toBe(true)
    expect(manual.changed).toBe(true)
    expect(h.attachedRef.attached).toEqual(['fleet'])

    pending.shift()!(JSON.stringify({ note: 'none' }))
    await new Promise(resolve => setTimeout(resolve, 0))
    await new Promise(resolve => setTimeout(resolve, 0))
    h.clock.now += 1_000
    h.attachedRef.attached = ['fleet', 'sessions']
    h.emit(root, 'tool-groups/change', { attached: ['fleet', 'sessions'] })
    h.emit(root, 'compaction/end', { compactionId: 'f3' })
    await h.flush()
    expect(h.plannerCalls).toHaveLength(2)
    pending.shift()!(JSON.stringify({ note: 'none' }))
    await new Promise(resolve => setTimeout(resolve, 0))
  })

  it('releases the in-flight slot after a failure and after session disposal', async () => {
    let calls = 0
    const pending: Array<(value: unknown) => void> = []
    const h = await mount({
      document: { toolOptimization: { minSchemaChars: 0, cooldownMs: 0 } },
      planner: async () => {
        calls += 1
        if (calls === 1) throw new Error('planner exploded')
        return await new Promise(resolve => { pending.push(resolve) })
      },
    })
    const root = rootSession('release', 'orchestrator', h.clock)
    const agent = h.addAgent(root)
    h.emit(root, 'compaction/end', { compactionId: 'f1' })
    await h.flush()
    expect(calls).toBe(1)
    h.clock.now += 1_000
    h.attachedRef.attached = ['fleet']
    h.emit(root, 'tool-groups/change', { attached: ['fleet'] })
    h.emit(root, 'compaction/end', { compactionId: 'f2' })
    await h.flush()
    expect(calls).toBe(2)

    // Disposing while the second run is pending releases the slot.
    h.ctx.fire('session/disposed', root)
    pending.shift()!(JSON.stringify({ note: 'none' }))
    await new Promise(resolve => setTimeout(resolve, 0))
    h.clock.now += 1_000
    h.emit(root, 'compaction/end', { compactionId: 'f3' })
    await h.flush()
    expect(calls).toBe(3)
    pending.shift()!(JSON.stringify({ note: 'none' }))
    await new Promise(resolve => setTimeout(resolve, 0))
  })
})

describe('W138 follow-up 5: validate and apply against fresh state after planning', () => {
  it('drops an older automatic plan as stale when a manual attach and script creation run during its call', async () => {
    const pending: Array<(value: unknown) => void> = []
    const h = await mount({
      document: { toolOptimization: { minSchemaChars: 0, cooldownMs: 0 } },
      planner: async () => await new Promise(resolve => { pending.push(resolve) }),
    })
    const root = rootSession('fresh-manual', 'orchestrator', h.clock)
    const agent = h.addAgent(root)
    h.emit(root, 'compaction/end', { compactionId: 'f1' })
    await h.flush()
    expect(h.plannerCalls).toHaveLength(1)

    const manual = await h.service().optimize(agent, {
      trigger: 'manual',
      plan: {
        attach: ['fleet'],
        createScript: [{ name: 'manual-script', description: 'Manual', language: 'bash', body: 'echo manual' }],
      },
    })
    expect(manual.ok).toBe(true)
    expect(h.attachedRef.attached).toEqual(['fleet'])
    expect(h.service().state(root).scripts.map((item: any) => item.name)).toEqual(['manual-script'])

    pending.shift()!(JSON.stringify({
      attach: ['sessions'],
      createSkill: [{ name: 'auto-skill', description: 'Auto', body: 'auto body' }],
      note: 'auto',
    }))
    await new Promise(resolve => setTimeout(resolve, 0))
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(h.attachedRef.attached).toEqual(['fleet'])
    const state = h.service().state(root)
    expect(state.skills).toEqual([])
    expect(state.scripts.map((item: any) => item.name)).toEqual(['manual-script'])
    const skipped = root.events.filter((event: FakeEvent) => event.type === 'tool-optimization/telemetry')
      .find((event: FakeEvent) => (event.data as any).skipped === 'stale-manual')
    expect(skipped?.data).toMatchObject({ ok: true, changed: false, skipped: 'stale-manual' })
  })

  it('applies nothing when the optimizer is disabled during the call', async () => {
    const pending: Array<(value: unknown) => void> = []
    const h = await mount({
      document: { toolOptimization: { minSchemaChars: 0, cooldownMs: 0 } },
      planner: async () => await new Promise(resolve => { pending.push(resolve) }),
    })
    const root = rootSession('fresh-disabled', 'orchestrator', h.clock)
    h.addAgent(root)
    h.emit(root, 'compaction/end', { compactionId: 'f1' })
    await h.flush()
    expect(h.plannerCalls).toHaveLength(1)
    h.document.toolOptimization = { minSchemaChars: 0, cooldownMs: 0, enabled: false }

    pending.shift()!(JSON.stringify({
      attach: ['sessions'],
      createSkill: [{ name: 'auto-skill', description: 'Auto', body: 'auto body' }],
    }))
    await new Promise(resolve => setTimeout(resolve, 0))
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(h.groupCalls).toHaveLength(0)
    expect(h.attachedRef.attached).toEqual([])
    expect(h.service().state(root).skills).toEqual([])
    expect(root.events.some((event: FakeEvent) => event.type === 'user/message')).toBe(false)
  })

  it('applies nothing when the session is disposed during the call', async () => {
    const pending: Array<(value: unknown) => void> = []
    const h = await mount({
      document: { toolOptimization: { minSchemaChars: 0, cooldownMs: 0 } },
      planner: async () => await new Promise(resolve => { pending.push(resolve) }),
    })
    const root = rootSession('fresh-disposed', 'orchestrator', h.clock)
    h.addAgent(root)
    h.emit(root, 'compaction/end', { compactionId: 'f1' })
    await h.flush()
    expect(h.plannerCalls).toHaveLength(1)
    h.ctx.fire('session/disposed', root)

    pending.shift()!(JSON.stringify({
      attach: ['sessions'],
      createSkill: [{ name: 'auto-skill', description: 'Auto', body: 'auto body' }],
    }))
    await new Promise(resolve => setTimeout(resolve, 0))
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(h.groupCalls).toHaveLength(0)
    expect(h.attachedRef.attached).toEqual([])
    expect(h.service().state(root).skills).toEqual([])
    expect(root.events.some((event: FakeEvent) => event.type === 'user/message')).toBe(false)
  })

  it('keeps a manual script written during an apply await (fresh re-read right before the item write)', async () => {
    const baseDocument = { toolOptimization: { minSchemaChars: 0, cooldownMs: 0 } }
    let root: any
    const h = await mount({
      document: baseDocument,
      mcpRows: [{ id: 'hub', state: 'available', mode: 'on-demand', enabled: true, toolCount: 2 }],
      onMcpMount: async () => {
        root.append('tool-optimization/state', {
          version: 1,
          skills: [],
          scripts: [{ name: 'race-script', description: 'Race', language: 'bash', body: 'echo race', createdFold: 0, lastUsedFold: 0 }],
        }, { ignorable: true })
      },
      planner: async () => JSON.stringify({
        mcpMount: ['hub'],
        createSkill: [{ name: 'auto-skill', description: 'Auto', body: 'auto body' }],
      }),
    })
    root = rootSession('fresh-await', 'orchestrator', h.clock)
    h.addAgent(root)
    h.emit(root, 'compaction/end', { compactionId: 'f1' })
    await h.flush()
    await new Promise(resolve => setTimeout(resolve, 0))
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(h.mcpCalls).toEqual([{ op: 'mount', id: 'hub' }])
    const state = h.service().state(root)
    expect(state.skills.map((item: any) => item.name)).toEqual(['auto-skill'])
    expect(state.scripts.map((item: any) => item.name)).toEqual(['race-script'])
  })
})

describe('W138 follow-up 6: one total deadline across all outer planner rounds', () => {
  it('does not reset timeoutMs for each retry round', async () => {
    let calls = 0
    const ctx: any = {
      get: (name: string) => name === 'llm' ? {
        stream() {
          calls += 1
          const myCall = calls
          return {
            [Symbol.asyncIterator]() {
              let emitted = false
              return {
                async next() {
                  if (myCall === 1) {
                    if (emitted) return { done: true as const, value: undefined }
                    emitted = true
                    await new Promise(resolve => setTimeout(resolve, 800))
                    return { done: false as const, value: { type: 'finish', reason: { kind: 'stop' } } }
                  }
                  return await new Promise<never>(() => {})
                },
                async return() { return { done: true as const, value: undefined } },
              }
            },
          }
        },
      } : undefined,
    }
    const settings = readToolOptimizationSettings({ toolOptimization: { timeoutMs: 1_000, failoverRounds: 2 } })
    const planner = createLlmPlanner(ctx, settings)
    vi.useFakeTimers()
    try {
      let outcome: { ok: boolean; error?: unknown } | undefined
      const pending = planner({} as PlannerInput, { provider: '', model: '', chain: 'free' })
        .then(value => { outcome = { ok: true, error: value }; return outcome }, error => { outcome = { ok: false, error }; return outcome })
      await vi.advanceTimersByTimeAsync(1_050)
      await Promise.resolve()
      await Promise.resolve()
      expect(outcome).toBeDefined()
      expect(outcome?.ok).toBe(false)
      expect((outcome?.error as { code?: string }).code).toBe('TIMEOUT')
      await vi.advanceTimersByTimeAsync(2_000)
      await pending
      expect(calls).toBe(2)
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('W138 follow-up 7: disposed session identity is object-scoped, not id-scoped', () => {
  it('lets a resumed session with the same id run manual and automatic runs while the old run applies nothing', async () => {
    const pending: Array<(value: unknown) => void> = []
    const h = await mount({
      document: { toolOptimization: { minSchemaChars: 0, cooldownMs: 0 } },
      planner: async () => await new Promise(resolve => { pending.push(resolve) }),
    })
    const oldRoot = rootSession('reused-id', 'orchestrator', h.clock)
    h.addAgent(oldRoot)
    h.emit(oldRoot, 'compaction/end', { compactionId: 'old-fold' })
    await h.flush()
    expect(h.plannerCalls).toHaveLength(1)

    h.ctx.fire('session/disposed', oldRoot)
    const newRoot = rootSession('reused-id', 'orchestrator', h.clock)
    const newAgent = h.addAgent(newRoot)

    const manual = await h.service().optimize(newAgent, { trigger: 'manual', plan: { attach: ['sessions'] } })
    expect(manual.ok).toBe(true)
    expect(manual.changed).toBe(true)
    expect(h.attachedRef.attached).toEqual(['sessions'])

    const oldEventsBefore = oldRoot.events.length
    pending.shift()!(JSON.stringify({
      attach: ['debug'],
      createSkill: [{ name: 'old-skill', description: 'Old', body: 'old body' }],
    }))
    await new Promise(resolve => setTimeout(resolve, 0))
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(oldRoot.events.length).toBe(oldEventsBefore)
    expect(h.attachedRef.attached).toEqual(['sessions'])
    expect(h.service().state(newRoot).skills).toEqual([])

    h.clock.now += 1_000
    h.attachedRef.attached = ['sessions', 'fleet']
    h.emit(newRoot, 'tool-groups/change', { attached: ['sessions', 'fleet'] })
    h.emit(newRoot, 'compaction/end', { compactionId: 'new-fold' })
    await h.flush()
    expect(h.plannerCalls).toHaveLength(2)
    pending.shift()!(JSON.stringify({
      createSkill: [{ name: 'new-skill', description: 'New', body: 'new body' }],
    }))
    await new Promise(resolve => setTimeout(resolve, 0))
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(h.service().state(newRoot).skills.map((item: any) => item.name)).toEqual(['new-skill'])
    const telemetry = newRoot.events.find((event: FakeEvent) => event.type === 'tool-optimization/telemetry')
    expect(telemetry?.data).toMatchObject({ ok: true, changed: true })
  })

  it('keeps an active reset window across disposal and drops it once expired', async () => {
    let calls = 0
    const h = await mount({
      document: {
        toolOptimization: { route: 'chain:free', minSchemaChars: 0, cooldownMs: 0, freeUnavailableCooldownMs: 60_000 },
      },
      planner: async () => {
        calls += 1
        throw Object.assign(new Error('all route links failed'), { code: MODEL_CHAIN_EXHAUSTED_CODE })
      },
    })
    const oldRoot = rootSession('reset-reuse', 'orchestrator', h.clock)
    h.addAgent(oldRoot)
    h.emit(oldRoot, 'compaction/end', { compactionId: 'old-fold' })
    await h.flush()
    expect(calls).toBe(1)
    h.ctx.fire('session/disposed', oldRoot)

    const newRoot = rootSession('reset-reuse', 'orchestrator', h.clock)
    h.addAgent(newRoot)
    h.emit(newRoot, 'compaction/end', { compactionId: 'new-fold' })
    await h.flush()
    expect(calls).toBe(1)
    const skipped = newRoot.events.find((event: FakeEvent) => event.type === 'tool-optimization/telemetry')
    expect(skipped?.data).toMatchObject({ skipped: 'reset-window', modelCall: false })

    h.clock.now += 60_000
    h.emit(newRoot, 'compaction/end', { compactionId: 'after-reset' })
    await h.flush()
    expect(calls).toBe(2)
  })
})
