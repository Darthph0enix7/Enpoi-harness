/**
 * W139 fixes for the tool-optimization audit:
 * 1. pre-planner payback gate with measured session inputs,
 * 2. automatic plan projection check before any apply / notice,
 * 3. per-session apply serialization, fresh revalidation, manual staling and
 *    transactional rollback across concurrent MCP/group changes.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { apply, type ToolOptimizationSeams } from '../src/index.ts'
import type { PlannerInput } from '../src/prompt.ts'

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

interface ExtraTool {
  name: string
  description?: string
  parameters?: unknown
}

interface MountOptions {
  document?: Record<string, unknown>
  planner?: (input: PlannerInput, route: { provider: string; model: string; chain?: string }) => Promise<unknown>
  extraTools?: readonly ExtraTool[]
  mcpRows?: { id: string; state: string; mode: string; enabled: boolean; toolCount: number }[]
  onMcpMount?: (id: string) => void | Promise<void>
  throwGroupControl?: boolean
}

async function mount(options: MountOptions = {}) {
  const ctx = createFakeCtx()
  const clock = { now: 1_000_000 }
  const document: Record<string, unknown> = options.document ?? {}
  // These suites exercise the background mode unless a test names its trigger.
  document['toolOptimization'] = { trigger: 'after-fold', ...document['toolOptimization'] as Record<string, unknown> | undefined }
  const registered = new Map<string, { definition: any; when?: (context: any) => boolean | Promise<boolean> }>()
  const tools = {
    register(definition: any, registration: { when?: (context: any) => boolean | Promise<boolean> } = {}) {
      registered.set(definition.name, { definition, when: registration.when })
      return () => {}
    },
    schemas(scope?: any, toolSet?: { names?: readonly string[] }) {
      const entries = toolSet?.names === undefined
        ? [...registered.values()]
        : toolSet.names.map(name => registered.get(name)).filter((entry): entry is { definition: any } => entry !== undefined)
      return entries.map(entry => ({
        name: entry.definition.name,
        description: entry.definition.description ?? '',
        parameters: entry.definition.parameters,
      }))
    },
    definitions(scope?: any, toolSet?: { names?: readonly string[] }) {
      const entries = toolSet?.names === undefined
        ? [...registered.values()]
        : toolSet.names.map(name => registered.get(name)).filter((entry): entry is { definition: any } => entry !== undefined)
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
    async execute() { return { results: [] } },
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
  const sections = new Map<string, any>()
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
  ctx.gets['diagnostics'] = { report: () => {} }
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
    log: (line: string) => { lines.push(line) },
    now: () => clock.now,
    schedule: (task) => { scheduledTasks.push(task) },
  }
  apply(ctx, {}, seams)
  const groupCalls: Array<{ attach?: readonly string[]; detach?: readonly string[] }> = []
  installToolGroupHandler(ctx, 'orchestrator', attachedRef, groupCalls, { throwOnCall: options.throwGroupControl === true })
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
    ctx, clock, document, registered, sections, tools, mcpRows, mcpCalls, attachedRef, projections,
    groupCalls, plannerCalls, lines, addAgent, emit, flush, agents,
    service: () => ctx.gets['toolOptimization'] as any,
  }
}

function createFakeCtx() {
  const gets: Record<string, unknown> = {}
  const handlers = new Map<string, Array<(...args: any[]) => any>>()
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
  }
  ctx[Context.root] = ctx
  return ctx
}

function rootSession(id: string, clock?: { now: number }) {
  return fakeSession(id, { agentPreset: 'orchestrator' }, clock)
}

function seedMeasuredHistory(
  root: any,
  options: { requests: number; promptTokens: number; outputTokens?: number; folds?: number },
): void {
  const outputTokens = options.outputTokens ?? 10
  for (let index = 0; index < options.requests; index += 1) {
    root.append('assistant/message', {
      turn: 1,
      step: index + 1,
      message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }] },
      stream: [],
      usage: {
        inputTokens: options.promptTokens,
        outputTokens,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
      },
    }, { ignorable: true })
  }
  for (let index = 0; index < (options.folds ?? 1); index += 1) {
    root.append('compaction/end', { compactionId: `seed-fold-${String(index)}` }, { ignorable: true })
  }
}

function bigFleetTools(charsPerTool = 12_500): ExtraTool[] {
  return ['send_message', 'list_agents', 'wait_agent', 'interrupt_agent'].map(name => ({
    name,
    description: `${name} ${'x'.repeat(charsPerTool)}`,
    parameters: { type: 'object', properties: {} },
  }))
}

function bigDebugTools(charsPerTool = 30_000): ExtraTool[] {
  return ['diagnostics_report', 'session_debug', 'session_event_trace', 'session_trace', 'fast_report'].map(name => ({
    name,
    description: `${name} ${'y'.repeat(charsPerTool)}`,
    parameters: { type: 'object', properties: {} },
  }))
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

function telemetryEvents(root: any): FakeEvent[] {
  return root.events.filter((event: FakeEvent) => event.type === 'tool-optimization/telemetry')
}

afterEach(() => {
  vi.useRealTimers()
})

describe('W139 point 1: pre-planner payback gate', () => {
  it('skips a large schema with no removable tools and records why', async () => {
    const h = await mount({
      document: { toolOptimization: { minSchemaChars: 100, cooldownMs: 0 } },
      planner: async () => JSON.stringify({ note: 'unreachable' }),
    })
    const root = rootSession('payback-no-removable', h.clock)
    h.addAgent(root)
    seedMeasuredHistory(root, { requests: 10, promptTokens: 1_000 })
    h.emit(root, 'compaction/end', { compactionId: 'f1' })
    await h.flush()
    expect(h.plannerCalls).toHaveLength(0)
    const telemetry = telemetryEvents(root)
    expect(telemetry[telemetry.length - 1]!.data).toMatchObject({ ok: true, changed: false, modelCall: false })
    expect((telemetry[telemetry.length - 1]!.data as any).skipped).toMatch(/no-payback|no-plausible-gain/)
  })

  it('skips an unused attached group whose saving cannot cover the planner cost', async () => {
    const h = await mount({
      document: { toolOptimization: { minSchemaChars: 50_000, cooldownMs: 0 } },
      extraTools: bigFleetTools(50),
      mcpRows: [],
      planner: async () => JSON.stringify({ note: 'unreachable' }),
    })
    const root = rootSession('payback-small-saving', h.clock)
    h.addAgent(root)
    seedMeasuredHistory(root, { requests: 1, promptTokens: 100_000, outputTokens: 10 })
    h.attachedRef.attached = ['fleet']
    h.emit(root, 'tool-groups/change', { attached: ['fleet'] })
    h.emit(root, 'compaction/end', { compactionId: 'f1' })
    await h.flush()
    expect(h.plannerCalls).toHaveLength(0)
    const last = telemetryEvents(root).at(-1)!.data as any
    expect(last.skipped).toBe('no-payback')
    expect(last.paybackReason).toBe('cost-exceeds-saving')
    expect(last.payback?.totalCostTokens ?? 0).toBeGreaterThan(last.payback?.expectedSavingTokens ?? 0)
    expect(last.payback?.cachedInputDiscount).toBe(0.1)
    // The fold already discarded the cached prefix: no rewrite is charged.
    expect(last.payback?.cacheRewriteTokens).toBe(0)
    expect(last.payback?.plannerInputTokens ?? 0).toBeGreaterThan(0)
  })

  it('optimizes after a fold of a large session: the fold, not the plan, pays for the cache rewrite', async () => {
    const h = await mount({
      document: { toolOptimization: { cooldownMs: 0 } },
      extraTools: bigFleetTools(4_000),
      planner: async () => JSON.stringify({ detach: ['fleet'], note: 'unused' }),
    })
    const root = rootSession('payback-large-session', h.clock)
    h.addAgent(root)
    // Measured shape of the live session that skipped every fold: ~500k-token
    // prompts, ~28 requests per fold, ~15k removable schema characters.
    seedMeasuredHistory(root, { requests: 28, promptTokens: 500_000, outputTokens: 10 })
    h.attachedRef.attached = ['fleet']
    h.emit(root, 'tool-groups/change', { attached: ['fleet'] })
    h.emit(root, 'compaction/end', { compactionId: 'f1' })
    await h.flush()
    expect(h.plannerCalls).toHaveLength(1)
    expect(h.attachedRef.attached).toEqual([])
    expect((telemetryEvents(root).at(-1)!.data as any).changed).toBe(true)
  })

  it('refuses a plan that arrives after a request has warmed the cache again', async () => {
    let root: any
    const h = await mount({
      document: { toolOptimization: { cooldownMs: 0 } },
      extraTools: bigFleetTools(4_000),
      planner: async () => {
        root.append('assistant/message', {
          turn: 2, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }] }, stream: [],
          usage: { inputTokens: 200_000, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0 },
        }, { ignorable: true })
        return JSON.stringify({ detach: ['fleet'], note: 'late' })
      },
    })
    root = rootSession('payback-late-plan', h.clock)
    h.addAgent(root)
    seedMeasuredHistory(root, { requests: 28, promptTokens: 500_000, outputTokens: 10 })
    h.attachedRef.attached = ['fleet']
    h.emit(root, 'tool-groups/change', { attached: ['fleet'] })
    h.emit(root, 'compaction/end', { compactionId: 'f1' })
    await h.flush()
    expect(h.plannerCalls).toHaveLength(1)
    expect(h.attachedRef.attached).toEqual(['fleet'])
    expect((telemetryEvents(root).at(-1)!.data as any).reason).toMatch(/pay back/i)
    // Losing that race is not a verdict on the surface: the next fold retries.
    seedMeasuredHistory(root, { requests: 28, promptTokens: 200_000, outputTokens: 10, folds: 0 })
    h.emit(root, 'compaction/end', { compactionId: 'f2' })
    await h.flush()
    expect(h.plannerCalls).toHaveLength(2)
  })

  it('admits the planner when the measured payback estimate is positive', async () => {
    const h = await mount({
      document: { toolOptimization: { minSchemaChars: 100, cooldownMs: 0 } },
      extraTools: bigFleetTools(12_500),
      planner: async () => JSON.stringify({ note: 'ok' }),
    })
    const root = rootSession('payback-positive', h.clock)
    h.addAgent(root)
    seedMeasuredHistory(root, { requests: 50, promptTokens: 1_000, outputTokens: 10 })
    h.attachedRef.attached = ['fleet']
    h.emit(root, 'tool-groups/change', { attached: ['fleet'] })
    h.emit(root, 'compaction/end', { compactionId: 'f1' })
    await h.flush()
    expect(h.plannerCalls).toHaveLength(1)
  })
})

describe('W139 point 2: automatic plan must reduce the schema before apply', () => {
  it('refuses an automatic plan that grows the tool list and adds no notice', async () => {
    const h = await mount({
      document: { toolOptimization: { minSchemaChars: 100, cooldownMs: 0 } },
      extraTools: [...bigFleetTools(12_500), ...bigDebugTools(30_000)],
      planner: async () => JSON.stringify({ attach: ['debug'], note: 'bigger surface' }),
    })
    const root = rootSession('plan-grows', h.clock)
    h.addAgent(root)
    seedMeasuredHistory(root, { requests: 50, promptTokens: 1_000, outputTokens: 10 })
    h.attachedRef.attached = ['fleet']
    h.emit(root, 'tool-groups/change', { attached: ['fleet'] })
    h.emit(root, 'compaction/end', { compactionId: 'f1' })
    await h.flush()
    expect(h.plannerCalls).toHaveLength(1)
    expect(h.groupCalls).toHaveLength(0)
    expect(h.attachedRef.attached).toEqual(['fleet'])
    expect(root.events.some((event: FakeEvent) => event.type === 'user/message')).toBe(false)
    const last = telemetryEvents(root).at(-1)!.data as any
    expect(last.ok).toBe(false)
    expect(last.reason).toMatch(/pay back|does not reduce/i)
  })

  it('does not pay for the planner again after a refused plan while the tool list is unchanged', async () => {
    const h = await mount({
      document: { toolOptimization: { minSchemaChars: 100, cooldownMs: 0 } },
      extraTools: [...bigFleetTools(12_500), ...bigDebugTools(30_000)],
      planner: async () => JSON.stringify({ attach: ['debug'], note: 'bigger surface' }),
    })
    const root = rootSession('plan-refused-once', h.clock)
    h.addAgent(root)
    seedMeasuredHistory(root, { requests: 50, promptTokens: 1_000, outputTokens: 10 })
    h.attachedRef.attached = ['fleet']
    h.emit(root, 'tool-groups/change', { attached: ['fleet'] })
    h.emit(root, 'compaction/end', { compactionId: 'f1' })
    await h.flush()
    expect(h.plannerCalls).toHaveLength(1)
    seedMeasuredHistory(root, { requests: 50, promptTokens: 1_000, outputTokens: 10 })
    h.emit(root, 'compaction/end', { compactionId: 'f2' })
    await h.flush()
    expect(h.plannerCalls).toHaveLength(1)
  })

  it('still applies an automatic plan that reduces the schema enough to pay back', async () => {
    const h = await mount({
      document: { toolOptimization: { minSchemaChars: 100, cooldownMs: 0 } },
      extraTools: bigFleetTools(12_500),
      planner: async () => JSON.stringify({ detach: ['fleet'], note: 'focus surface' }),
    })
    const root = rootSession('plan-shrinks', h.clock)
    h.addAgent(root)
    seedMeasuredHistory(root, { requests: 50, promptTokens: 1_000, outputTokens: 10 })
    h.attachedRef.attached = ['fleet']
    h.emit(root, 'tool-groups/change', { attached: ['fleet'] })
    h.emit(root, 'compaction/end', { compactionId: 'f1' })
    await h.flush()
    expect(h.plannerCalls).toHaveLength(1)
    expect(h.groupCalls).toEqual([{ detach: ['fleet'], rebuildPresentation: true }])
    expect(h.attachedRef.attached).toEqual([])
    expect(root.events.some((event: FakeEvent) => event.type === 'user/message')).toBe(true)
  })
})

describe('W139 point 3: serialized apply, freshness and rollback', () => {
  it('serializes a manual apply behind a slow automatic apply without blocking the planner', async () => {
    const gate = deferred<void>()
    let hookStarted!: () => void
    const started = new Promise<void>(resolve => { hookStarted = resolve })
    const h = await mount({
      document: { toolOptimization: { minSchemaChars: 0, cooldownMs: 0 } },
      mcpRows: [{ id: 'hub', state: 'available', mode: 'on-demand', enabled: true, toolCount: 2 }],
      onMcpMount: async () => { hookStarted(); await gate.promise },
      planner: async () => JSON.stringify({ mcpMount: ['hub'], attach: ['sessions'], note: 'auto plan' }),
    })
    const root = rootSession('serialize-manual', h.clock)
    const agent = h.addAgent(root)
    h.emit(root, 'compaction/end', { compactionId: 'f1' })
    await h.flush()
    await started
    expect(h.plannerCalls).toHaveLength(1)

    let manualSettled = false
    const manualPromise = h.service().optimize(agent, { trigger: 'manual', plan: { attach: ['fleet'] } })
      .then((result: any) => { manualSettled = true; return result })
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(manualSettled).toBe(false)

    gate.resolve()
    const manual = await manualPromise
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(manual.ok).toBe(true)
    expect(manual.changed).toBe(true)
    expect(h.attachedRef.attached.slice().sort()).toEqual(['fleet', 'sessions'])
    expect(h.mcpRows[0]!.state).toBe('mounted')
  })

  it('makes an older automatic plan stale when a manual run applies during its planner call', async () => {
    const pending: Array<(value: unknown) => void> = []
    const h = await mount({
      document: { toolOptimization: { minSchemaChars: 0, cooldownMs: 0 } },
      planner: async () => await new Promise(resolve => { pending.push(resolve) }),
    })
    const root = rootSession('stale-auto', h.clock)
    const agent = h.addAgent(root)
    h.emit(root, 'compaction/end', { compactionId: 'f1' })
    await h.flush()
    expect(h.plannerCalls).toHaveLength(1)

    const manual = await h.service().optimize(agent, { trigger: 'manual', plan: { attach: ['fleet'] } })
    expect(manual.ok).toBe(true)
    expect(h.attachedRef.attached).toEqual(['fleet'])

    pending.shift()!(JSON.stringify({
      attach: ['sessions'],
      createSkill: [{ name: 'auto-skill', description: 'Auto', body: 'auto body' }],
    }))
    await new Promise(resolve => setTimeout(resolve, 0))
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(h.attachedRef.attached).toEqual(['fleet'])
    expect(h.service().state(root).skills).toEqual([])
    const last = telemetryEvents(root).at(-1)!.data as any
    expect(last).toMatchObject({ ok: true, changed: false, skipped: 'stale-manual' })
  })

  it('revalidates a queued manual plan against fresh state after getting the apply turn', async () => {
    const gate = deferred<void>()
    let hookStarted!: () => void
    const started = new Promise<void>(resolve => { hookStarted = resolve })
    const h = await mount({
      document: { toolOptimization: { minSchemaChars: 0, cooldownMs: 0 } },
      mcpRows: [{ id: 'hub', state: 'available', mode: 'on-demand', enabled: true, toolCount: 2 }],
      onMcpMount: async () => { hookStarted(); await gate.promise },
    })
    const root = rootSession('fresh-revalidate', h.clock)
    const agent = h.addAgent(root)
    const first = h.service().optimize(agent, {
      trigger: 'manual',
      plan: { mcpMount: ['hub'], attach: ['fleet'] },
    })
    await started
    const second = h.service().optimize(agent, { trigger: 'manual', plan: { detach: ['fleet'] } })
    await new Promise(resolve => setTimeout(resolve, 0))
    gate.resolve()
    const firstResult = await first
    const secondResult = await second
    expect(firstResult.ok).toBe(true)
    expect(secondResult.ok).toBe(true)
    expect(secondResult.changed).toBe(true)
    expect(h.attachedRef.attached).toEqual([])
  })

  it('rolls back MCP when the tool-group state changes before the group apply', async () => {
    const h = await mount({
      document: { toolOptimization: { minSchemaChars: 0, cooldownMs: 0 } },
      mcpRows: [{ id: 'hub', state: 'available', mode: 'on-demand', enabled: true, toolCount: 2 }],
      onMcpMount: async () => {
        h.attachedRef.attached = ['fleet']
      },
    })
    const root = rootSession('group-race', h.clock)
    const agent = h.addAgent(root)
    const result = await h.service().optimize(agent, {
      trigger: 'manual',
      plan: { mcpMount: ['hub'], attach: ['sessions'] },
    })
    expect(result.ok).toBe(false)
    expect(result.reason).toMatch(/tool group state changed/i)
    expect(h.attachedRef.attached).toEqual(['fleet'])
    expect(h.mcpCalls).toEqual([{ op: 'mount', id: 'hub' }, { op: 'unmount', id: 'hub' }])
    expect(h.mcpRows[0]!.state).toBe('available')
    expect(root.events.some((event: FakeEvent) => event.type === 'user/message')).toBe(false)
  })

  it('does not roll back an MCP server that changed through another actor before our mount', async () => {
    const h = await mount({
      document: { toolOptimization: { minSchemaChars: 0, cooldownMs: 0 } },
      mcpRows: [
        { id: 'hub', state: 'available', mode: 'on-demand', enabled: true, toolCount: 2 },
        { id: 'browser', state: 'available', mode: 'on-demand', enabled: true, toolCount: 4 },
      ],
      onMcpMount: async (id) => {
        if (id === 'hub') {
          const browser = h.mcpRows.find(row => row.id === 'browser')
          if (browser !== undefined) browser.state = 'mounted'
        }
      },
      throwGroupControl: true,
    })
    const root = rootSession('mcp-race', h.clock)
    const agent = h.addAgent(root)
    const result = await h.service().optimize(agent, {
      trigger: 'manual',
      plan: { mcpMount: ['hub', 'browser'] },
    })
    expect(result.ok).toBe(false)
    expect(h.mcpRows.find(row => row.id === 'browser')!.state).toBe('mounted')
    expect(h.mcpRows.find(row => row.id === 'hub')!.state).toBe('available')
    expect(h.mcpCalls).toEqual([{ op: 'mount', id: 'hub' }, { op: 'unmount', id: 'hub' }])
  })

  it('releases the apply lock on a thrown apply error so the next run proceeds', async () => {
    const h = await mount({
      document: { toolOptimization: { minSchemaChars: 0, cooldownMs: 0 } },
      throwGroupControl: true,
    })
    const root = rootSession('lock-throw', h.clock)
    const agent = h.addAgent(root)
    const failed = await h.service().optimize(agent, { trigger: 'manual', plan: { attach: ['sessions'] } })
    expect(failed.ok).toBe(false)
    // A second run must not hang behind the failed first apply.
    const second = h.service().optimize(agent, { trigger: 'manual', plan: { attach: ['fleet'] } })
    const outcome = await Promise.race([
      second,
      new Promise(resolve => { setTimeout(() => resolve('hung'), 50) }),
    ])
    expect(outcome).not.toBe('hung')
  })

  it('cancels a queued apply waiter on session disposal without deadlock', async () => {
    const gate = deferred<void>()
    let hookStarted!: () => void
    const started = new Promise<void>(resolve => { hookStarted = resolve })
    const h = await mount({
      document: { toolOptimization: { minSchemaChars: 0, cooldownMs: 0 } },
      mcpRows: [{ id: 'hub', state: 'available', mode: 'on-demand', enabled: true, toolCount: 2 }],
      onMcpMount: async () => { hookStarted(); await gate.promise },
    })
    const root = rootSession('dispose-waiter', h.clock)
    const agent = h.addAgent(root)
    const first = h.service().optimize(agent, { trigger: 'manual', plan: { mcpMount: ['hub'] } })
    await started
    const second = h.service().optimize(agent, { trigger: 'manual', plan: { attach: ['fleet'] } })
    await new Promise(resolve => setTimeout(resolve, 0))
    h.ctx.fire('session/disposed', root)
    const secondOutcome = await Promise.race([
      second,
      new Promise(resolve => { setTimeout(() => resolve('hung'), 50) }),
    ])
    expect(secondOutcome).not.toBe('hung')
    expect((secondOutcome as any).ok).toBe(false)
    gate.resolve()
    const firstOutcome = await Promise.race([
      first,
      new Promise(resolve => { setTimeout(() => resolve('hung'), 50) }),
    ])
    expect(firstOutcome).not.toBe('hung')
    expect((firstOutcome as any).ok).toBe(false)
  })

  it('aborts a queued apply waiter through its abort signal without deadlock', async () => {
    const gate = deferred<void>()
    let hookStarted!: () => void
    const started = new Promise<void>(resolve => { hookStarted = resolve })
    const h = await mount({
      document: { toolOptimization: { minSchemaChars: 0, cooldownMs: 0 } },
      mcpRows: [{ id: 'hub', state: 'available', mode: 'on-demand', enabled: true, toolCount: 2 }],
      onMcpMount: async () => { hookStarted(); await gate.promise },
    })
    const root = rootSession('abort-waiter', h.clock)
    const agent = h.addAgent(root)
    const first = h.service().optimize(agent, { trigger: 'manual', plan: { mcpMount: ['hub'] } })
    await started
    const controller = new AbortController()
    const second = h.service().optimize(agent, {
      trigger: 'manual',
      plan: { attach: ['fleet'] },
      signal: controller.signal,
    })
    await new Promise(resolve => setTimeout(resolve, 0))
    controller.abort(new Error('user cancelled'))
    const secondOutcome = await Promise.race([
      second,
      new Promise(resolve => { setTimeout(() => resolve('hung'), 50) }),
    ])
    expect(secondOutcome).not.toBe('hung')
    expect((secondOutcome as any).ok).toBe(false)
    gate.resolve()
    const firstOutcome = await first
    expect(firstOutcome.ok).toBe(true)
    expect(h.attachedRef.attached).toEqual([])
  })
})
