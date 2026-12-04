import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import {
  apply,
  PEER_IDENTITY_LIMITS,
  providesIdentityDetail,
  toPeerIdentityWireView,
  type PeerIdentityDetail,
  type PeerIdentityVerifiedDetail,
  type PeerProfileIdentityDetailService,
} from '../src/index.ts'

/**
 * Identity specs: the service observes the effective session scope and fails
 * closed when any fact is missing. The fake context records only `provide`, so
 * mounting it cannot install a tool, route, budget, or job-enforcement hook.
 * All collaborators are synthetic; no endpoint, profile, device, or real
 * credential is touched.
 */

interface FakeSession { header?: { agentPreset?: unknown } }
interface FakeSettings {
  describe?(options?: { redactSecrets?: true }): readonly Record<string, unknown>[]
  describeNamespace?(ns: string, options?: { redactSecrets?: true }): Record<string, unknown> | undefined
}
interface FakeMcpManager { list?(): readonly Record<string, unknown>[] }

interface HarnessOptions {
  sessions?: Map<string, FakeSession>
  agents?: Map<string, { session?: FakeSession }>
  tools?: { schemas?: (scope?: unknown) => unknown }
  profileContext?: unknown
  settings?: FakeSettings
  mcpManager?: FakeMcpManager
  agentPresets?: { defaultId?: string }
  config?: Record<string, unknown>
}

function harness(options: HarnessOptions = {}) {
  const provided = new Map<string, unknown>()
  const onCalls: string[] = []
  const ctx = {
    get: (name: string) => {
      if (name === 'agents') return { get: (id: string) => options.agents?.get(id) }
      if (name === 'sessions') return { get: (id: string) => options.sessions?.get(id) }
      if (name === 'tools') return options.tools
      if (name === 'profileContext') return options.profileContext
      if (name === 'settings') return options.settings
      if (name === 'mcpManager') return options.mcpManager
      if (name === 'agentPresets') return options.agentPresets
      return undefined
    },
    provide: (name: string, value: unknown) => { provided.set(name, value) },
    on: (name: string) => { onCalls.push(name) },
  }
  apply(ctx as never, (options.config ?? {}) as never)
  const service = provided.get('peerProfileIdentity') as PeerProfileIdentityDetailService
  return { service, provided, onCalls }
}

const SCHEMAS = [
  { name: 'bash', description: 'Run a command', parameters: { type: 'object' } },
  { name: 'skill', description: 'Load a skill', parameters: { type: 'object' } },
]

const MCP_SCHEMAS = [
  ...SCHEMAS,
  { name: 'mcp__browser-macbook__open', description: 'Open', parameters: { type: 'object' } },
  { name: 'mcp__jarvis__knowledge_search', description: 'Search', parameters: { type: 'object' } },
]

const SESSION: FakeSession = { header: { agentPreset: 'standard' } }
const sid = 's1' as never
const missingId = 'missing' as never

/** One live session with overridable collaborators. */
function live(options: Omit<HarnessOptions, 'agents'> = {}) {
  return harness({
    agents: new Map([['s1', { session: SESSION }]]),
    tools: { schemas: () => SCHEMAS },
    ...options,
  })
}

function verified(detail: PeerIdentityDetail): PeerIdentityVerifiedDetail {
  if (detail.status !== 'verified') throw new Error(`expected verified identity, got ${detail.reason}`)
  return detail
}

/** Independent oracle for the pre-detail legacy hash formula. */
function canonical(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null'
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, item]) => item !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`).join(',')}}`
}

function sha(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

function expectedLegacy(
  config: { presetId?: string; harnessVersion: string; settingsRevision?: string },
  effectivePreset: string,
  schemas: readonly Record<string, unknown>[],
): { hash: string; configDigest: string } {
  const tools = [...schemas].sort((a, b) => (String(a.name) < String(b.name) ? -1 : 1))
  const configDigest = sha(canonical({
    presetId: config.presetId ?? null,
    harnessVersion: config.harnessVersion,
    settingsRevision: config.settingsRevision ?? null,
  }))
  const hash = sha(canonical({
    presetId: effectivePreset,
    harnessVersion: config.harnessVersion,
    tools,
    configDigest,
  }))
  return { hash, configDigest }
}

describe('enpoi-peer-identity', () => {
  it('attests the sorted effective tool set and session preset without enforcement hooks', () => {
    const { service, onCalls } = harness({
      sessions: new Map([['s1', { header: { agentPreset: 'standard' } }]]),
      agents: new Map([['s1', { session: { header: { agentPreset: 'standard' } } }]]),
      tools: { schemas: () => SCHEMAS },
    })
    const identity = service.describe(sid)
    expect(identity).toMatchObject({ presetId: 'standard', toolNames: ['bash', 'skill'] })
    expect(identity?.hash).toMatch(/^[0-9a-f]{64}$/u)
    expect(identity?.configDigest).toMatch(/^[0-9a-f]{64}$/u)
    expect(onCalls).toEqual([])
  })

  it('hashes the actual schemas, so a changed tool changes readiness identity', () => {
    const base = harness({
      agents: new Map([['s1', { session: { header: { agentPreset: 'standard' } } }]]),
      tools: { schemas: () => SCHEMAS },
    })
    const changed = harness({
      agents: new Map([['s1', { session: { header: { agentPreset: 'standard' } } }]]),
      tools: { schemas: () => [...SCHEMAS, { name: 'mcp__jarvis__knowledge_search', description: 'Read', parameters: {} }] },
    })
    expect(base.service.describe(sid)?.hash).not.toBe(changed.service.describe(sid)?.hash)
  })

  it('fails closed for a missing session, registry, preset, or empty tool scope', () => {
    const noSession = harness({ agents: new Map(), tools: { schemas: () => SCHEMAS } })
    expect(noSession.service.describe(missingId)).toBeUndefined()
    expect(noSession.service.describeDetail(missingId)).toEqual({ status: 'unavailable', reason: 'no-live-session' })

    // A persisted session without a live agent has no effective scoped surface.
    const sessionOnly = harness({
      sessions: new Map([['s1', { header: { agentPreset: 'standard' } }]]),
      tools: { schemas: () => SCHEMAS },
    })
    expect(sessionOnly.service.describe(sid)).toBeUndefined()

    const noTools = harness({
      agents: new Map([['s1', { session: { header: { agentPreset: 'standard' } } }]]),
    })
    expect(noTools.service.describe(sid)).toBeUndefined()

    const noPreset = harness({
      agents: new Map([['s1', { session: { header: {} } }]]),
      tools: { schemas: () => SCHEMAS },
    })
    expect(noPreset.service.describe(sid)).toBeUndefined()

    const emptyScope = harness({
      agents: new Map([['s1', { session: { header: { agentPreset: 'standard' } } }]]),
      tools: { schemas: () => [] },
    })
    expect(emptyScope.service.describe(sid)).toBeUndefined()

    const namelessSchema = harness({
      agents: new Map([['s1', { session: { header: { agentPreset: 'standard' } } }]]),
      tools: { schemas: () => [{ description: 'no name' }] },
    })
    expect(namelessSchema.service.describe(sid)).toBeUndefined()
  })

  it('uses the configured fallback preset only when the session header omits one', () => {
    const fallback = harness({
      agents: new Map([['s1', { session: { header: {} } }]]),
      tools: { schemas: () => SCHEMAS },
      config: { presetId: 'worker-default' },
    })
    expect(fallback.service.describe(sid)?.presetId).toBe('worker-default')
  })

  it('reads the agent session when the agents registry owns it', () => {
    const { service } = harness({
      agents: new Map([['s1', { session: { header: { agentPreset: 'ptc' } } }]]),
      tools: { schemas: () => SCHEMAS },
    })
    expect(service.describe(sid)?.presetId).toBe('ptc')
  })

  describe('legacy describe() contract', () => {
    it('never consults settings or MCP and stays invariant as settings move', () => {
      let settingsReads = 0
      let mcpReads = 0
      let revision = 1
      const { service } = live({
        settings: { describe: () => { settingsReads += 1; return [{ ns: 'shell', revision }] } },
        mcpManager: { list: () => { mcpReads += 1; return [] } },
      })

      const first = service.describe(sid)
      revision = 2
      const second = service.describe(sid)
      revision = 3
      const third = service.describe(sid)

      expect(first?.hash).toBe(second?.hash)
      expect(second?.hash).toBe(third?.hash)
      expect(settingsReads).toBe(0)
      expect(mcpReads).toBe(0)
    })

    it('preserves the explicit settingsRevision override and the exact pre-change hash bytes', () => {
      const config = { settingsRevision: 'pinned-revision', harnessVersion: '9.9.9' }
      const expected = expectedLegacy(config, 'standard', SCHEMAS)

      const withProvider = live({
        config,
        settings: { describe: () => [{ ns: 'shell', revision: 99 }] },
      })
      const withoutProvider = live({ config })

      expect(withProvider.service.describe(sid)).toEqual({
        hash: expected.hash,
        presetId: 'standard',
        toolNames: ['bash', 'skill'],
        configDigest: expected.configDigest,
      })
      expect(withoutProvider.service.describe(sid)).toEqual(withProvider.service.describe(sid))
    })

    it('does not fold live settings into either hash component when no override is set', () => {
      const a = live({ config: { harnessVersion: '9.9.9' }, settings: { describe: () => [{ ns: 'shell', revision: 1 }] } })
      const b = live({ config: { harnessVersion: '9.9.9' }, settings: { describe: () => [{ ns: 'shell', revision: 2 }] } })
      expect(a.service.describe(sid)).toEqual(b.service.describe(sid))
    })
  })

  describe('identity detail', () => {
    it('reports composition, bounded names, MCP surface, and scoped settings metadata without raw schemas', () => {
      const settingsCalls: unknown[] = []
      const settings: FakeSettings = {
        describe: (options) => {
          settingsCalls.push(options)
          return [
            { ns: 'shell', revision: 1, value: { apiKey: 'sk-live-secret' }, schema: {}, autoGenerate: true, applies: 'live' },
            { ns: 'mcp-manager', revision: 3 },
          ]
        },
      }
      const mcpManager: FakeMcpManager = {
        list: () => [
          {
            name: 'browser-macbook',
            configured: true,
            status: { state: 'connected', toolCount: 2, connectedAt: 1, lastError: 'https://endpoint.example/secret' },
            url: 'https://endpoint.example/secret',
            headers: { authorization: 'Bearer sk-live-secret' },
            args: ['--token', 'sk-live-secret'],
            env: { TOKEN: 'sk-live-secret' },
          },
          {
            name: 'retired',
            configured: false,
            status: { state: 'failed', reason: 'cleanup', result: { closeConfirmed: true }, lastError: 'boom https://x' },
          },
          {
            name: 'unstable',
            configured: true,
            status: { state: 'failed', reason: 'gave-up', lastError: 'sk-live-secret' },
          },
        ],
      }
      const { service } = live({
        tools: { schemas: () => MCP_SCHEMAS },
        profileContext: { name: 'worker', startedBundles: ['@deepseek-ai/dsh-web-app', '@deepseek-ai/dsh-base'] },
        settings,
        mcpManager,
      })

      const detail = verified(service.describeDetail(sid))
      const summary = service.describe(sid)
      expect(detail.hash).toBe(summary?.hash)
      expect(detail.configDigest).toBe(summary?.configDigest)
      expect(detail.effectiveSurfaceDigest).toMatch(/^[0-9a-f]{64}$/u)
      expect(detail.effectiveSurfaceDigest).not.toBe(detail.hash)
      expect('tools' in detail).toBe(false)
      expect(detail.toolNames).toEqual(['bash', 'mcp__browser-macbook__open', 'mcp__jarvis__knowledge_search', 'skill'])

      expect(detail.composition).toMatchObject({
        status: 'available',
        id: 'worker',
        bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app'],
      })
      expect(detail.composition.release).toMatch(/^\d+\.\d+\.\d+/u)

      expect(detail.mcp).toMatchObject({ status: 'available', observed: ['browser-macbook', 'jarvis'] })
      if (detail.mcp.status !== 'available') throw new Error('expected available MCP surface')
      expect(detail.mcp.configured).toEqual([
        { name: 'browser-macbook', configured: true, usable: true, state: 'connected' },
        { name: 'retired', configured: false, usable: false, state: 'failed-cleanup' },
        { name: 'unstable', configured: true, usable: false, state: 'failed-connection' },
      ])

      expect(detail.settings).toMatchObject({
        status: 'available',
        source: 'settings.describe',
        namespaces: [
          { ns: 'mcp-manager', revision: 3 },
          { ns: 'shell', revision: 1 },
        ],
        scope: {
          kind: 'live-editable-namespaces',
          namespaceCount: 2,
          revisionScope: 'process',
          resetsOnRestart: true,
        },
      })
      if (detail.settings.status !== 'available') throw new Error('expected available settings revision')
      expect(detail.settings.revision).toMatch(/^[0-9a-f]{64}$/u)
      expect(settingsCalls.length).toBeGreaterThan(0)
      expect(settingsCalls.every(call => JSON.stringify(call) === JSON.stringify({ redactSecrets: true }))).toBe(true)

      // The detail must not echo manager endpoints, credentials, arguments, diagnostics, or raw schemas.
      const serialized = JSON.stringify(detail)
      expect(serialized).not.toContain('endpoint.example')
      expect(serialized).not.toContain('sk-live-secret')
      expect(serialized).not.toContain('authorization')
      expect(serialized).not.toContain('--token')
      expect(serialized).not.toContain('boom')
      expect(serialized).not.toContain('parameters')
    })

    it('keeps the legacy hash stable while the diagnostic surface digest follows settings', () => {
      let revision = 1
      const { service } = live({ settings: { describe: () => [{ ns: 'shell', revision }] } })
      const first = verified(service.describeDetail(sid))
      revision = 2
      const second = verified(service.describeDetail(sid))
      expect(second.hash).toBe(first.hash)
      expect(second.configDigest).toBe(first.configDigest)
      expect(second.effectiveSurfaceDigest).not.toBe(first.effectiveSurfaceDigest)
    })

    it('converts every manager status without copying raw diagnostics', () => {
      const rows = [
        { name: 'a', configured: true, status: { state: 'connected', toolCount: 0, connectedAt: 0, lastError: 'secret' } },
        { name: 'b', configured: true, status: { state: 'connecting', attempt: 0 } },
        { name: 'c', configured: true, status: { state: 'reconnecting', attempt: 1, maxAttempts: 2, nextRetryAtMs: 0, lastError: 'secret' } },
        { name: 'd', configured: true, status: { state: 'closed', result: { closeConfirmed: true }, lastError: 'secret' } },
        { name: 'e', configured: true, status: { state: 'waiting-credentials', lastError: 'secret' } },
        { name: 'f', configured: true, status: { state: 'waiting-authorization', reason: 'invalid-grant', lastError: 'secret' } },
        { name: 'g', configured: true, status: { state: 'disabled' } },
        { name: 'h', configured: true, status: { state: 'failed', reason: 'load', lastError: 'secret' } },
        { name: 'i', configured: true, status: { state: 'failed', reason: 'cleanup', result: { closeConfirmed: false } } },
        { name: 'j', configured: true, status: { state: 'failed', reason: 'gave-up', lastError: 'secret' } },
      ]
      const detail = verified(live({ mcpManager: { list: () => rows } }).service.describeDetail(sid))
      if (detail.mcp.status !== 'available') throw new Error('expected available MCP surface')
      expect(detail.mcp.configured.map(row => row.state)).toEqual([
        'connected',
        'connecting',
        'reconnecting',
        'closed',
        'waiting-credentials',
        'waiting-authorization',
        'disabled',
        'failed-load',
        'failed-cleanup',
        'failed-connection',
      ])
      expect(detail.mcp.configured.map(row => row.usable)).toEqual([true, false, false, false, false, false, false, false, false, false])
      expect(JSON.stringify(detail)).not.toContain('secret')
    })

    it('reports settings as unavailable rather than inventing a revision', () => {
      const absent = verified(live().service.describeDetail(sid))
      expect(absent.settings).toEqual({ status: 'unavailable', reason: 'settings-absent' })

      const failed = verified(live({
        settings: { describe: () => { throw new Error('settings down') } },
      }).service.describeDetail(sid))
      expect(failed.settings).toEqual({ status: 'unavailable', reason: 'settings-read-failed' })

      const namespaceAbsent = verified(live({
        settings: { describe: () => [{ ns: 'shell', revision: 1 }] },
        config: { settingsNamespace: 'worker' },
      }).service.describeDetail(sid))
      expect(namespaceAbsent.settings).toEqual({ status: 'unavailable', reason: 'settings-namespace-absent' })
    })

    it('reports the configured override with its own scope and never reads settings', () => {
      let reads = 0
      const detail = verified(live({
        settings: { describe: () => { reads += 1; return [{ ns: 'shell', revision: 9 }] } },
        config: { settingsRevision: 'pinned-revision' },
      }).service.describeDetail(sid))
      expect(reads).toBe(0)
      expect(detail.settings).toEqual({
        status: 'available',
        revision: 'pinned-revision',
        source: 'configured',
        namespaces: [],
        scope: { kind: 'configured-override' },
      })
    })

    it('reads one configured settings namespace directly when the provider supports it', () => {
      const reads: string[] = []
      const settings: FakeSettings = {
        describeNamespace: (ns) => { reads.push(ns); return { ns, revision: 4 } },
        describe: () => { throw new Error('the narrow read must not project every namespace') },
      }
      const detail = verified(live({ settings, config: { settingsNamespace: 'worker' } }).service.describeDetail(sid))
      expect(detail.settings).toMatchObject({
        status: 'available',
        source: 'settings.describe',
        namespaces: [{ ns: 'worker', revision: 4 }],
        scope: { kind: 'live-editable-namespaces', namespaceCount: 1, revisionScope: 'process', resetsOnRestart: true },
      })
      expect(reads).toEqual(['worker'])
    })

    it('distinguishes every unavailable reason instead of guessing a composition', () => {
      expect(live({ tools: { schemas: () => { throw new Error('scope') } } }).service.describeDetail(sid))
        .toEqual({ status: 'unavailable', reason: 'tool-scope-unavailable' })
      expect(live({ tools: { schemas: () => ({ not: 'an array' }) } }).service.describeDetail(sid))
        .toEqual({ status: 'unavailable', reason: 'tool-scope-unavailable' })
      expect(live({ tools: { schemas: () => [] } }).service.describeDetail(sid))
        .toEqual({ status: 'unavailable', reason: 'tool-scope-unavailable' })
      expect(live({ tools: { schemas: () => [{ description: 'no name' }] } }).service.describeDetail(sid))
        .toEqual({ status: 'unavailable', reason: 'tool-schema-invalid' })
      expect(harness({
        agents: new Map([['s1', { session: { header: {} } }]]),
        tools: { schemas: () => SCHEMAS },
      }).service.describeDetail(sid)).toEqual({ status: 'unavailable', reason: 'preset-unavailable' })
    })

    it('reports composition as unavailable when the launcher exposes no id', () => {
      const noContext = verified(live().service.describeDetail(sid))
      expect(noContext.composition).toMatchObject({ status: 'unavailable', reason: 'profile-context-absent' })
      expect(noContext.composition.release).toMatch(/^\d+\.\d+\.\d+/u)

      const configured = verified(live({ config: { compositionId: 'enpoi-worker' } }).service.describeDetail(sid))
      expect(configured.composition).toMatchObject({ status: 'available', id: 'enpoi-worker' })

      const nameless = verified(live({ profileContext: { name: '' } }).service.describeDetail(sid))
      expect(nameless.composition).toMatchObject({ status: 'unavailable', reason: 'composition-id-absent' })
    })
  })

  describe('composition-only cold readiness', () => {
    it('reports composition facts without reading tools, settings, MCP, or claiming a session', () => {
      let toolReads = 0
      let settingsReads = 0
      let mcpReads = 0
      const { service } = live({
        tools: { schemas: () => { toolReads += 1; throw new Error('must not mount tools') } },
        settings: { describe: () => { settingsReads += 1; throw new Error('must not read settings') } },
        mcpManager: { list: () => { mcpReads += 1; throw new Error('must not read MCP') } },
        profileContext: { name: 'worker', startedBundles: ['@deepseek-ai/dsh-base'] },
      })
      const composition = service.describeComposition()
      expect(composition.status).toBe('composition-only')
      expect('hash' in composition).toBe(false)
      expect(composition.composition).toMatchObject({ status: 'available', id: 'worker' })
      expect(toolReads).toBe(0)
      expect(settingsReads).toBe(0)
      expect(mcpReads).toBe(0)
    })

    it('reports a stable composition identity before any session exists', () => {
      const { service } = live({
        profileContext: { name: 'worker', startedBundles: ['@deepseek-ai/dsh-base'] },
        config: { presetId: 'orchestrator' },
      })
      const first = service.describeComposition()
      expect(first.profile).toMatchObject({ presetId: 'orchestrator' })
      expect(first.profile?.hash).toMatch(/^[0-9a-f]{64}$/u)
      const second = service.describeComposition()
      expect(second.profile?.hash).toBe(first.profile?.hash)
    })

    it('falls back to the registered default preset for composition identity', () => {
      const { service } = harness({
        profileContext: { name: 'worker', startedBundles: [] },
        agentPresets: { defaultId: 'orchestrator' },
        config: {},
      })
      expect(service.describeComposition().profile).toMatchObject({ presetId: 'orchestrator' })
      const none = harness({ profileContext: { name: 'worker', startedBundles: [] }, config: {} })
      expect(none.service.describeComposition().profile).toBeUndefined()
    })

    it('stays composition-only and explicit when the launcher context is absent', () => {
      const composition = live().service.describeComposition()
      expect(composition).toMatchObject({
        status: 'composition-only',
        composition: { status: 'unavailable', reason: 'profile-context-absent' },
      })
    })
  })

  describe('wire preparation', () => {
    it('bounds names and hashes while never exposing raw schemas or diagnostics', () => {
      const detail = verified(live({
        tools: { schemas: () => MCP_SCHEMAS },
        profileContext: { name: 'worker', startedBundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app'] },
        settings: { describe: () => [{ ns: 'mcp-manager', revision: 1 }, { ns: 'shell', revision: 2 }] },
        mcpManager: {
          list: () => [
            { name: 'browser-macbook', configured: true, status: { state: 'connected', lastError: 'boom https://secret' } },
            { name: 'jarvis', configured: true, status: { state: 'reconnecting', attempt: 1, maxAttempts: 2, nextRetryAtMs: 0, lastError: 'secret' } },
          ],
        },
      }).service.describeDetail(sid))

      const view = toPeerIdentityWireView(detail, {
        ...PEER_IDENTITY_LIMITS,
        maxToolNames: 2,
        maxToolNameLength: 8,
        maxMcpServers: 1,
        maxServerNameLength: 5,
        maxSettingsNamespaces: 1,
        maxNamespaceLength: 4,
        maxCompositionBundles: 1,
        maxBundleNameLength: 5,
        maxCompositionIdLength: 3,
        maxReleaseLength: 4,
        maxRevisionLength: 6,
      })

      expect(view.status).toBe('verified')
      if (view.status !== 'verified') throw new Error('expected verified wire view')
      expect(view.toolNames).toHaveLength(2)
      expect(view.toolNames.every(name => name.length <= 8)).toBe(true)
      expect(view.toolNamesTruncated).toBe(true)
      expect(view.composition.status === 'available' ? view.composition.id : '').toBe('wor')
      expect(view.composition.bundles).toHaveLength(1)
      expect(view.composition.bundlesTruncated).toBe(true)
      expect(view.mcp.status).toBe('available')
      if (view.mcp.status === 'available') {
        expect(view.mcp.observed).toHaveLength(1)
        expect(view.mcp.observedTruncated).toBe(true)
      }
      expect(view.settings.status).toBe('available')
      if (view.settings.status === 'available') {
        expect(view.settings.namespaces).toHaveLength(1)
        expect(view.settings.namespacesTruncated).toBe(true)
      }
      expect(view.hash).toBe(detail.hash)
      expect(view.effectiveSurfaceDigest).toBe(detail.effectiveSurfaceDigest)

      const serialized = JSON.stringify(view)
      expect(serialized).not.toContain('parameters')
      expect(serialized).not.toContain('lastError')
      expect(serialized).not.toContain('boom')
      expect(serialized).not.toContain('secret')
    })

    it('preserves explicit unavailability instead of publishing a partial view', () => {
      expect(toPeerIdentityWireView({ status: 'unavailable', reason: 'no-live-session' }))
        .toEqual({ status: 'unavailable', reason: 'no-live-session' })
    })

    it('narrows a plain peerProfileIdentity service away from the detail seam', () => {
      const { service } = live()
      expect(providesIdentityDetail(service)).toBe(true)
      const plain = { describe: service.describe }
      expect(providesIdentityDetail(plain)).toBe(false)
    })
  })
})
