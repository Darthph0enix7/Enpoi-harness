import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  healKeylessDefault, KILO_MODEL_ID, KILO_ROUTE_ID, ORCHESTRATION_NAMESPACE,
  type SeedSettings,
} from '../src/index.ts'
import {
  KEYLESS_CACHE_FILE, readKeylessDefaultCache, resolveKeylessDefault, selectKeylessFreeModel,
  type KeylessCatalogModel,
} from '../src/keyless.ts'

const originalHome = process.env.DSH_HOME
let home: string

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'dsh-keyless-'))
  process.env.DSH_HOME = home
})

afterEach(() => {
  if (originalHome === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = originalHome
  rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
})

function row(id: string, overrides: Partial<KeylessCatalogModel> = {}): KeylessCatalogModel {
  return {
    id,
    name: id,
    isFree: true,
    context_length: 100_000,
    supported_parameters: ['tools'],
    ...overrides,
  }
}

function listing(rows: KeylessCatalogModel[]): Response {
  return new Response(JSON.stringify({ data: rows }), { status: 200 })
}

describe('selectKeylessFreeModel', () => {
  it('prefers the configured order over a larger structural candidate', () => {
    const models = [
      row('big/model:free', { context_length: 1_000_000 }),
      row('preferred/model:free', { context_length: 100_000 }),
    ]
    expect(selectKeylessFreeModel(models, ['preferred/model:free'])).toEqual({ id: 'preferred/model:free', name: 'preferred/model:free' })
  })

  it('ranks the widest context, then output budget, then id', () => {
    const models = [
      row('b/model:free', { context_length: 200_000 }),
      row('a/model:free', { context_length: 300_000 }),
    ]
    expect(selectKeylessFreeModel(models)?.id).toBe('a/model:free')
    const ties = [
      row('z/model:free', { context_length: 300_000, top_provider: { max_completion_tokens: 9_000 } }),
      row('y/model:free', { context_length: 300_000, top_provider: { max_completion_tokens: 9_000 } }),
    ]
    expect(selectKeylessFreeModel(ties)?.id).toBe('y/model:free')
  })

  it('rejects router, gated, non-tool, non-free, and too-small candidates', () => {
    const models = [
      row('kilo-auto/free'),
      row('openrouter/free'),
      row('gated/model:free', { gated: true }),
      row('no-tools/model:free', { supported_parameters: [] }),
      row('paid/model', { isFree: false, pricing: { prompt: '1', completion: '1' } }),
      row('tiny/model:free', { context_length: 8_000 }),
      row('eligible/model:free'),
    ]
    expect(selectKeylessFreeModel(models)?.id).toBe('eligible/model:free')
  })

  it('returns undefined when nothing qualifies', () => {
    expect(selectKeylessFreeModel([row('kilo-auto/free'), row('paid/model', { isFree: false, pricing: { prompt: '1', completion: '1' } })])).toBeUndefined()
  })
})

describe('resolveKeylessDefault', () => {
  it('selects from the live listing and caches the answer', async () => {
    const fetchImpl = vi.fn(async () => listing([
      row('big/model:free', { context_length: 1_000_000 }),
      row('preferred/model:free'),
    ])) as unknown as typeof fetch
    const resolved = await resolveKeylessDefault({
      baseURL: 'https://api.example.test/gateway/',
      preference: ['preferred/model:free'],
      fallback: { model: 'fallback/model:free' },
      fetchImpl,
    })
    expect(resolved).toMatchObject({ model: 'preferred/model:free', source: 'preference' })
    expect(resolved.catalogIds).toEqual(['big/model:free', 'preferred/model:free'])
    expect(fetchImpl).toHaveBeenCalledWith('https://api.example.test/gateway/models', expect.anything())
    expect(readKeylessDefaultCache('https://api.example.test/gateway')).toMatchObject({
      model: 'preferred/model:free', source: 'cache',
    })
    expect(KEYLESS_CACHE_FILE).toBe('keyless-default.json')
  })

  it('falls back to the cached answer when the listing is unavailable', async () => {
    const fetchImpl = vi.fn(async () => listing([row('cached/model:free')])) as unknown as typeof fetch
    await resolveKeylessDefault({
      baseURL: 'https://api.example.test/gateway',
      fallback: { model: 'fallback/model:free' },
      fetchImpl,
    })
    const offline = await resolveKeylessDefault({
      baseURL: 'https://api.example.test/gateway',
      fallback: { model: 'fallback/model:free' },
      fetchImpl: vi.fn(async () => { throw new Error('offline') }) as unknown as typeof fetch,
    })
    expect(offline).toMatchObject({ model: 'cached/model:free', source: 'cache', reason: 'offline' })
  })

  it('falls back to the shipped constant when the listing and cache are absent', async () => {
    const resolved = await resolveKeylessDefault({
      baseURL: 'https://api.example.test/gateway',
      fallback: { model: 'fallback/model:free', name: 'Fallback' },
      fetchImpl: vi.fn(async () => new Response('nope', { status: 503 })) as unknown as typeof fetch,
    })
    expect(resolved).toMatchObject({ model: 'fallback/model:free', name: 'Fallback', source: 'fallback' })
    expect(resolved.reason).toContain('503')
  })

  it('treats a listing with no eligible model as unavailable', async () => {
    const resolved = await resolveKeylessDefault({
      baseURL: 'https://api.example.test/gateway',
      fallback: { model: 'fallback/model:free' },
      fetchImpl: vi.fn(async () => listing([row('kilo-auto/free'), row('paid/model', { isFree: false, pricing: { prompt: '1', completion: '1' } })])) as unknown as typeof fetch,
    })
    expect(resolved.source).toBe('fallback')
    expect(resolved.reason).toContain('no eligible')
  })
})

describe('healKeylessDefault', () => {
  function fakeSettings(sections: Record<string, unknown>): { settings: SeedSettings; writes: Array<{ ns: string; patch: object }> } {
    const writes: Array<{ ns: string; patch: object }> = []
    return {
      writes,
      settings: {
        describeNamespace: (ns: string) => Object.hasOwn(sections, ns) ? { user: sections[ns] } : undefined,
        update: async (ns, patch) => { writes.push({ ns, patch }) },
      },
    }
  }

  it('never replaces an explicit single pick or persona whose model left the catalogue', async () => {
    const dead = 'retired/model:free'
    const { settings, writes } = fakeSettings({
      'agent-default-model': { provider: KILO_ROUTE_ID, model: dead },
      [ORCHESTRATION_NAMESPACE]: {
        personas: {
          keeper: { provider: KILO_ROUTE_ID, model: dead },
        },
      },
      'llm-pi-ai': {
        providers: {
          [KILO_ROUTE_ID]: { models: [{ id: dead }] },
        },
      },
    })
    await healKeylessDefault(settings, KILO_ROUTE_ID, {
      model: KILO_MODEL_ID, name: 'Live', source: 'catalog', fetchedAt: 1,
      catalogIds: [KILO_MODEL_ID],
    })
    expect(writes).toEqual([])
    expect(settings.describeNamespace('agent-default-model')?.user).toEqual({ provider: KILO_ROUTE_ID, model: dead })
  })

  it('leaves a stored single-model seat and personas alone even when their model left the catalogue', async () => {
    const dead = 'retired/model:free'
    const { settings, writes } = fakeSettings({
      'agent-default-model': { provider: KILO_ROUTE_ID, model: dead, chain: 'free' },
      [ORCHESTRATION_NAMESPACE]: {
        personas: {
          keeper: { provider: KILO_ROUTE_ID, model: dead, chain: 'free' },
          compaction: { provider: KILO_ROUTE_ID, model: 'kept/model:free', chain: 'free' },
        },
      },
      'llm-pi-ai': {
        providers: {
          [KILO_ROUTE_ID]: { models: [{ id: dead }] },
        },
      },
    })
    expect(await healKeylessDefault(settings, KILO_ROUTE_ID, {
      model: KILO_MODEL_ID, name: 'Live', source: 'catalog', fetchedAt: 1,
      catalogIds: [KILO_MODEL_ID, 'kept/model:free'],
    })).toBeUndefined()
    expect(writes).toEqual([])
  })

  it('leaves live choices, other providers, and an offline resolution alone', async () => {
    const { settings, writes } = fakeSettings({
      'agent-default-model': { provider: KILO_ROUTE_ID, model: 'kept/model:free' },
      [ORCHESTRATION_NAMESPACE]: { personas: { keeper: { provider: 'other', model: 'dead/model' } } },
    })
    expect(await healKeylessDefault(settings, KILO_ROUTE_ID, {
      model: KILO_MODEL_ID, source: 'catalog', catalogIds: [KILO_MODEL_ID, 'kept/model:free'],
    })).toBeUndefined()
    expect(writes).toEqual([])
    expect(await healKeylessDefault(settings, KILO_ROUTE_ID, {
      model: KILO_MODEL_ID, source: 'cache',
    })).toBeUndefined()
    expect(writes).toEqual([])
  })
})
