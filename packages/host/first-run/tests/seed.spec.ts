import { Context } from '@deepseek-ai/cordis'

import { describe, expect, it, vi } from 'vitest'

// The boot seed resolves its model from the live catalogue; these tests pin the
// settings writes, so the resolver answers the shipped fallback immediately.
vi.mock('../src/keyless.ts', () => ({
  resolveKeylessDefault: async (options: { fallback: { model: string; name?: string } }) => ({
    model: options.fallback.model,
    ...options.fallback.name === undefined ? {} : { name: options.fallback.name },
    source: 'fallback',
  }),
}))
import {
  FIRST_RUN_SEED_VERSION, KILO_API, KILO_BASE_URL, KILO_DISPLAY_NAME, KILO_FREE_CHAIN_ID,
  KILO_FREE_SEED_MODELS, KILO_KEY_REF, KILO_MODEL_ID, KILO_PERSONA_IDS, KILO_ROUTE_ID, apply,
  Config as SeedConfig, kiloPersonaSeeds, kiloRouteValue, migrateGroupOnlyDefaults,
  seedFirstRun, type SeedSettings,
} from '../src/index.ts'

/** Recorded settings writes plus the projection the seed reads. */
function fakeSettings(
  section: { user?: unknown } | undefined,
  orchestration = true,
): { settings: SeedSettings; writes: Array<{ ns: string; patch: object }> } {
  const writes: Array<{ ns: string; patch: object }> = []
  return {
    writes,
    settings: {
      describeNamespace: (ns: string) => {
        if (ns === 'enpoi-orchestration' && !orchestration) return undefined
        return section
      },
      update: async (ns, patch) => { writes.push({ ns, patch }) },
    },
  }
}

const OPTIONS = { provider: KILO_ROUTE_ID, model: KILO_MODEL_ID, chain: KILO_FREE_CHAIN_ID, version: FIRST_RUN_SEED_VERSION }

describe('first-run Kilo seed', () => {
  it('writes the keyless route, the default model, the personas, and the marker on a fresh document', async () => {
    const { settings, writes } = fakeSettings({ user: {} })
    await expect(seedFirstRun(settings, OPTIONS)).resolves.toBe('seeded')
    expect(writes.map(write => write.ns)).toEqual(['llm-pi-ai', 'agent-default-model', 'enpoi-orchestration', 'first-run'])
    expect(writes[0]?.patch).toEqual({
      providers: {
        kilo: {
          displayName: KILO_DISPLAY_NAME,
          api: KILO_API,
          baseURL: KILO_BASE_URL,
          apiKeyEnv: KILO_KEY_REF,
          keyless: true,
          models: KILO_FREE_SEED_MODELS.map(seed => ({
            id: seed.id,
            name: seed.name,
            cost: { input: 0, output: 0 },
            tools: true,
            contextWindow: 131_072,
          })),
        },
      },
    })
    // The stored default names only the group: the group decides which member
    // serves each request.
    expect(writes[1]?.patch).toEqual({ provider: '', model: '', chain: 'free' })
    expect(writes[2]?.patch).toEqual({ personas: kiloPersonaSeeds(KILO_ROUTE_ID, KILO_MODEL_ID) })
    expect(kiloPersonaSeeds(KILO_ROUTE_ID, KILO_MODEL_ID)['keeper']).toEqual({
      provider: '',
      model: '',
      chain: KILO_FREE_CHAIN_ID,
    })
    expect(Object.keys(kiloPersonaSeeds(KILO_ROUTE_ID, KILO_MODEL_ID)).sort()).toEqual([...KILO_PERSONA_IDS].sort())
    expect(writes[3]?.patch).toEqual({ seedVersion: FIRST_RUN_SEED_VERSION })
  })

  it('honors route overrides and pins the personas to the seeded provider/model', async () => {
    const { settings, writes } = fakeSettings({ user: {} })
    const custom = {
      provider: 'local-gateway',
      model: 'custom/model',
      chain: 'paid-stable',
      version: FIRST_RUN_SEED_VERSION,
      displayName: 'Local Gateway',
      api: 'openai-responses',
      baseURL: 'http://127.0.0.1:9999/v1',
      apiKeyEnv: 'LOCAL_GATEWAY_KEY',
      keyless: false,
    }
    await expect(seedFirstRun(settings, custom)).resolves.toBe('seeded')
    expect(writes[0]?.patch).toEqual({
      providers: {
        'local-gateway': {
          displayName: 'Local Gateway',
          api: 'openai-responses',
          baseURL: 'http://127.0.0.1:9999/v1',
          apiKeyEnv: 'LOCAL_GATEWAY_KEY',
          keyless: false,
          models: [{ id: 'custom/model', name: 'custom/model' }],
        },
      },
    })
    expect(writes[1]?.patch).toEqual({ provider: '', model: '', chain: 'paid-stable' })
    expect(writes[2]?.patch).toEqual({
      personas: {
        keeper: { provider: '', model: '', chain: 'paid-stable' },
        compaction: { provider: '', model: '', chain: 'paid-stable' },
      },
    })
  })

  it('omits the chain when the configured group is blank', async () => {
    const { settings, writes } = fakeSettings({ user: {} })
    await expect(seedFirstRun(settings, { ...OPTIONS, chain: '' })).resolves.toBe('seeded')
    expect(writes[1]?.patch).toEqual({ provider: 'kilo', model: KILO_MODEL_ID })
    expect(writes[2]?.patch).toEqual({
      personas: {
        keeper: { provider: 'kilo', model: KILO_MODEL_ID },
        compaction: { provider: 'kilo', model: KILO_MODEL_ID },
      },
    })
  })

  it('adds the free group when the seat projection already names the shipped pair without one', async () => {
    // The composition projects provider/model defaults into the user section,
    // so a bare "are provider/model filled?" check would leave a fresh install
    // on the flash model with no fallback group. The first boot still owns the
    // shipped pair and must attach `free`.
    const writes: Array<{ ns: string; patch: object }> = []
    const settings: SeedSettings = {
      describeNamespace: (ns) => {
        if (ns === 'llm-pi-ai') return { user: {} }
        if (ns === 'agent-default-model') return { user: { provider: KILO_ROUTE_ID, model: KILO_MODEL_ID } }
        if (ns === 'enpoi-orchestration') return { user: {} }
        return undefined
      },
      update: async (ns, patch) => { writes.push({ ns, patch }) },
    }
    await expect(seedFirstRun(settings, OPTIONS)).resolves.toBe('seeded')
    expect(writes.find(write => write.ns === 'agent-default-model')?.patch).toEqual({ provider: '', model: '', chain: KILO_FREE_CHAIN_ID })
  })

  it('skips the persona write when the fleet namespace is not mounted', async () => {
    const { settings, writes } = fakeSettings({ user: {} }, false)
    await expect(seedFirstRun(settings, OPTIONS)).resolves.toBe('seeded')
    expect(writes.map(write => write.ns)).toEqual(['llm-pi-ai', 'agent-default-model', 'first-run'])
  })

  it('leaves an install that already carries other provider routes alone', async () => {
    const { settings, writes } = fakeSettings({ user: { providers: { anthropic: {} } } })
    await expect(seedFirstRun(settings, OPTIONS)).resolves.toBe('present')
    expect(writes).toEqual([{ ns: 'first-run', patch: { seedVersion: FIRST_RUN_SEED_VERSION } }])
  })

  it('repairs the seat and personas a crashed earlier seed left unwritten', async () => {
    // The route landed, then the process stopped before the default seat.
    const { settings, writes } = fakeSettings({ user: { providers: { kilo: { models: [{ id: KILO_MODEL_ID }] } } } })
    await expect(seedFirstRun(settings, OPTIONS)).resolves.toBe('seeded')
    expect(writes.map(write => write.ns)).toEqual(['agent-default-model', 'enpoi-orchestration', 'first-run'])
    expect(writes[0]?.patch).toEqual({ provider: '', model: '', chain: KILO_FREE_CHAIN_ID })
    expect(writes[1]?.patch).toEqual({ personas: kiloPersonaSeeds(KILO_ROUTE_ID, KILO_MODEL_ID) })
    expect(writes[2]?.patch).toEqual({ seedVersion: FIRST_RUN_SEED_VERSION })
  })

  it('writes only the missing persona and keeps an operator assignment', async () => {
    const keeper = { provider: 'acme', model: 'own-model' }
    // The fake serves one projection for every namespace, so the persona state
    // rides the same object the seed reads.
    const { settings, writes } = fakeSettings({
      user: { providers: { kilo: {} }, personas: { keeper } },
    })
    await expect(seedFirstRun(settings, OPTIONS)).resolves.toBe('seeded')
    expect(writes.map(write => write.ns)).toEqual(['agent-default-model', 'enpoi-orchestration', 'first-run'])
    expect(writes[1]?.patch).toEqual({
      personas: { compaction: kiloPersonaSeeds(KILO_ROUTE_ID, KILO_MODEL_ID)['compaction'] },
    })
  })

  it('keeps an operator default seat while finishing the persona write', async () => {
    const { settings, writes } = fakeSettings({
      user: {
        providers: { kilo: {} },
        provider: 'acme',
        model: 'own-model',
      },
    })
    await expect(seedFirstRun(settings, OPTIONS)).resolves.toBe('seeded')
    expect(writes.map(write => write.ns)).toEqual(['enpoi-orchestration', 'first-run'])
    expect(writes[0]?.patch).toEqual({ personas: kiloPersonaSeeds(KILO_ROUTE_ID, KILO_MODEL_ID) })
  })

  it('reports an unmounted settings service or namespace without writing', async () => {
    const absentService = fakeSettings(undefined)
    await expect(seedFirstRun(undefined, OPTIONS)).resolves.toBe('unavailable')
    await expect(seedFirstRun(absentService.settings, OPTIONS)).resolves.toBe('unavailable')
    expect(absentService.writes).toEqual([])
  })

  it('builds a keyless route value whose model entry follows the configured model', () => {
    expect(kiloRouteValue(KILO_MODEL_ID)).toMatchObject({ keyless: true, apiKeyEnv: KILO_KEY_REF, baseURL: KILO_BASE_URL })
    const custom = kiloRouteValue('other-model').models as Array<{ id: string; name: string }>
    expect(custom[0]).toEqual({ id: 'other-model', name: 'other-model' })
    expect(custom.slice(1).map(entry => entry.id)).toEqual(KILO_FREE_SEED_MODELS.map(seed => seed.id))
  })

  it('keeps today\'s values as the route defaults', () => {
    expect(kiloRouteValue()).toMatchObject({
      displayName: KILO_DISPLAY_NAME,
      api: KILO_API,
      baseURL: KILO_BASE_URL,
      apiKeyEnv: KILO_KEY_REF,
      keyless: true,
    })
  })
})

/**
 * A live-document settings double plus the real plugin context pieces `apply`
 * touches. `marker` is the volatile the loader resolves before the seed runs,
 * so a later boot reads back whatever a previous seed stored.
 */
function applyHarness(initial: Record<string, unknown> = {}, marker?: string): {
  document: Record<string, unknown>
  writes: Array<{ ns: string; patch: object }>
  config: SeedConfig
  ctx: Context
} {
  const document = structuredClone(initial)
  const writes: Array<{ ns: string; patch: object }> = []
  const settings = {
    configure: () => {},
    describeNamespace: (ns: string) => ({ user: document[ns] }),
    update: async (ns: string, patch: object) => {
      writes.push({ ns, patch })
      const merge = (under: unknown, over: unknown): unknown => {
        if (under === null || typeof under !== 'object' || Array.isArray(under)
          || over === null || typeof over !== 'object' || Array.isArray(over)) return over
        const result: Record<string, unknown> = { ...under as Record<string, unknown> }
        for (const [key, value] of Object.entries(over as Record<string, unknown>)) {
          result[key] = Object.hasOwn(result, key) ? merge(result[key], value) : value
        }
        return result
      }
      document[ns] = merge(document[ns], patch)
    },
  }
  const ctx = new Context()
  ctx.provide('settings', settings as never)
  ctx.provide('loader', { await: async () => {} } as never)
  const config: SeedConfig = {
    enabled: true,
    provider: KILO_ROUTE_ID,
    model: KILO_MODEL_ID,
    chain: KILO_FREE_CHAIN_ID,
    displayName: KILO_DISPLAY_NAME,
    api: KILO_API,
    baseURL: KILO_BASE_URL,
    apiKeyEnv: KILO_KEY_REF,
    keyless: true,
    seedVersion: { get: () => marker },
    freeModelPreference: { get: () => [] },
    discoveryTimeoutMs: { get: () => 1 },
  }
  return { document, config, ctx, writes }
}

/** Let the plugin's fire-and-forget `loader.await().then(...)` chain settle. */
async function settle(): Promise<void> {
  await new Promise((resolve) => { setTimeout(resolve, 0) })
}

describe('first-run seed marker', () => {
  it('writes the free default once per settings document and never re-adds a removed route', async () => {
    const harness = applyHarness()
    apply(harness.ctx, harness.config)
    await vi.waitFor(() => { expect(harness.writes).toHaveLength(4) })
    expect(harness.document['agent-default-model']).toEqual({
      provider: '',
      model: '',
      chain: KILO_FREE_CHAIN_ID,
    })
    expect(harness.document['first-run']).toEqual({ seedVersion: FIRST_RUN_SEED_VERSION })

    // A later boot reads the stored marker. The operator removed the seeded
    // route in between, and the seed must not put it (or the default) back.
    delete harness.document['llm-pi-ai']
    delete harness.document['agent-default-model']
    const later = applyHarness(harness.document, FIRST_RUN_SEED_VERSION)
    apply(later.ctx, later.config)
    await settle()
    expect(later.writes).toEqual([])
    expect(later.document['llm-pi-ai']).toBeUndefined()
    expect(later.document['agent-default-model']).toBeUndefined()
    await harness.ctx.fiber.dispose()
    await later.ctx.fiber.dispose()
  })

  it('fills the missing seat and personas on the boot after a partial seed', async () => {
    // The earlier boot wrote only the route and died before the seat write;
    // the marker is unset, so this boot finishes the remaining pieces.
    const harness = applyHarness({ 'llm-pi-ai': { providers: { kilo: { models: [] } } } })
    apply(harness.ctx, harness.config)
    await vi.waitFor(() => { expect(harness.writes).toHaveLength(3) })
    expect(harness.writes.map(write => write.ns)).toEqual(['agent-default-model', 'enpoi-orchestration', 'first-run'])
    expect(harness.document['agent-default-model']).toEqual({
      provider: '',
      model: '',
      chain: KILO_FREE_CHAIN_ID,
    })
    expect((harness.document['enpoi-orchestration'] as Record<string, unknown>).personas).toEqual(
      kiloPersonaSeeds(KILO_ROUTE_ID, KILO_MODEL_ID),
    )
    expect(harness.document['first-run']).toEqual({ seedVersion: FIRST_RUN_SEED_VERSION })
    await harness.ctx.fiber.dispose()
  })

  it('rewrites seed-owned rows with the free group to group-only and reports ambiguous ones', async () => {
    const harness = applyHarness({
      'agent-default-model': { provider: KILO_ROUTE_ID, model: KILO_MODEL_ID, chain: KILO_FREE_CHAIN_ID },
      'enpoi-orchestration': {
        personas: {
          keeper: { provider: KILO_ROUTE_ID, model: 'particle-ai/particle-1:free', chain: KILO_FREE_CHAIN_ID },
          compaction: { provider: 'acme', model: 'own', chain: 'paid' },
          oracle: { provider: KILO_ROUTE_ID, model: KILO_MODEL_ID },
        },
      },
    }, '2026-09-28.1')
    apply(harness.ctx, harness.config)
    await vi.waitFor(() => { expect(harness.writes).toHaveLength(3) })
    expect(harness.document['agent-default-model']).toEqual({
      provider: '',
      model: '',
      chain: KILO_FREE_CHAIN_ID,
    })
    expect((harness.document['enpoi-orchestration'] as Record<string, unknown>).personas).toEqual({
      keeper: { provider: '', model: '', chain: KILO_FREE_CHAIN_ID },
      compaction: { provider: 'acme', model: 'own', chain: 'paid' },
      // A free row without a chain cannot be told apart from a deliberate
      // single free pick, so it stays exactly as stored.
      oracle: { provider: KILO_ROUTE_ID, model: KILO_MODEL_ID },
    })
    expect(harness.document['first-run']).toEqual({ seedVersion: FIRST_RUN_SEED_VERSION })
    await harness.ctx.fiber.dispose()
  })

  it('migrates an old-marker chainless free kilo seat to the group and keeps its effort', async () => {
    const harness = applyHarness({
      'agent-default-model': {
        provider: KILO_ROUTE_ID,
        model: 'particle-ai/particle-1:free',
        reasoningEffort: 'high',
      },
      'first-run': { seedVersion: '2026-12-22.1' },
    }, '2026-12-22.1')
    apply(harness.ctx, harness.config)
    await vi.waitFor(() => { expect(harness.writes).toHaveLength(2) })
    expect(harness.document['agent-default-model']).toEqual({
      provider: '', model: '', chain: KILO_FREE_CHAIN_ID, reasoningEffort: 'high',
    })
    expect(harness.document['first-run']).toEqual({ seedVersion: FIRST_RUN_SEED_VERSION })
    // A second boot with the new marker changes nothing.
    const second = applyHarness({ ...harness.document }, FIRST_RUN_SEED_VERSION)
    apply(second.ctx, second.config)
    await settle()
    expect(second.writes).toEqual([])
    expect(second.document['agent-default-model']).toEqual({
      provider: '', model: '', chain: KILO_FREE_CHAIN_ID, reasoningEffort: 'high',
    })
    await harness.ctx.fiber.dispose()
    await second.ctx.fiber.dispose()
  })

  it('keeps a chainless free seat as a single model when the marker is current', async () => {
    const harness = applyHarness({
      'agent-default-model': {
        provider: KILO_ROUTE_ID,
        model: 'particle-ai/particle-1:free',
        reasoningEffort: 'high',
      },
      'first-run': { seedVersion: FIRST_RUN_SEED_VERSION },
    }, FIRST_RUN_SEED_VERSION)
    apply(harness.ctx, harness.config)
    await settle()
    expect(harness.writes).toEqual([])
    expect(harness.document['agent-default-model']).toEqual({
      provider: KILO_ROUTE_ID,
      model: 'particle-ai/particle-1:free',
      reasoningEffort: 'high',
    })
    await harness.ctx.fiber.dispose()
  })

  it('never migrates paid or non-kilo chainless free rows', async () => {
    const harness = applyHarness({
      'agent-default-model': { provider: 'acme', model: 'particle-ai/particle-1:free' },
      'first-run': { seedVersion: '2026-12-22.1' },
    }, '2026-12-22.1')
    apply(harness.ctx, harness.config)
    await vi.waitFor(() => { expect(harness.writes).toHaveLength(1) })
    expect(harness.document['agent-default-model']).toEqual({
      provider: 'acme', model: 'particle-ai/particle-1:free',
    })
    const paid = applyHarness({
      'agent-default-model': { provider: KILO_ROUTE_ID, model: 'kilo-auto/balanced' },
      'first-run': { seedVersion: '2026-12-22.1' },
    }, '2026-12-22.1')
    apply(paid.ctx, paid.config)
    await vi.waitFor(() => { expect(paid.writes).toHaveLength(1) })
    expect(paid.document['agent-default-model']).toEqual({
      provider: KILO_ROUTE_ID, model: 'kilo-auto/balanced',
    })
    await harness.ctx.fiber.dispose()
    await paid.ctx.fiber.dispose()
  })

  it('runs the group-only migration once and never touches a later member pick', async () => {
    // An existing install carries the old marker and a seeded row.
    const harness = applyHarness({
      'agent-default-model': { provider: KILO_ROUTE_ID, model: KILO_MODEL_ID, chain: KILO_FREE_CHAIN_ID },
      'first-run': { seedVersion: '2026-09-28.1' },
    }, '2026-09-28.1')
    apply(harness.ctx, harness.config)
    await vi.waitFor(() => { expect(harness.writes).toHaveLength(2) })
    expect(harness.document['agent-default-model']).toEqual({
      provider: '', model: '', chain: KILO_FREE_CHAIN_ID,
    })
    expect(harness.document['first-run']).toEqual({ seedVersion: FIRST_RUN_SEED_VERSION })
    await harness.ctx.fiber.dispose()

    // The owner then deliberately picks one member inside the group.
    const picked = {
      'agent-default-model': { provider: KILO_ROUTE_ID, model: 'nvidia/nemotron-3-ultra-550b-a55b:free', chain: KILO_FREE_CHAIN_ID },
      'enpoi-orchestration': { personas: { keeper: { provider: KILO_ROUTE_ID, model: 'nvidia/nemotron-3.5-lightning:free', chain: KILO_FREE_CHAIN_ID } } },
      'first-run': { seedVersion: FIRST_RUN_SEED_VERSION },
    }
    const later = applyHarness(picked, FIRST_RUN_SEED_VERSION)
    apply(later.ctx, later.config)
    await settle()
    expect(later.writes).toEqual([])
    expect(later.document['agent-default-model']).toEqual(picked['agent-default-model'])
    expect(later.document['enpoi-orchestration']).toEqual(picked['enpoi-orchestration'])
    await later.ctx.fiber.dispose()
  })

  it('migrates only seed-owned rows and leaves operator choices untouched', async () => {
    const writes: Array<{ ns: string; patch: object }> = []
    const reports: string[] = []
    let seat: Record<string, unknown> = { provider: 'kilo', model: KILO_MODEL_ID, chain: 'free' }
    let personas: Record<string, unknown> = {
      keeper: { provider: 'kilo', model: 'particle-ai/particle-1:free', chain: 'free', reasoningEffort: 'low' },
      compaction: { provider: 'acme', model: 'paid', chain: 'free' },
      oracle: { provider: 'kilo', model: 'kilo-auto/balanced', chain: 'free' },
    }
    const settings: SeedSettings = {
      describeNamespace: ns => ns === 'agent-default-model'
        ? { user: seat }
        : ns === 'enpoi-orchestration' ? { user: { personas } } : undefined,
      update: async (ns, patch) => { writes.push({ ns, patch }) },
    }
    const logger = { info: (_message: string, ...args: unknown[]) => { reports.push(String(args[0])) } }
    await expect(migrateGroupOnlyDefaults(settings, { provider: 'kilo', chain: 'free', logger })).resolves.toBe(true)
    expect(writes).toEqual([
      { ns: 'agent-default-model', patch: { provider: '', model: '', chain: 'free' } },
      { ns: 'enpoi-orchestration', patch: { personas: {
        keeper: { provider: '', model: '', chain: 'free', reasoningEffort: 'low' },
      } } },
    ])
    // A chainless free kilo seat is the old implicitFree row: it migrates to
    // the group and keeps its effort.
    writes.length = 0
    seat = { provider: 'kilo', model: 'particle-ai/particle-1:free', reasoningEffort: 'low' }
    personas = {}
    await expect(migrateGroupOnlyDefaults(settings, { provider: 'kilo', chain: 'free', logger })).resolves.toBe(true)
    expect(writes).toEqual([
      { ns: 'agent-default-model', patch: { provider: '', model: '', chain: 'free' } },
    ])
    // A paid model, another provider, another group, or a single-model pick
    // with no chain is never rewritten.
    writes.length = 0
    seat = { provider: 'acme', model: KILO_MODEL_ID, chain: 'free' }
    personas = {
      compaction: { provider: 'kilo', model: 'paid/model', chain: 'free' },
      oracle: { provider: 'kilo', model: KILO_MODEL_ID, chain: 'stable' },
      keeper: { provider: 'kilo', model: KILO_MODEL_ID },
    }
    await expect(migrateGroupOnlyDefaults(settings, { provider: 'kilo', chain: 'free', logger })).resolves.toBe(false)
    expect(writes).toEqual([])
    expect(reports).toEqual(['personas.keeper'])
    // Already group-only is a no-op.
    writes.length = 0
    seat = { provider: '', model: '', chain: 'free' }
    personas = { keeper: { provider: '', model: '', chain: 'free' } }
    await expect(migrateGroupOnlyDefaults(settings, { provider: 'kilo', chain: 'free', logger })).resolves.toBe(false)
    expect(writes).toEqual([])
  })

  it('defaults the seed to the measured working free model and the shipped free group', () => {
    expect(SeedConfig({} as SeedConfig)).toMatchObject({
      provider: 'kilo',
      model: 'baidu/ernie-5.5-flash-preview:free',
      chain: 'free',
      keyless: true,
    })
  })
})
