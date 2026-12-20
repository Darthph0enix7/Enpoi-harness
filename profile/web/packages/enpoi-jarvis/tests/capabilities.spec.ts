/**
 * Lane w116 — effective capability manifest, trace completeness and the
 * read-only worker capabilities tool:
 * - manifest is derived from inputs, revisioned, depth-shaped and bounded;
 * - TraceRecorder reports dropped/pending/returned/coverage and carries the
 *   metadata across `slice` used by the executor/core;
 * - core gates status/trace fields behind default-off protocol flags and
 *   answers `capabilities.get` live;
 * - `jarvis_capabilities` passes the shipped output-schema conformance helper.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { JsonSchemaNode } from '@deepseek-ai/dsh-tools'
import { validateRegisteredToolOutputs } from '../../../tests/tool-output-schema.js'
import { WorkerCore } from '../src/core.ts'
import { JarvisMemory } from '../src/memory.ts'
import {
  buildCapabilityManifest, capabilityManifestJsonSchema, hostIdentity, normalizeCapabilityDepth,
  registerJarvisCapabilitiesTool, setJarvisCapabilityService, summarizeCapabilityManifest, toolDefinitionRef,
  NOTES_INJECTION_VERSION, PROTOCOL_EXTENSION_NAMES, CAPABILITY_SUMMARY_TOKEN_BUDGET,
  type CapabilityManifestInput,
} from '../src/manifest.ts'
import { TraceRecorder, traceCompletenessOf } from '../src/trace.ts'
import { parseRequest, validateCapabilitiesResult, validateCapabilityManifest, validateStatus, validateVector } from '../src/protocol/validate.ts'
import type { CapabilityManifest, PluginEvent } from '../src/protocol/types.ts'
import { StateStore } from '../src/state.ts'
import { FakeExecutor } from './fake-executor.ts'
import { jid, rid } from './ids.ts'

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
  setJarvisCapabilityService(undefined)
})

function manifestInput(overrides: Partial<CapabilityManifestInput> = {}): CapabilityManifestInput {
  return {
    generatedAt: '2026-12-20T00:00:00Z',
    seat: 'jarvis',
    preset: 'jarvis',
    role: 'orchestrator',
    host: { hostname: 'worker-host', role: 'worker-host', platform: 'linux', arch: 'x64', runtime: 'v24.22.3', source: 'process' },
    model: { route: 'provider/model', group: null, subagents: 'inherit', allowedRoutes: ['free'], hubRouteOverride: true },
    workspace: { cwd: '/work/jarvis', allowedRoots: ['/work/jarvis'] },
    permissions: {
      mode: 'full-access',
      writableWorkspaces: ['/work/jarvis'],
      restrictedActions: ['excluded-tool:tool_groups', 'ask-before:peer_exec'],
      peer: { allowedDevices: ['self'], allowedWorkspaces: ['/home/operator'], allowDestructive: false },
    },
    budgets: {
      goalMaxChars: 32_768,
      limits: { defaultTokens: 0, defaultWallMs: 0, defaultToolCalls: 0, maxTokens: 0, maxWallMs: 0, maxToolCalls: 0 },
    },
    groups: {
      seat: 'jarvis',
      attached: ['peer'],
      rows: [
        { id: 'core', label: 'Core', purpose: 'everyday tools', mode: 'static', enabled: true, attached: false, members: ['read', 'write'] },
        { id: 'peer', label: 'Peer', purpose: 'peer sessions', mode: 'on-demand', enabled: true, attached: true, members: ['peer_status', 'peer_sessions'] },
        { id: 'peer-admin', label: 'Peer admin', purpose: 'peer admin', mode: 'on-demand', enabled: true, attached: false, members: ['peer_models'] },
      ],
    },
    mcp: {
      servers: [
        { name: 'jarvis-hub', enabled: true, state: 'connected', toolCount: 12 },
        { name: 'browser', enabled: true, state: 'failed' },
        { name: 'disabled-srv', enabled: false, state: 'disabled' },
      ],
      mounted: ['jarvis-hub'],
      available: ['jarvis-hub', 'browser'],
      notes: 'available',
      sessionTools: ['mcp__jarvis-hub__tasks_list'],
    },
    skills: [
      { name: 'harness-authoring', description: 'Author Jarvis scope.', path: '/work/jarvis/.jarvis/skills/harness-authoring/SKILL.md' },
      { name: 'daily-brief', description: 'Daily brief.', path: '/work/jarvis/.jarvis/skills/daily-brief/SKILL.md' },
    ],
    persistentTools: [
      { name: 'jarvis_user_echo', readOnly: false, description: 'Echo', parameters: { args: ['echo'], params: {} }, source: 'jarvis-manifest' },
      { name: 'jarvis_user_stat', readOnly: true, description: 'Stat', parameters: { args: ['stat'], params: {} }, source: 'jarvis-manifest' },
    ],
    sessionTools: [
      { name: 'read', readOnly: true, description: 'Read a file', parameters: { type: 'object' }, source: 'session' },
      { name: 'bash', readOnly: false, description: 'Run shell', parameters: { type: 'object' }, source: 'session' },
      { name: 'jarvis_capabilities', readOnly: true, description: 'Capabilities', parameters: { type: 'object' }, source: 'session' },
      { name: 'jarvis_user_echo', readOnly: false, description: 'Echo', parameters: undefined, source: 'session' },
    ],
    sessionToolsAvailable: true,
    extensionEnabled: { resultTrace: true, statusCapabilities: false },
    notesInjection: { enabled: true, availability: 'available' },
    ...overrides,
  }
}

describe('capability manifest builder', () => {
  it('derives summary fields, is revisioned and ignores generatedAt/depth in the revision', () => {
    const summary = buildCapabilityManifest(manifestInput(), 1)
    const again = buildCapabilityManifest(manifestInput({ generatedAt: '2027-01-01T00:00:00Z' }), 3)
    expect(summary.revision).toMatch(/^[a-f0-9]{64}$/u)
    expect(again.revision).toBe(summary.revision)
    expect(validateCapabilityManifest(summary)).toBe(summary)
    expect(summary.groups.active).toEqual(['core', 'peer'])
    expect(summary.groups.available).toEqual(['core', 'peer', 'peer-admin'])
    expect(summary.groups.attached).toEqual(['peer'])
    expect(summary.groups.rows).toBeUndefined()
    expect(summary.skillDetails).toBeUndefined()
    expect(summary.mcp.sessionTools).toBeUndefined()
    expect(summary.tools.entries).toBeUndefined()
    expect(summary.mcp.mounted).toEqual(['jarvis-hub'])
    expect(summary.mcp.available).toEqual(['browser', 'jarvis-hub'])
    expect(summary.skills).toEqual(['daily-brief', 'harness-authoring'])
    expect(summary.tools.persistent).toEqual(['jarvis_user_echo', 'jarvis_user_stat'])
    expect(summary.tools.persistentReadOnly).toEqual(['jarvis_user_stat'])
    expect(summary.tools.sessionReadOnly).toContain('jarvis_capabilities')
    expect(summary.tools.sessionReadOnly).not.toContain('bash')
    expect(summary.protocol.notesInjection.version).toBe(NOTES_INJECTION_VERSION)
    expect(summary.protocol.peer).toEqual({ supported: true, attached: true, tools: ['peer_models', 'peer_sessions', 'peer_status'] })
    expect(Object.keys(summary.protocol.extensions)).toEqual(expect.arrayContaining([...PROTOCOL_EXTENSION_NAMES]))
    expect(summary.protocol.extensions.resultTrace).toEqual({ supported: true, enabled: true })
    expect(summary.protocol.extensions.resultLearning).toEqual({ supported: true, enabled: false })
    expect(summary.model.group).toBeNull()
    expect(hostIdentity()).toMatchObject({ role: 'worker-host', platform: process.platform, arch: process.arch, source: 'process' })
  })

  it('invalidates the revision when groups, policy, tools or MCP state change', () => {
    const base = buildCapabilityManifest(manifestInput(), 2)
    const changedGroups = buildCapabilityManifest(manifestInput({
      groups: { ...manifestInput().groups, attached: [], rows: manifestInput().groups.rows.map(row => ({ ...row, attached: false })) },
    }), 2)
    const changedTools = buildCapabilityManifest(manifestInput({
      sessionTools: [{ name: 'read', readOnly: false, description: 'Read a file', parameters: { type: 'object' }, source: 'session' }],
    }), 2)
    const changedMcp = buildCapabilityManifest(manifestInput({
      mcp: { ...manifestInput().mcp, mounted: [] },
    }), 2)
    const changedPolicy = buildCapabilityManifest(manifestInput({
      permissions: { ...manifestInput().permissions, mode: 'approval' },
    }), 2)
    expect(new Set([base.revision, changedGroups.revision, changedTools.revision, changedMcp.revision, changedPolicy.revision]).size).toBe(5)
    expect(toolDefinitionRef('read', 'Read a file', { type: 'object' }, true))
      .not.toBe(toolDefinitionRef('read', 'Read a file', { type: 'object' }, false))
  })

  it('returns detail rows/entries/session tools at depth >= 2 and bounds the summary text', () => {
    const detail = buildCapabilityManifest(manifestInput(), 2)
    expect(detail.groups.rows?.map(row => row.id)).toEqual(['core', 'peer', 'peer-admin'])
    expect(detail.skillDetails?.map(skill => skill.name)).toEqual(['daily-brief', 'harness-authoring'])
    expect(detail.mcp.sessionTools).toEqual(['mcp__jarvis-hub__tasks_list'])
    expect(detail.tools.entries?.map(entry => `${entry.lifetime}:${entry.name}`)).toEqual([
      'persistent:jarvis_user_echo', 'persistent:jarvis_user_stat',
      'session:bash', 'session:jarvis_capabilities', 'session:jarvis_user_echo', 'session:read',
    ])
    expect(validateCapabilityManifest(detail)).toBe(detail)
    expect(normalizeCapabilityDepth(undefined)).toBe(1)
    expect(normalizeCapabilityDepth(99)).toBe(5)
    expect(normalizeCapabilityDepth(2.9)).toBe(2)

    const text = summarizeCapabilityManifest(detail)
    expect(text).toContain('rev=')
    expect(text).toContain('seat=jarvis')
    expect(text).toContain('jarvis_capabilities')
    expect(text.length).toBeLessThanOrEqual(CAPABILITY_SUMMARY_TOKEN_BUDGET * 4)
  })
})

describe('trace completeness metadata', () => {
  it('reports complete for a fully completed bounded trace and carries metadata across slice', () => {
    const recorder = new TraceRecorder(10)
    const first = recorder.begin('read')
    recorder.complete(first, { context: [{ kind: 'path', value: '/tmp/x', source: 'tool-arguments' }], outcome: 'ok', durationMs: 4 })
    const snapshot = recorder.snapshot()
    expect(traceCompletenessOf(snapshot)).toEqual({ totalSeen: 1, dropped: 0, pending: 0, returned: 1, complete: true, coverage: 1 })
    expect(traceCompletenessOf(snapshot.slice(-1))).toEqual({ totalSeen: 1, dropped: 0, pending: 0, returned: 1, complete: true, coverage: 1 })
    expect(snapshot[0]?.context[0]).toMatchObject({ kind: 'path', value: '/tmp/x', source: 'tool-arguments' })
  })

  it('reports pending rows as incomplete', () => {
    const recorder = new TraceRecorder(10)
    const done = recorder.begin('read')
    recorder.complete(done, { context: [], outcome: 'ok', durationMs: 1 })
    recorder.begin('bash')
    expect(recorder.completeness()).toEqual({ totalSeen: 2, dropped: 0, pending: 1, returned: 1, complete: false, coverage: 0.5 })
    const snapshot = recorder.snapshot()
    expect(snapshot.map(entry => entry.tool)).toEqual(['read'])
    expect(traceCompletenessOf(snapshot)?.complete).toBe(false)
    expect(traceCompletenessOf(snapshot)?.pending).toBe(1)
  })

  it('counts dropped oldest rows over the cap and is never complete after a drop', () => {
    const recorder = new TraceRecorder(2)
    for (let index = 0; index < 5; index += 1) {
      const seq = recorder.begin(`tool_${String(index)}`)
      recorder.complete(seq, { context: [], outcome: 'ok', durationMs: 1 })
    }
    const snapshot = recorder.snapshot()
    expect(snapshot.map(entry => entry.tool)).toEqual(['tool_3', 'tool_4'])
    expect(traceCompletenessOf(snapshot)).toEqual({ totalSeen: 5, dropped: 3, pending: 0, returned: 2, complete: false, coverage: 0.4 })
    expect(traceCompletenessOf(snapshot.slice(-1))).toEqual({ totalSeen: 5, dropped: 3, pending: 0, returned: 2, complete: false, coverage: 0.4 })
  })

  it('redacts secrets and bounds provenance on context refs', () => {
    const recorder = new TraceRecorder(5)
    const seq = recorder.begin('mcp__browser__navigate')
    recorder.complete(seq, {
      context: [{ kind: 'url', value: 'https://user:pass@example.com/?token=SUPERSECRET12345', source: 'Bearer abcdefghijklmnop' }],
      outcome: 'error', durationMs: 1,
    })
    const entry = recorder.snapshot()[0]!
    expect(entry.context[0]?.value).not.toContain('SUPERSECRET12345')
    expect(entry.context[0]?.value).not.toContain('user:pass')
    expect(entry.context[0]?.source).toBe('[redacted]')
    expect(JSON.stringify(entry)).not.toContain('abcdefghijklmnop')
  })
})

function settings(overrides: Record<string, unknown> = {}) {
  return {
    defaultTokens: 0, defaultWallMs: 0, defaultToolCalls: 0, maxTokens: 0, maxWallMs: 0, maxToolCalls: 0,
    askTimeoutMs: 1000, debug: true, orchestratorRoute: 'provider/model', subagentsRoute: 'inherit',
    ...overrides,
  }
}

function makeCore(options: {
  settings?: ReturnType<typeof settings>
  capabilities?: (depth?: number) => CapabilityManifest | undefined
  traceFor?: (jobId: string) => readonly unknown[] | undefined
} = {}) {
  const root = mkdtempSync(join(tmpdir(), 'jarvis-capabilities-'))
  roots.push(root)
  const state = new StateStore(join(root, 'state.json'))
  const memory = new JarvisMemory(join(root, 'memory.db'))
  const executor = new FakeExecutor()
  if (options.traceFor !== undefined) {
    (executor as unknown as { traceFor?: unknown }).traceFor = options.traceFor
  }
  const core = new WorkerCore({
    state, memory, executor, pluginVersion: '0.1.0',
    settings: () => options.settings ?? settings(),
    ...options.capabilities === undefined ? {} : { capabilities: options.capabilities },
  })
  executor.hooks = core.hooks
  const events: PluginEvent[] = []
  core.subscribe(event => { events.push(event) })
  return { root, state, memory, executor, core, events }
}

const context = { conversationTail: [] as string[] }
const waitFor = async (events: PluginEvent[], predicate: (event: PluginEvent) => boolean, timeout = 3000): Promise<PluginEvent> => {
  const deadline = Date.now() + timeout
  for (;;) {
    const found = events.find(predicate)
    if (found !== undefined) return found
    if (Date.now() > deadline) throw new Error(`timed out; saw ${events.map(event => event.type).join(',')}`)
    await new Promise(resolve => setTimeout(resolve, 5))
  }
}

describe('protocol capabilities.get and status advertisement', () => {
  it('validates capabilities.get depth and rejects unknown properties', () => {
    expect(parseRequest({ type: 'capabilities.get', requestId: rid('cap1') })).toEqual({ type: 'capabilities.get', requestId: rid('cap1') })
    expect(parseRequest({ type: 'capabilities.get', requestId: rid('cap2'), depth: 3 })).toMatchObject({ depth: 3 })
    expect(() => parseRequest({ type: 'capabilities.get', requestId: rid('cap3'), depth: 0 })).toThrow(/at least 1/u)
    expect(() => parseRequest({ type: 'capabilities.get', requestId: rid('cap4'), extra: true })).toThrow(/unexpected property/u)
  })

  it('answers capabilities.get with the live manifest at the requested depth and never caches it', async () => {
    const depths: number[] = []
    const manifest = buildCapabilityManifest(manifestInput(), 1)
    const { core } = makeCore({
      capabilities: (depth) => {
        depths.push(depth ?? 0)
        return manifest
      },
    })
    await core.start()
    const reply = await core.handle({ type: 'capabilities.get', requestId: rid('capget1'), depth: 2 })
    expect(reply).toMatchObject({ type: 'capabilities.result', requestId: rid('capget1'), depth: 2, capabilities: { revision: manifest.revision } })
    expect(() => validateCapabilitiesResult(reply)).not.toThrow()
    await core.handle({ type: 'capabilities.get', requestId: rid('capget2') })
    expect(depths).toEqual([2, 1])
    await core.shutdown()
  })

  it('refuses capabilities.get when the build has no manifest provider', async () => {
    const { core } = makeCore()
    await core.start()
    await expect(core.handle({ type: 'capabilities.get', requestId: rid('capnone') })).rejects.toMatchObject({ code: 'capability/unavailable' })
    await core.shutdown()
  })

  it('keeps status capability fields off by default and emits them when statusCapabilities is enabled', async () => {
    const manifest = buildCapabilityManifest(manifestInput(), 1)
    const off = makeCore({ settings: settings({ goalMaxChars: 12_000 }) })
    await off.core.start()
    const plain = off.core.status()
    expect('capabilities' in plain).toBe(false)
    expect('limits' in plain).toBe(false)
    expect('protocolExtensions' in plain).toBe(false)
    expect(() => validateStatus(plain)).not.toThrow()
    await off.core.shutdown()

    const on = makeCore({
      settings: settings({ statusCapabilities: true, goalMaxChars: 12_000, resultTrace: true }),
      capabilities: () => manifest,
    })
    await on.core.start()
    const status = on.core.status()
    expect(status.capabilities?.revision).toBe(manifest.revision)
    expect(status.limits).toEqual({ goalMaxChars: 12_000, unit: 'characters' })
    expect(status.protocolExtensions).toMatchObject({ statusCapabilities: true, resultTrace: true, resultOutcome: false })
    expect(() => validateStatus(status)).not.toThrow()
    await on.core.shutdown()
  })
})

describe('job.result traceCompleteness', () => {
  it('stays absent by default and reports recorder completeness when enabled', async () => {
    const recorder = new TraceRecorder(200)
    const seq = recorder.begin('read')
    recorder.complete(seq, { context: [{ kind: 'path', value: '/tmp/x', source: 'tool-arguments' }], outcome: 'ok', durationMs: 1 })
    const trace = recorder.snapshot()

    const off = makeCore({ traceFor: () => trace })
    await off.core.start()
    await off.core.handle({ type: 'job.submit', requestId: rid('tc1'), jobId: jid('tc'), fence: 1, goal: 'g', context })
    await waitFor(off.events, event => event.type === 'job.accepted')
    off.core.hooks.turnEnd(jid('tc'), 'done', 'ok')
    const offResult = await waitFor(off.events, event => event.type === 'job.result') as unknown as Record<string, unknown>
    expect(offResult.traceCompleteness).toBeUndefined()
    expect(offResult.trace).toBeUndefined()
    await off.core.shutdown()

    const on = makeCore({
      settings: settings({ resultTrace: true, resultTraceCompleteness: true }),
      traceFor: () => trace,
    })
    await on.core.start()
    await on.core.handle({ type: 'job.submit', requestId: rid('tc2'), jobId: jid('tc2'), fence: 1, goal: 'g', context })
    await waitFor(on.events, event => event.type === 'job.accepted')
    on.core.hooks.turnEnd(jid('tc2'), 'done', 'ok')
    const result = await waitFor(on.events, event => event.type === 'job.result') as unknown as Record<string, unknown>
    expect(result.traceCompleteness).toEqual({ totalSeen: 1, dropped: 0, pending: 0, returned: 1, complete: true, coverage: 1 })
    expect(result.trace).toEqual([{ tool: 'read', context: [{ kind: 'path', value: '/tmp/x', source: 'tool-arguments' }], outcome: 'ok', durationMs: 1 }])
    // The produced event validates against the canonical job.result schema.
    expect(() => validateVector('job-result.schema.json', result)).not.toThrow()
    await on.core.shutdown()
  })

  it('marks dropped/pending trace metadata incomplete', async () => {
    const recorder = new TraceRecorder(2)
    for (let index = 0; index < 3; index += 1) {
      const seq = recorder.begin(`tool_${String(index)}`)
      recorder.complete(seq, { context: [], outcome: 'ok', durationMs: 1 })
    }
    recorder.begin('pending_tool')
    const on = makeCore({
      settings: settings({ resultTraceCompleteness: true }),
      traceFor: () => recorder.snapshot(),
    })
    await on.core.start()
    await on.core.handle({ type: 'job.submit', requestId: rid('tc3'), jobId: jid('tc3'), fence: 1, goal: 'g', context })
    await waitFor(on.events, event => event.type === 'job.accepted')
    on.core.hooks.turnEnd(jid('tc3'), 'done', 'ok')
    const result = await waitFor(on.events, event => event.type === 'job.result') as unknown as Record<string, unknown>
    expect(result.traceCompleteness).toEqual({ totalSeen: 4, dropped: 2, pending: 1, returned: 1, complete: false, coverage: 0.25 })
    expect(result.trace).toBeUndefined()
    await on.core.shutdown()
  })
})

describe('jarvis_capabilities tool output contract', () => {
  it('registers as read-only, honors depth, and validates through the shipped output-schema helper', async () => {
    const manifest = buildCapabilityManifest(manifestInput(), 1)
    const calls: { depth: number; sessionId?: string }[] = []
    setJarvisCapabilityService({
      manifest: (options) => {
        calls.push({ depth: options?.depth ?? 1, ...options?.sessionId === undefined ? {} : { sessionId: options.sessionId } })
        return buildCapabilityManifest(manifestInput(), options?.depth ?? 1)
      },
    })
    type CapturedTool = {
      name: string
      description: string
      annotations?: Record<string, unknown>
      parameters: { properties?: { depth?: { minimum?: number; maximum?: number } } }
      output: { schema: JsonSchemaNode; render: (args: unknown, value: unknown) => unknown }
      execute: (args: Record<string, unknown>, exec?: unknown) => Promise<unknown>
      isConcurrencySafe: () => boolean
    }
    const tools = new Map<string, CapturedTool>()
    const ctx = {
      get: () => undefined,
      tools: {
        register: (definition: CapturedTool) => {
          tools.set(definition.name, definition)
          return () => { tools.delete(definition.name) }
        },
      },
      effect: () => () => {},
    }
    registerJarvisCapabilitiesTool(ctx as never)
    const tool = tools.get('jarvis_capabilities')
    expect(tool).toBeDefined()
    expect(tool?.description).toMatch(/read-only/iu)
    expect(tool?.annotations).toEqual({ readOnlyHint: true })
    expect(tool?.parameters.properties?.depth).toMatchObject({ minimum: 1, maximum: 5 })
    expect(tool?.isConcurrencySafe()).toBe(true)
    expect(manifest.revision).toMatch(/^[a-f0-9]{64}$/u)

    await validateRegisteredToolOutputs([tool! as never], {
      jarvis_capabilities: [
        { args: {}, label: 'default summary' },
        { args: { depth: 1 }, exec: { agent: { session: { id: 'sess-1' } } }, label: 'explicit summary' },
        { args: { depth: 2 }, label: 'details' },
        { args: { depth: 99 }, label: 'clamped depth' },
      ],
    })
    expect(tools.size).toBe(1)
    const value = await tool!.execute({ depth: 2 }, { agent: { session: { id: 'sess-2' } } }) as {
      ok: boolean; depth: number; revision: string; summary: string; manifest: CapabilityManifest
    }
    expect(value.ok).toBe(true)
    expect(value.depth).toBe(2)
    expect(value.manifest.groups.rows?.length).toBeGreaterThan(0)
    expect(calls.some(row => row.sessionId === 'sess-2' && row.depth === 2)).toBe(true)
    const summaryOnly = await tool!.execute({}, undefined) as { depth: number; summary: string }
    expect(summaryOnly.depth).toBe(1)
    const rendered = tool!.output.render({}, summaryOnly) as { type: string; text: string }[]
    expect(rendered[0]?.text).toBe(summaryOnly.summary)
    expect(rendered[0]?.text.length).toBeLessThanOrEqual(CAPABILITY_SUMMARY_TOKEN_BUDGET * 4)
    // The manifest schema shape is exported for reuse and remains closed.
    const schema = capabilityManifestJsonSchema() as { additionalProperties?: unknown; required?: string[] }
    expect(schema.additionalProperties).toBe(false)
    expect(schema.required).toContain('revision')
  })

  it('refuses clearly when no manifest provider is active', async () => {
    setJarvisCapabilityService(undefined)
    let execute: ((args: Record<string, unknown>) => Promise<unknown>) | undefined
    registerJarvisCapabilitiesTool({
      get: () => undefined,
      tools: { register: (definition: { execute: typeof execute }) => { execute = definition.execute; return () => {} } },
    } as never)
    await expect(execute!({})).rejects.toThrow(/capability manifest service is unavailable/u)
  })
})
