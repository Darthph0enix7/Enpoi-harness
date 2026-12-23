import { createServer } from 'node:http'
import type { IncomingMessage, Server, ServerResponse } from 'node:http'
import { existsSync, readFileSync, readdirSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { discoveredModelsFor, resetDiscoveredModelsCache } from '@deepseek-ai/dsh-llm-pi-ai/src/discovered.ts'
import { resolveRouteModels } from '@deepseek-ai/dsh-llm-pi-ai/src/catalog.ts'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Config, type RouteCapacity } from '../src/index.ts'
import {
  apply,
  commandCodeCatalogPath,
  MAX_MODEL_LISTING_BYTES,
  DEFAULT_MODELS_DEV_URL,
  describeSyncFailure,
  discoveredCachePath,
  fetchModels,
  isCatalogRoute,
  loadCatalogOverlays,
  loadCommandCodeCatalog,
  mergeConfiguredModels,
  mergeDiscoveredModels,
  mergeDiscoveredRoute,
  modelListingRequest,
  modelsDevCachePath,
  modelsDevCostTiers,
  modelsDevReleaseDate,
  normalizeListingEntry,
  osCacheDir,
  planRouteModels,
  refreshModelsDevOnline,
  resolveDshHome,
  writeDiscoveredRoute,
} from '../src/index.ts'
import { loadCapabilityHints } from '../src/capability-hints.ts'

const servers: Server[] = []
const directories: string[] = []
const contexts: Context[] = []

afterEach(async () => {
  vi.unstubAllGlobals()
  resetDiscoveredModelsCache()
  for (const context of contexts.splice(0)) await context.fiber.dispose()
  Reflect.deleteProperty(process.env, 'DSH_DISCOVERED_MODELS')
  Reflect.deleteProperty(process.env, 'DSH_COMMANDCODE_CATALOG')
  Reflect.deleteProperty(process.env, 'DSH_MODELS_DEV_PATH')
  Reflect.deleteProperty(process.env, 'DSH_CATALOG_OVERLAYS')
  await Promise.all(servers.splice(0).map(server => new Promise(resolve => server.close(resolve))))
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

/** Serve one scripted listing reply and record each request's path and headers. */
async function listingServer(
  status: number,
  body: string,
): Promise<{ url: string; paths: string[]; headers: Array<Record<string, string | string[] | undefined>> }> {
  const paths: string[] = []
  const headers: Array<Record<string, string | string[] | undefined>> = []
  const server = createServer((request: IncomingMessage, response: ServerResponse) => {
    paths.push(request.url ?? '')
    headers.push({ ...request.headers })
    response.writeHead(status, { 'content-type': 'application/json' })
    response.end(body)
  })
  servers.push(server)
  await new Promise<void>(resolve => { server.listen(0, '127.0.0.1', resolve) })
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('no port')
  return { url: `http://127.0.0.1:${String(address.port)}`, paths, headers }
}

/** One Kilo-shaped `:free` model, fully disclosed. */
const DISCLOSED = {
  id: 'vendor/model:free',
  name: 'Vendor Model (Free)',
  context_length: 131_072,
  top_provider: { context_length: 131_072, max_completion_tokens: 8192 },
  architecture: { input_modalities: ['text', 'image'] },
  supported_parameters: ['tools', 'reasoning'],
  pricing: { prompt: '0', completion: '0' },
  isFree: true,
}

/** A row that discloses nothing but its id. */
const UNDISCLOSED = { id: 'zzz-mystery-endpoint-model-77' }

describe('listing normalization', () => {
  it('reads capacities, modalities, tools, pricing, and free-ness, and dedupes ids', async () => {
    const { url, paths } = await listingServer(200, JSON.stringify({ data: [DISCLOSED, DISCLOSED, UNDISCLOSED, { not: 'a model' }] }))
    const live = await fetchModels(url, undefined)
    expect(paths).toEqual(['/models'])
    expect(live.map(model => model.id)).toEqual(['vendor/model:free', 'zzz-mystery-endpoint-model-77'])
    expect(live[0]).toEqual({
      id: 'vendor/model:free',
      name: 'Vendor Model (Free)',
      contextWindow: 131_072,
      maxTokens: 8192,
      input: ['text', 'image'],
      tools: true,
      reasoning: true,
      pricing: { prompt: '0', completion: '0' },
      isFree: true,
    })
    // An id-only row stays id-only: nothing is invented for it.
    expect(live[1]).toEqual({ id: 'zzz-mystery-endpoint-model-77' })
    expect(normalizeListingEntry({ id: 'x', supported_parameters: ['temperature'] }))
      .toMatchObject({ id: 'x', tools: false, reasoning: false })
  })

  it('maps the full modality vocabulary from a listing and drops unknown tokens', () => {
    expect(normalizeListingEntry({
      id: 'omni',
      architecture: { input_modalities: ['text', 'image', 'audio', 'video', 'pdf', 'file'] },
    })?.input).toEqual(['text', 'image', 'audio', 'video', 'pdf'])
    // `vision` is the one alias mapped; an unrecognized token is not guessed at.
    expect(normalizeListingEntry({ id: 'v', input_modalities: ['vision'] })?.input).toEqual(['image'])
    expect(normalizeListingEntry({ id: 'u', input_modalities: ['file'] })).toEqual({ id: 'u' })
  })

  it('marks a listing-marked non-free model gated with the sign-in reason', () => {
    // The Kilo listing carries `isFree` per row: 18 free, 376 sign-in/paid-only.
    const paid = normalizeListingEntry({ id: 'kilo-auto/efficient', isFree: false })
    expect(paid).toMatchObject({ id: 'kilo-auto/efficient', isFree: false, gated: true, gateReason: 'sign-in required' })
    // A free model is not gated; an undisclosed price is not a gate either.
    expect(normalizeListingEntry({ id: 'kilo-auto/free', isFree: true })).toEqual({ id: 'kilo-auto/free', isFree: true })
    expect(normalizeListingEntry({ id: 'mystery' })).toEqual({ id: 'mystery' })
  })
})

describe('discovered-cache records', () => {
  it('marks a model nothing described as unverified and persists no invented capacities', () => {
    const [record] = mergeDiscoveredModels('kilo', [{ id: 'zzz-mystery-endpoint-model-77' }], undefined)
    // Capacity defaults resolve at request time from the route profile; a
    // record nothing sized must not persist an adapter default as a fact.
    expect(record).toEqual({ id: 'zzz-mystery-endpoint-model-77', name: 'Zzz Mystery Endpoint Model 77', unverified: true })
    expect(record).not.toHaveProperty('contextWindow')
    expect(record).not.toHaveProperty('maxTokens')
    const [known] = mergeDiscoveredModels('kilo', [{ id: 'vendor/model:free', input: ['text', 'image'], tools: true }], undefined)
    expect(known).toMatchObject({ input: ['text', 'image'], tools: true })
    expect(known?.unverified).toBeUndefined()
  })

  it('never persists an operator capacityDefaults assumption as a per-model fact', async () => {
    const { url } = await listingServer(200, JSON.stringify({ data: [{ id: 'zzz-unsized-model' }] }))
    const directory = mkdtempSync(join(tmpdir(), 'dsh-capacity-'))
    directories.push(directory)
    process.env.DSH_DISCOVERED_MODELS = join(directory, 'discovered-models.json')
    process.env.DSH_MODELS_DEV_PATH = writeFreshCatalog(directory, {})
    stubProviderNetwork()
    const harness = syncHarness(
      { alpha: { baseURL: url, api: 'openai-completions', models: [] } },
      {},
      {
        capacityDefaults: {
          alpha: {
            prefixes: { zzz: { contextWindow: 1_000_000, maxTokens: 131_072 } },
            default: { contextWindow: 1_000_000, maxTokens: 64_000 },
          },
        },
      },
    )
    try {
      await vi.waitFor(() => { expect(harness.mutations).toHaveLength(1) })
    } finally {
      harness.dispose()
    }
    const persisted = harness.mutations[0]!.ops[0]!.value[0]!
    expect(persisted).toMatchObject({ id: 'zzz-unsized-model' })
    expect(persisted).not.toHaveProperty('contextWindow')
    expect(persisted).not.toHaveProperty('maxTokens')
    const cache = JSON.parse(readFileSync(join(directory, 'discovered-models.json'), 'utf8')) as {
      routes: Record<string, { models: Array<Record<string, unknown>> }>
    }
    expect(cache.routes.alpha?.models[0]).toMatchObject({ id: 'zzz-unsized-model' })
    expect(cache.routes.alpha?.models[0]).not.toHaveProperty('contextWindow')
    expect(cache.routes.alpha?.models[0]).not.toHaveProperty('maxTokens')
  })

  it('still parses an operator capacityDefaults declaration without throwing', () => {
    expect(() => Config({
      capacityDefaults: { alpha: { default: { contextWindow: 1_000_000, maxTokens: 64_000 } } },
    })).not.toThrow()
  })

  it('ships no capacityDefaults route guesses in the plugin patch', () => {
    const patch = readFileSync(new URL('../cordis.patch.yml', import.meta.url), 'utf8')
    expect(patch).not.toContain('capacityDefaults')
  })

  it('leaves an unsized discovered record to the labeled route default at resolution time', () => {
    const catalog = resolveRouteModels({
      provider: 'acme-gateway',
      api: 'openai-completions',
      baseURL: 'https://acme.test',
      catalogAuthority: 'endpoint',
      discoveredModels: [{ id: 'zzz-unsized-model', source: 'discovered', discoveredAt: 1 }],
      defaultContextWindow: 262_144,
      defaultMaxTokens: 32_768,
      defaultInput: ['text'],
    })
    expect(catalog.models[0]).toMatchObject({
      id: 'zzz-unsized-model',
      contextWindow: 262_144,
      maxTokens: 32_768,
    })
    expect(catalog.facts.get('zzz-unsized-model')).toMatchObject({
      contextWindow: 'default',
      maxTokens: 'default',
    })
  })

  it('persists the gate flag and reason through the discovered and configured records', () => {
    const [discovered] = mergeDiscoveredModels('kilo', [{ id: 'kilo-auto/efficient', isFree: false }], undefined)
    expect(discovered).toMatchObject({ id: 'kilo-auto/efficient', isFree: false, gated: true, gateReason: 'sign-in required' })
    expect(discovered?.gated).toBe(true)
    const merge = mergeConfiguredModels(
      'kilo',
      [{ id: 'kilo-auto/efficient', name: 'Auto Efficient', contextWindow: 1_000_000, maxTokens: 65_536 }],
      [{ id: 'kilo-auto/efficient', isFree: false }],
      undefined,
    )
    expect(merge.models[0]).toMatchObject({ id: 'kilo-auto/efficient', gated: true, gateReason: 'sign-in required' })
  })

  it('is idempotent: an unchanged listing keeps every discoveredAt and fetchedAt', () => {
    const models = mergeDiscoveredModels('kilo', [{ id: 'a' }, { id: 'b' }], undefined)
    const first = mergeDiscoveredRoute(undefined, 'https://kilo.test', models, 1000)
    expect(first.models.map(model => model.discoveredAt)).toEqual([1000, 1000])
    const second = mergeDiscoveredRoute(first, 'https://kilo.test', models, 2000)
    expect(second).toEqual(first)
    expect(second.fetchedAt).toBe(1000)
    // A changed entry re-stamps only itself; its siblings keep their stamp.
    const changed = mergeDiscoveredRoute(first, 'https://kilo.test', [{ ...models[0]!, name: 'renamed' }, models[1]!], 2000)
    expect(changed.models.map(model => model.discoveredAt)).toEqual([2000, 1000])
    expect(changed.fetchedAt).toBe(2000)
  })

  it('writes the cache atomically and byte-identically for an unchanged listing', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'dsh-sync-'))
    directories.push(directory)
    process.env.DSH_DISCOVERED_MODELS = join(directory, 'discovered-models.json')
    const record = mergeDiscoveredRoute(undefined, 'https://kilo.test', mergeDiscoveredModels('kilo', [{ id: 'a' }], undefined), 1234)
    await writeDiscoveredRoute('kilo', record)
    const first = readFileSync(discoveredCachePath(), 'utf8')
    await writeDiscoveredRoute('kilo', mergeDiscoveredRoute(record, 'https://kilo.test', mergeDiscoveredModels('kilo', [{ id: 'a' }], undefined), 9999))
    expect(readFileSync(discoveredCachePath(), 'utf8')).toBe(first)
    expect(JSON.parse(first).routes.kilo).toMatchObject({ fetchedAt: 1234, models: [{ id: 'a', source: 'discovered', discoveredAt: 1234 }] })
    // The write is atomic: no temp sibling survives a successful rename.
    expect(readdirSync(dirname(discoveredCachePath())).some(name => name.includes('.tmp-'))).toBe(false)
  })

  it('serializes concurrent writes so distinct routes both survive', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'dsh-sync-'))
    directories.push(directory)
    process.env.DSH_DISCOVERED_MODELS = join(directory, 'discovered-models.json')
    const first = mergeDiscoveredRoute(undefined, 'https://a.test', mergeDiscoveredModels('a', [{ id: 'a1' }], undefined), 1)
    const second = mergeDiscoveredRoute(undefined, 'https://b.test', mergeDiscoveredModels('b', [{ id: 'b1' }], undefined), 1)
    await Promise.all([writeDiscoveredRoute('a', first), writeDiscoveredRoute('b', second)])
    const document = JSON.parse(readFileSync(discoveredCachePath(), 'utf8')) as {
      routes: Record<string, { models: Array<{ id: string }> }>
    }
    expect(Object.keys(document.routes).sort()).toEqual(['a', 'b'])
    expect(document.routes.a?.models.map(model => model.id)).toEqual(['a1'])
    expect(document.routes.b?.models.map(model => model.id)).toEqual(['b1'])
  })
})

describe('capability provenance', () => {
  it('persists a heuristic-only model at the floor, marked unverified, with the guess in capabilityHints', () => {
    const [discovered] = mergeDiscoveredModels('kilo', [{ id: 'zzz-gpt-5-mini-alias' }], undefined)
    // The cache carries the floor and the marker; the hint claim never becomes
    // a modality there.
    expect(discovered).toMatchObject({ id: 'zzz-gpt-5-mini-alias', unverified: true })
    expect(discovered?.input).toBeUndefined()

    const merge = mergeConfiguredModels('kilo', undefined, [{ id: 'zzz-gpt-5-mini-alias' }], undefined)
    expect(merge.models[0]).toMatchObject({
      id: 'zzz-gpt-5-mini-alias',
      input: ['text'],
      reasoning: false,
      unverified: true,
      capabilityHints: { input: ['image', 'pdf'], reasoning: true, source: 'shipped-hints' },
    })
  })

  it('leaves a fully disclosed model untouched, with no hint claim', () => {
    const merge = mergeConfiguredModels('kilo', undefined, [{
      id: 'vendor/model:free', input: ['text', 'image'], reasoning: true, tools: true,
    }], undefined)
    expect(merge.models[0]).toMatchObject({ input: ['text', 'image'], reasoning: true, tools: true })
    expect(merge.models[0]!.unverified).toBeUndefined()
    expect(merge.models[0]!.capabilityHints).toBeUndefined()
  })

  it('keeps a disclosed modality a fact and its unhinted discovered input when reasoning was only hinted', () => {
    const live = [{ id: 'zzz-gpt-5-mini-alias', input: ['text'] as Array<'text'> }]
    const merge = mergeConfiguredModels('kilo', undefined, live, undefined)
    expect(merge.models[0]).toMatchObject({
      input: ['text'],
      reasoning: false,
      unverified: true,
      capabilityHints: { reasoning: true, source: 'shipped-hints' },
    })
    expect((merge.models[0]!.capabilityHints as { input?: unknown }).input).toBeUndefined()

    const [discovered] = mergeDiscoveredModels('kilo', live, undefined)
    expect(discovered).toMatchObject({ input: ['text'], unverified: true })
  })

  it('treats an explicit reasoning:false as a disclosure that blocks the reasoning hint', () => {
    const merge = mergeConfiguredModels('kilo', undefined, [{ id: 'zzz-gpt-5-mini-alias', reasoning: false }], undefined)
    expect(merge.models[0]).toMatchObject({ reasoning: false, unverified: true })
    // The modality hint still applies (image was never disclosed), but no
    // reasoning hint contradicts the disclosure of absence.
    expect(merge.models[0]!.capabilityHints).toEqual({ input: ['image', 'pdf'], source: 'shipped-hints' })
  })

  it('never turns an id-hint exclusion into a tools claim', () => {
    const merge = mergeConfiguredModels('kilo', undefined, [{ id: 'zzz-embed-vision-model' }], undefined)
    expect(merge.models[0]).not.toHaveProperty('tools')
    expect(merge.models[0]!.capabilityHints).toMatchObject({ input: ['image'], source: 'shipped-hints' })
    const [discovered] = mergeDiscoveredModels('kilo', [{ id: 'zzz-embed-vision-model' }], undefined)
    expect(discovered).not.toHaveProperty('tools')
  })

  it('lets a per-model owner override win over the shipped hints', () => {
    const context = {
      table: loadCapabilityHints(),
      override: { routes: { kilo: { models: { 'zzz-whisper-clone': { input: ['image'] } } } } },
    }
    const overridden = mergeConfiguredModels('kilo', undefined, [{ id: 'zzz-whisper-clone' }], context)
    expect(overridden.models[0]).toMatchObject({
      input: ['text'],
      reasoning: false,
      capabilityHints: { input: ['image'], source: 'owner-override' },
    })
    const shipped = mergeConfiguredModels('kilo', undefined, [{ id: 'zzz-whisper-clone' }], undefined)
    expect(shipped.models[0]).toMatchObject({ capabilityHints: { input: ['audio'], source: 'shipped-hints' } })
  })

  it('lets a route family replacement suppress a shipped operand', () => {
    const context = { table: loadCapabilityHints(), override: { routes: { kilo: { hints: { audio: [] } } } } }
    const merge = mergeConfiguredModels('kilo', undefined, [{ id: 'zzz-whisper-clone' }], context)
    expect(merge.models[0]!.capabilityHints).toEqual({ source: 'owner-override' })
  })
})

describe('configured-model merge', () => {
  it('keeps a configured model the listing omits, marked with its provenance', () => {
    const configured = [
      { id: 'hand-added', name: 'Hand Added Model', contextWindow: 111_111, maxTokens: 222 },
      { id: 'advertised', name: 'Stale Hand Name', contextWindow: 1, maxTokens: 1 },
    ]
    const merge = mergeConfiguredModels('kilo', configured, [{ id: 'advertised', input: ['text'], tools: true }], undefined)
    expect(merge.unadvertised).toEqual(['hand-added'])
    expect(merge.models.map(model => model.id)).toEqual(['hand-added', 'advertised'])
    expect(merge.models[0]).toMatchObject({
      id: 'hand-added', name: 'Hand Added Model', contextWindow: 111_111, maxTokens: 222, source: 'configured',
    })
    // The advertised entry was refreshed from the listing, and lost no provenance it never had.
    expect(merge.models[1]).toMatchObject({ id: 'advertised', tools: true })
    expect(merge.models[1]!.source).toBeUndefined()
  })

  it('appends live entries the configuration does not name, after the configured ones', () => {
    const merge = mergeConfiguredModels('kilo', [{ id: 'kept' }], [{ id: 'kept' }, { id: 'new-one' }], undefined)
    expect(merge.unadvertised).toEqual([])
    expect(merge.models.map(model => model.id)).toEqual(['kept', 'new-one'])
  })

  it('keeps malformed configured rows and dedupes repeated ids', () => {
    const merge = mergeConfiguredModels('kilo', [{ name: 'No id' }, { id: 'dup' }, { id: 'dup' }], [], undefined)
    expect(merge.models).toHaveLength(2)
    expect(merge.models[0]).toEqual({ name: 'No id' })
    expect(merge.models[1]).toMatchObject({ id: 'dup', source: 'configured' })
    expect(merge.unadvertised).toEqual(['dup'])
  })
})

describe('changed disclosures on a healthy pass', () => {
  it('updates changed capacities, modalities, and the ladder instead of keeping the stale record', () => {
    const configured = [{
      id: 'changing',
      contextWindow: 131_072,
      maxTokens: 8192,
      input: ['text'],
      reasoning: false,
    }]
    const live = [normalizeListingEntry({
      id: 'changing',
      context_window: 200_000,
      max_output_tokens: 16_384,
      input_modalities: ['text', 'image'],
      capabilities: { effort: { low: { supported: true }, high: { supported: true } } },
    })!]
    const plan = planRouteModels({
      route: 'kilo',
      configured,
      live,
      catalogRoute: false,
      endpointFresh: true,
      catalogFresh: true,
      now: 1000,
    })
    expect(plan.models[0]).toMatchObject({
      id: 'changing',
      contextWindow: 200_000,
      maxTokens: 16_384,
      input: ['text', 'image'],
      reasoning: true,
      reasoningEfforts: { low: 'low', high: 'high' },
    })
  })

  it('keeps a manual entry\'s operator-declared ladder over a different advertised one', () => {
    const configured = [{
      id: 'hand-added',
      source: 'manual',
      reasoning: true,
      reasoningEfforts: { high: 'high', max: 'max' },
    }]
    const live = [normalizeListingEntry({
      id: 'hand-added',
      capabilities: { effort: { low: { supported: true } } },
    })!]
    const plan = planRouteModels({
      route: 'kilo',
      configured,
      live,
      catalogRoute: false,
      endpointFresh: true,
      catalogFresh: true,
      now: 1000,
    })
    expect(plan.models[0]).toMatchObject({
      id: 'hand-added',
      source: 'manual',
      reasoningEfforts: { high: 'high', max: 'max' },
    })
  })
})

describe('honest fallbacks', () => {
  it('reports a failed fetch with the manual affordance, and never writes a record', async () => {
    const { url } = await listingServer(503, '{"error":"down"}')
    let error: unknown
    try {
      await fetchModels(url, undefined)
    } catch (caught) {
      error = caught
    }
    const advice = describeSyncFailure('kilo', error)
    expect(advice).toContain('sync failed')
    expect(advice).toContain('HTTP 503')
    expect(advice).toContain('add models manually on the Models page')
    expect(advice).toContain('llm-pi-ai.providers["kilo"].models')
  })

  it('knows which routes the installed catalog already describes', () => {
    expect(isCatalogRoute('deepseek')).toBe(true)
    expect(isCatalogRoute('kilo')).toBe(false)
  })
})

describe('portable paths and refresh diagnostics', () => {
  it('derives the OpenCode models cache from the OS cache dir, never a literal home', () => {
    expect(osCacheDir({ XDG_CACHE_HOME: '/xdg/cache', HOME: '/users/jo' }, 'linux')).toBe('/xdg/cache')
    expect(modelsDevCachePath({ XDG_CACHE_HOME: '/xdg/cache', HOME: '/users/jo' }, 'linux')).toBe(join('/xdg/cache', 'opencode', 'models.json'))
    expect(modelsDevCachePath({ HOME: '/users/jo' }, 'linux')).toBe(join('/users/jo', '.cache', 'opencode', 'models.json'))
    expect(modelsDevCachePath({ HOME: '/Users/jo' }, 'darwin')).toBe(join('/Users/jo', 'Library', 'Caches', 'opencode', 'models.json'))
    expect(modelsDevCachePath({ LOCALAPPDATA: 'C:\\Users\\jo\\AppData\\Local' }, 'win32')).toBe(join('C:\\Users\\jo\\AppData\\Local', 'opencode', 'models.json'))
    expect(JSON.stringify(modelsDevCachePath({ HOME: '/users/jo' }, 'linux'))).not.toContain('/home/')
  })

  it('honors DSH_MODELS_DEV_PATH over the OS cache path, and falls through when empty', () => {
    expect(modelsDevCachePath({ DSH_MODELS_DEV_PATH: '/srv/models.json', XDG_CACHE_HOME: '/xdg/cache' }, 'linux')).toBe('/srv/models.json')
    expect(modelsDevCachePath({ DSH_MODELS_DEV_PATH: '', HOME: '/users/jo' }, 'linux')).toBe(join('/users/jo', '.cache', 'opencode', 'models.json'))
  })

  it('refreshes from the configured catalogue URL and persists to DSH_MODELS_DEV_PATH', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'dsh-models-dev-'))
    directories.push(directory)
    const target = join(directory, 'mirror', 'models.json')
    process.env.DSH_MODELS_DEV_PATH = target
    const catalogue = Object.fromEntries(Array.from({ length: 51 }, (_, index) => [`provider-${String(index)}`, { models: {} }]))
    const urls: string[] = []
    vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
      urls.push(String(input))
      return { ok: true, json: async () => catalogue }
    })
    vi.resetModules()
    const fresh = await import('../src/index.ts')
    expect(fresh.DEFAULT_MODELS_DEV_URL).toBe('https://models.dev/api.json')
    await fresh.refreshModelsDevOnline(undefined, 'https://mirror.test/api.json')
    expect(urls).toEqual(['https://mirror.test/api.json'])
    expect(JSON.parse(readFileSync(target, 'utf8'))).toEqual(catalogue)
    // Atomic write: no temp sibling remains after the rename.
    expect(readdirSync(dirname(target)).some(name => name.includes('.tmp-'))).toBe(false)
  })

  it('reports a failed models.dev cache write and removes its temp file', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'dsh-models-dev-'))
    directories.push(directory)
    const target = join(directory, 'opencode', 'models.json')
    mkdirSync(target, { recursive: true })
    process.env.DSH_MODELS_DEV_PATH = target
    const catalogue = Object.fromEntries(Array.from({ length: 51 }, (_, index) => [`provider-${String(index)}`, { models: {} }]))
    vi.stubGlobal('fetch', async () => ({ ok: true, json: async () => catalogue }))
    vi.resetModules()
    const fresh = await import('../src/index.ts')
    const calls: Array<{ kind: string; message: string }> = []
    // The target path is a directory, so the rename fails; the write is
    // reported and its temp file is cleaned up.
    await fresh.refreshModelsDevOnline((kind, message) => { calls.push({ kind, message }) }, 'https://mirror.test/api.json')
    expect(calls).toHaveLength(1)
    expect(calls[0]?.kind).toBe('provider-sync/models-dev-cache')
    expect(calls[0]?.message).toContain('cache write failed')
    expect(readdirSync(dirname(target)).some(name => name.includes('.tmp-'))).toBe(false)
  })

  it('resolves DSH home from DSH_HOME, then the real home, without assuming a user name', () => {
    expect(resolveDshHome({ DSH_HOME: '/srv/dsh', HOME: '/users/jo' }, 'linux')).toBe('/srv/dsh')
    expect(resolveDshHome({ HOME: '/users/jo' }, 'linux')).toBe(join('/users/jo', '.dsh'))
    expect(resolveDshHome({ USERPROFILE: 'C:\\Users\\jo' }, 'win32')).toBe(join('C:\\Users\\jo', '.dsh'))
    expect(discoveredCachePath()).toBe(join(resolveDshHome(), 'cache', 'discovered-models.json'))
  })

  it('reports a coded incident and keeps serving when the online refresh fails', async () => {
    const calls: Array<{ kind: string; message: string }> = []
    vi.stubGlobal('fetch', async () => { throw new Error('network down') })
    await refreshModelsDevOnline((kind, message) => { calls.push({ kind, message }) })
    expect(calls).toHaveLength(1)
    expect(calls[0]?.kind).toBe('provider-sync/models-dev-fetch')
    expect(calls[0]?.message).toContain('network down')
    expect(calls[0]?.message).toContain('local cache kept')
  })

  it('reports a non-OK status instead of swallowing it', async () => {
    const calls: Array<{ kind: string; message: string }> = []
    vi.stubGlobal('fetch', async () => ({ ok: false, status: 503, json: async () => ({}) }))
    await refreshModelsDevOnline((kind, message) => { calls.push({ kind, message }) })
    expect(calls).toHaveLength(1)
    expect(calls[0]?.kind).toBe('provider-sync/models-dev-fetch')
    expect(calls[0]?.message).toContain('HTTP 503')
  })
})

describe('protocol-aware listing', () => {
  it('an Anthropic-Messages route lists at the root /v1/models with the version and key headers', async () => {
    const { url, paths, headers } = await listingServer(200, JSON.stringify({
      data: [{ id: 'claude-sonnet-4-6', display_name: 'Claude Sonnet 4.6 (Thinking)' }],
    }))
    const live = await fetchModels(`${url}/v1`, 'sk-ant', 'anthropic-messages')
    expect(paths).toEqual(['/v1/models?limit=1000'])
    expect(headers[0]?.['anthropic-version']).toBe('2023-06-01')
    expect(headers[0]?.['x-api-key']).toBe('sk-ant')
    expect(headers[0]?.authorization).toBeUndefined()
    expect(live).toEqual([{ id: 'claude-sonnet-4-6', name: 'Claude Sonnet 4.6 (Thinking)' }])
  })

  it('an Anthropic-Messages route without a key sends no credential header', async () => {
    const { url, headers } = await listingServer(200, JSON.stringify({ data: [{ id: 'gemini-3-flash' }] }))
    await fetchModels(url, undefined, 'anthropic-messages')
    expect(headers[0]?.['x-api-key']).toBeUndefined()
    expect(headers[0]?.authorization).toBeUndefined()
  })

  it('OpenAI-protocol routes keep {base}/models with a Bearer token', async () => {
    const { url, paths, headers } = await listingServer(200, JSON.stringify({ data: [{ id: 'vendor/model' }] }))
    await fetchModels(`${url}/v1`, 'sk-openai', 'openai-completions')
    expect(paths).toEqual(['/v1/models'])
    expect(headers[0]?.authorization).toBe('Bearer sk-openai')
    expect(headers[0]?.['anthropic-version']).toBeUndefined()
    expect(headers[0]?.['x-api-key']).toBeUndefined()
  })

  it('derives the listing request without a network call, matching the heavy planner normalization', () => {
    expect(modelListingRequest('http://127.0.0.1:8082', 'anthropic-messages', 'k').url).toBe('http://127.0.0.1:8082/v1/models?limit=1000')
    expect(modelListingRequest('http://127.0.0.1:8082/', 'anthropic-messages').url).toBe('http://127.0.0.1:8082/v1/models?limit=1000')
    expect(modelListingRequest('http://127.0.0.1:8082/v1', 'anthropic-messages').url).toBe('http://127.0.0.1:8082/v1/models?limit=1000')
    expect(modelListingRequest('http://127.0.0.1:3002/v1', 'openai-completions').url).toBe('http://127.0.0.1:3002/v1/models')
    expect(modelListingRequest('http://127.0.0.1:8082', undefined).url).toBe('http://127.0.0.1:8082/models')
  })
})

describe('Command Code catalog', () => {
  it('reads the bundled snapshot as a listing with its capability disclosures', () => {
    const directory = mkdtempSync(join(tmpdir(), 'dsh-snapshot-'))
    directories.push(directory)
    const path = join(directory, 'catalog.snapshot.json')
    writeFileSync(path, JSON.stringify([
      {
        id: 'vendor/model-a', name: 'Model A [Go+]', reasoning: false, tool_call: true,
        modalities: { input: ['text'] }, limit: { context: 200_000, output: 8192 },
      },
      { id: 'vendor/model-b', name: 'Model B', attachment: true },
      { not: 'a model' },
    ]))
    const models = loadCommandCodeCatalog(path)
    expect(models.map(model => model.id)).toEqual(['vendor/model-a', 'vendor/model-b'])
    expect(models[0]).toMatchObject({
      id: 'vendor/model-a', name: 'Model A [Go+]', contextWindow: 200_000, maxTokens: 8192,
      input: ['text'], tools: true, reasoning: false,
    })
    // `attachment: true` is the catalog's vision disclosure, like the adapter's own `visionOf`.
    expect(models[1]).toMatchObject({ id: 'vendor/model-b', input: ['text', 'image'] })
  })

  it('reads the snapshot reasoning ladder through the shared listing parser', () => {
    const directory = mkdtempSync(join(tmpdir(), 'dsh-snapshot-'))
    directories.push(directory)
    const path = join(directory, 'catalog.snapshot.json')
    writeFileSync(path, JSON.stringify([
      {
        id: 'vendor/thinking',
        name: 'Thinking Model',
        reasoning: true,
        reasoningEfforts: ['high', 'max'],
        reasoning_efforts: ['ignored'],
        limit: { context: 1_000_000, output: 384_000 },
        modalities: { input: ['text'] },
      },
      { id: 'vendor/plain', name: 'Plain Model', reasoning: false, reasoningEfforts: ['high'] },
    ]))
    const models = loadCommandCodeCatalog(path)
    expect(models[0]?.reasoningEfforts).toEqual({ high: 'high', max: 'max' })
    // A non-reasoning row advertises no levels even when the array names one.
    expect(models[1]?.reasoningEfforts).toBeUndefined()
    const merged = mergeConfiguredModels('commandcode', undefined, models, undefined)
    expect(merged.models[0]).toMatchObject({ reasoning: true, reasoningEfforts: { high: 'high', max: 'max' } })
    expect(merged.models[1]).toMatchObject({ id: 'vendor/plain', reasoning: false })
  })

  it('resolves the sibling provider package snapshot by default', () => {
    expect(commandCodeCatalogPath()).toMatch(/enpoi-commandcode-provider\/catalog\.snapshot\.json$/)
    expect(loadCommandCodeCatalog().length).toBeGreaterThan(0)
  })

  it('fails loudly on a missing or model-less snapshot so the caller never clobbers a route', () => {
    const directory = mkdtempSync(join(tmpdir(), 'dsh-snapshot-'))
    directories.push(directory)
    const empty = join(directory, 'empty.json')
    writeFileSync(empty, '[]')
    expect(() => loadCommandCodeCatalog(join(directory, 'missing.json'))).toThrow()
    expect(() => loadCommandCodeCatalog(empty)).toThrow(/held no usable models/)
  })
})

/** One route profile the sync harness configures. */
interface HarnessRoute {
  baseURL?: string
  api?: string
  models?: Array<Record<string, unknown>>
}

/** The mutations and logs one mounted sync harness produced. */
interface SyncHarness {
  mutations: Array<{ ns: string; ops: Array<{ op: string; path: string[]; value: Array<Record<string, unknown>> }>; revision: number | undefined }>
  warnings: string[]
  infos: string[]
  /** Every coded incident the plugin reported through the diagnostics seam. */
  diagnostics: Array<{ kind: string; message: string }>
  dispose: () => void
}

/** Mount `apply` over a stub settings seam with one pass scheduled immediately. */
function syncHarness(
  llm: Record<string, HarnessRoute> | undefined,
  commandcode: Record<string, HarnessRoute> = {},
  options: {
    conflicts?: number
    /** Per-namespace conflict counts; consumed before {@link conflicts}. */
    conflictsByNs?: Record<string, number>
    /** Invoked when a conflict is thrown, before the retry re-reads settings. */
    onConflict?: (ns: string) => void
    modelsDevUrl?: string
    /** Route capacity assumptions an operator may still declare in their own patch. */
    capacityDefaults?: Record<string, RouteCapacity>
    routeProviderMap?: Record<string, string[]>
    pinnedModels?: Record<string, string[]> | (() => Record<string, string[]>)
    endpointGraceMs?: number
    /** The `agent-default-model` settings document, when the test sets one. */
    defaultModel?: Record<string, unknown>
    /** The `enpoi-orchestration` settings document, when the test sets one. */
    orchestration?: Record<string, unknown>
    /** The `enpoi-orchestration` revision the cleanup write is fenced with. */
    orchestrationRevision?: number
    /** The subagent model-selection settings document, when the test sets one. */
    subagentSelection?: Record<string, unknown>
    applyFn?: typeof apply
  } = {},
): SyncHarness {
  const mutations: SyncHarness['mutations'] = []
  const warnings: string[] = []
  const infos: string[] = []
  const diagnostics: SyncHarness['diagnostics'] = []
  let conflicts = options.conflicts ?? 0
  const conflictsByNs = { ...options.conflictsByNs }
  const settings = {
    describe: () => [
      ...(llm === undefined ? [] : [{ ns: 'llm-pi-ai', revision: 7, value: { providers: llm } }]),
      ...(Object.keys(commandcode).length === 0 ? [] : [{ ns: 'commandcode-provider', revision: 3, value: { providers: commandcode } }]),
      ...(options.defaultModel === undefined ? [] : [{ ns: 'agent-default-model', revision: 2, value: options.defaultModel }]),
      ...(options.orchestration === undefined ? [] : [{ ns: 'enpoi-orchestration', revision: options.orchestrationRevision ?? 9, value: options.orchestration }]),
      ...(options.subagentSelection === undefined ? [] : [{ ns: 'subagent-model-selection-settings', revision: 4, value: options.subagentSelection }]),
    ],
    mutate: async (ns: string, ops: SyncHarness['mutations'][number]['ops'], revision: number | undefined) => {
      mutations.push({ ns, ops, revision })
      const byNs = conflictsByNs[ns] ?? 0
      if (byNs > 0) {
        conflictsByNs[ns] = byNs - 1
        options.onConflict?.(ns)
        throw Object.assign(new Error('settings conflict'), { code: 'SETTINGS_CONFLICT' })
      }
      if (conflicts > 0) {
        conflicts -= 1
        options.onConflict?.(ns)
        throw Object.assign(new Error('settings conflict'), { code: 'SETTINGS_CONFLICT' })
      }
    },
  }
  const cleanups: Array<() => void> = []
  const ctx = {
    logger: () => ({
      debug: () => {},
      info: (message: string) => { infos.push(message) },
      warn: (message: string) => { warnings.push(message) },
    }),
    get: (service: string) => service === 'settings'
      ? settings
      : service === 'diagnostics'
        ? { report: (request: { kind: string, message: string }) => { diagnostics.push(request); return {} } }
        : undefined,
    effect: (callback: () => (() => void) | void) => {
      const cleanup = callback()
      if (typeof cleanup === 'function') cleanups.push(cleanup)
      return () => { cleanup?.() }
    },
    // The plugin subscribes to `enpoi-provider-sync/refresh-requested`; a
    // harness ctx must provide the event seam even when nothing emits.
    on: () => () => {},
    emit: () => {},
  }
  ;(options.applyFn ?? apply)(ctx as unknown as Context, {
    intervalMs: { get: () => 3_600_000 },
    syncOnStart: { get: () => true },
    syncDelayMs: { get: () => 0 },
    endpoints: { get: () => ({}) },
    capacityDefaults: { get: () => options.capacityDefaults ?? ({}) },
    sessionHeaders: { get: () => ({}) },
    modelsDevUrl: { get: () => options.modelsDevUrl ?? DEFAULT_MODELS_DEV_URL },
    routeProviderMap: { get: () => options.routeProviderMap ?? ({}) },
    pinnedModels: { get: () => typeof options.pinnedModels === 'function' ? options.pinnedModels() : options.pinnedModels ?? ({}) },
    endpointGraceMs: { get: () => options.endpointGraceMs ?? 14 * 24 * 60 * 60 * 1000 },
    catalogFreshMs: { get: () => 48 * 60 * 60 * 1000 },
    metadataSources: { get: () => ({}) },
  })
  return {
    mutations,
    warnings,
    infos,
    diagnostics,
    dispose: () => { for (const cleanup of cleanups.splice(0)) cleanup() },
  }
}

/** Stub global fetch: models.dev answers 503, provider URLs reach the test servers. */
function stubProviderNetwork(): { probes: string[] } {
  const probes: string[] = []
  const realFetch = globalThis.fetch
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    if (url.startsWith('https://models.dev/')) return { ok: false, status: 503, json: async () => ({}) }
    probes.push(url)
    return await realFetch(input, init)
  })
  return { probes }
}

/**
 * Write a fresh models.dev cache fixture and return its path. The file's
 * mtime clears the 48 h cache-age gate; the provider map is whatever the test
 * needs (route authority only consults it for catalog routes).
 */
function writeFreshCatalog(directory: string, providers: Record<string, unknown>): string {
  const path = join(directory, 'models.dev.json')
  writeFileSync(path, JSON.stringify(providers))
  return path
}

/** Import a fresh module instance bound to the environment paths set by the test. */
async function freshSyncModule(): Promise<typeof import('../src/index.ts')> {
  vi.resetModules()
  return await import('../src/index.ts')
}

describe('route passes', () => {
  it('populates an antigravity route catalog from the stubbed /v1/models', async () => {
    const { url, paths, headers } = await listingServer(200, JSON.stringify({
      object: 'list',
      data: [
        { id: 'claude-sonnet-4-6', object: 'model', description: 'Claude Sonnet 4.6 (Thinking)' },
        { id: 'gemini-3.1-pro-high', object: 'model', description: 'Gemini 3.1 Pro (High)' },
      ],
    }))
    const directory = mkdtempSync(join(tmpdir(), 'dsh-sync-'))
    directories.push(directory)
    process.env.DSH_DISCOVERED_MODELS = join(directory, 'discovered-models.json')
    const { probes } = stubProviderNetwork()
    const harness = syncHarness({ antigravity: { baseURL: url, api: 'anthropic-messages', models: [] } })
    try {
      await vi.waitFor(() => { expect(harness.mutations).toHaveLength(1) })
      expect(paths).toEqual(['/v1/models?limit=1000'])
      expect(headers[0]?.['anthropic-version']).toBe('2023-06-01')
      expect(probes).toEqual([`${url}/v1/models?limit=1000`])
      expect(harness.mutations[0]!.ns).toBe('llm-pi-ai')
      expect(harness.mutations[0]!.ops[0]!.path).toEqual(['providers', 'antigravity', 'models'])
      expect(harness.mutations[0]!.ops[0]!.value.map(model => model.id)).toEqual(['claude-sonnet-4-6', 'gemini-3.1-pro-high'])
      // The discovered cache carries the same listing for the resolution layer.
      const discovered = JSON.parse(readFileSync(join(directory, 'discovered-models.json'), 'utf8')) as {
        routes: Record<string, { models: Array<{ id: string }> }>
      }
      expect(discovered.routes.antigravity?.models.map(model => model.id)).toEqual(['claude-sonnet-4-6', 'gemini-3.1-pro-high'])
    } finally {
      harness.dispose()
    }
  })

  it('keeps a 404 route fail-soft and leaves its configured catalog and cache untouched', async () => {
    const { url } = await listingServer(404, '{"error":"not found"}')
    const directory = mkdtempSync(join(tmpdir(), 'dsh-sync-'))
    directories.push(directory)
    process.env.DSH_DISCOVERED_MODELS = join(directory, 'discovered-models.json')
    stubProviderNetwork()
    const harness = syncHarness({
      antigravity: { baseURL: url, api: 'anthropic-messages', models: [{ id: 'kept-model', name: 'Kept Model' }] },
    })
    try {
      await vi.waitFor(() => {
        expect(harness.warnings.some(message => message.includes('HTTP 404'))).toBe(true)
      })
      expect(harness.mutations).toHaveLength(0)
      expect(existsSync(join(directory, 'discovered-models.json'))).toBe(false)
    } finally {
      harness.dispose()
    }
  })

  it('syncs the Command Code namespace even when llm-pi-ai carries no providers', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'dsh-sync-'))
    directories.push(directory)
    const snapshot = join(directory, 'catalog.snapshot.json')
    writeFileSync(snapshot, JSON.stringify([{ id: 'zzz-commandcode-model-b', name: 'Model B' }]))
    process.env.DSH_COMMANDCODE_CATALOG = snapshot
    stubProviderNetwork()
    const harness = syncHarness(undefined, { commandcode: { baseURL: 'https://api.commandcode.ai', models: [] } })
    try {
      await vi.waitFor(() => { expect(harness.mutations).toHaveLength(1) })
      expect(harness.mutations[0]!.ns).toBe('commandcode-provider')
      expect(harness.mutations[0]!.ops[0]!.value.map(model => model.id)).toEqual(['zzz-commandcode-model-b'])
    } finally {
      harness.dispose()
    }
  })

  it('merges the Command Code route from the bundled snapshot without probing any endpoint', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'dsh-sync-'))
    directories.push(directory)
    const snapshot = join(directory, 'catalog.snapshot.json')
    writeFileSync(snapshot, JSON.stringify([
      {
        id: 'zzz-commandcode-model-a', name: 'Model A [Go+]', reasoning: true, tool_call: true,
        modalities: { input: ['text', 'image'] }, limit: { context: 1_000_000, output: 384_000 },
      },
    ]))
    process.env.DSH_COMMANDCODE_CATALOG = snapshot
    process.env.DSH_DISCOVERED_MODELS = join(directory, 'discovered-models.json')
    // The two-key gate needs a fresh catalogue cache; a fresh fixture file is one.
    process.env.DSH_MODELS_DEV_PATH = writeFreshCatalog(directory, {})
    const { probes } = stubProviderNetwork()
    const harness = syncHarness({}, {
      commandcode: { baseURL: 'https://api.commandcode.ai', api: 'commandcode/alpha-generate', models: [{ id: 'hand-model' }] },
    })
    try {
      await vi.waitFor(() => { expect(harness.mutations).toHaveLength(1) })
      // No `{baseURL}/models` probe and no `/catalog.json` fetch: the snapshot is the source.
      expect(probes).toEqual([])
      expect(harness.mutations[0]!.ns).toBe('commandcode-provider')
      expect(harness.mutations[0]!.ops[0]!.path).toEqual(['providers', 'commandcode', 'models'])
      const written = harness.mutations[0]!.ops[0]!.value
      // The only stored id is not in the snapshot: removing it would drop
      // 100% of the route, so the shrink guard keeps it with a degraded
      // diagnostic instead.
      expect(written.map(model => model.id)).toEqual(['hand-model', 'zzz-commandcode-model-a'])
      expect(written[0]).toMatchObject({ id: 'hand-model', source: 'configured' })
      expect(harness.diagnostics.some(entry => entry.kind === 'provider-sync/removals-degraded')).toBe(true)
      expect(written[1]).toMatchObject({
        id: 'zzz-commandcode-model-a', name: 'Model A [Go+]',
        contextWindow: 1_000_000, maxTokens: 384_000, input: ['text', 'image'],
        reasoning: true, tools: true,
      })
      // The discovered cache is llm-pi-ai's; Command Code resolves its own adapter catalog.
      expect(existsSync(join(directory, 'discovered-models.json'))).toBe(false)
    } finally {
      harness.dispose()
    }
  })

  it('retries a SETTINGS_CONFLICT and still lands the merge', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'dsh-sync-'))
    directories.push(directory)
    const snapshot = join(directory, 'catalog.snapshot.json')
    writeFileSync(snapshot, JSON.stringify([{ id: 'zzz-commandcode-model-c', name: 'Model C' }]))
    process.env.DSH_COMMANDCODE_CATALOG = snapshot
    stubProviderNetwork()
    const harness = syncHarness({}, { commandcode: { baseURL: 'https://api.commandcode.ai', models: [] } }, { conflicts: 1 })
    try {
      await vi.waitFor(() => { expect(harness.mutations).toHaveLength(2) })
      expect(harness.mutations.map(mutation => mutation.revision)).toEqual([3, 3])
      expect(harness.mutations[1]!.ops[0]!.value.map(model => model.id)).toEqual(['zzz-commandcode-model-c'])
    } finally {
      harness.dispose()
    }
  })

  it('re-plans a conflict retry from the moved document and cleans with the re-planned removals', async () => {
    const { url } = await listingServer(200, JSON.stringify({
      object: 'list',
      data: [{ id: 'a' }, { id: 'b' }, { id: 'c' }],
    }))
    const directory = mkdtempSync(join(tmpdir(), 'dsh-sync-'))
    directories.push(directory)
    process.env.DSH_DISCOVERED_MODELS = join(directory, 'discovered-models.json')
    process.env.DSH_MODELS_DEV_PATH = writeFreshCatalog(directory, {})
    const fresh = await freshSyncModule()
    stubProviderNetwork()
    const llm: Record<string, HarnessRoute> = {
      antigravity: {
        baseURL: url,
        api: 'anthropic-messages',
        models: [{ id: 'a' }, { id: 'b' }, { id: 'c' }, { id: 'retired' }],
      },
    }
    const orchestration = {
      uiPreferences: {
        hiddenModels: { antigravity: ['retired', 'orphan', 'visible'] },
      },
    }
    const harness = syncHarness(llm, {}, {
      applyFn: fresh.apply,
      orchestration,
      conflictsByNs: { 'llm-pi-ai': 1 },
      onConflict: (ns) => {
        // A concurrent edit pins one model and stores another while the first
        // plan is in flight; the stale whole-array write would drop both.
        if (ns !== 'llm-pi-ai') return
        llm.antigravity!.models!.push({ id: 'new-pinned', name: 'Pinned', source: 'manual' })
        llm.antigravity!.models!.push({ id: 'orphan' })
      },
    })
    try {
      await vi.waitFor(() => { expect(harness.mutations.filter(m => m.ns === 'llm-pi-ai')).toHaveLength(2) })
      const written = harness.mutations.filter(m => m.ns === 'llm-pi-ai')[1]!.ops[0]!.value.map(model => model.id)
      // The pinned model survives the retry; the concurrently stored id the
      // re-plan removed is gone.
      expect(written).toEqual(['a', 'b', 'c', 'new-pinned'])
      await vi.waitFor(() => { expect(harness.mutations.some(m => m.ns === 'enpoi-orchestration')).toBe(true) })
      const cleanup = harness.mutations.find(m => m.ns === 'enpoi-orchestration')!
      // The cleanup used the re-planned removed list: the orphan id the
      // original plan never saw is dropped from the hidden map too.
      expect(cleanup.ops).toEqual([
        { op: 'set', path: ['uiPreferences', 'hiddenModels'], value: { antigravity: ['visible'] } },
      ])
    } finally {
      harness.dispose()
    }
  })

  it('re-reads persona and subagent references on a conflict retry and keeps their models deprecated', async () => {
    const { url } = await listingServer(200, JSON.stringify({
      object: 'list',
      data: [{ id: 'k1' }, { id: 'k2' }, { id: 'k3' }],
    }))
    const directory = mkdtempSync(join(tmpdir(), 'dsh-sync-'))
    directories.push(directory)
    process.env.DSH_DISCOVERED_MODELS = join(directory, 'discovered-models.json')
    process.env.DSH_MODELS_DEV_PATH = writeFreshCatalog(directory, {})
    const fresh = await freshSyncModule()
    stubProviderNetwork()
    const orchestration: { personas: Record<string, unknown> } = { personas: {} }
    const subagentSelection: { enabled: boolean, allowedModels: Array<Record<string, unknown>> } = {
      enabled: true,
      allowedModels: [],
    }
    const harness = syncHarness({
      antigravity: {
        baseURL: url,
        api: 'anthropic-messages',
        models: [
          { id: 'k1' }, { id: 'k2' }, { id: 'k3' },
          { id: 'persona-gone' }, { id: 'subagent-gone' },
        ],
      },
    }, {}, {
      applyFn: fresh.apply,
      orchestration,
      subagentSelection,
      conflictsByNs: { 'llm-pi-ai': 1 },
      onConflict: (ns) => {
        if (ns !== 'llm-pi-ai') return
        // Both reference documents gain a route while the first write is in
        // flight; the stale plan would prune both ids. The re-plan must read
        // the moved documents and retain them as deprecated.
        orchestration.personas.oracle = { provider: 'antigravity', model: 'persona-gone' }
        subagentSelection.allowedModels.push({ provider: 'antigravity', model: 'subagent-gone' })
      },
    })
    try {
      await vi.waitFor(() => { expect(harness.mutations.filter(m => m.ns === 'llm-pi-ai')).toHaveLength(2) })
      const written = harness.mutations.filter(m => m.ns === 'llm-pi-ai')[1]!.ops[0]!.value
      expect(written.map(model => model.id)).toEqual(['k1', 'k2', 'k3', 'persona-gone', 'subagent-gone'])
      expect(written.find(model => model.id === 'persona-gone')).toMatchObject({ source: 'pinned-in-use', deprecated: true })
      expect(written.find(model => model.id === 'subagent-gone')).toMatchObject({ source: 'pinned-in-use', deprecated: true })
      expect(harness.diagnostics.some(entry => entry.kind === 'provider-sync/active-model-deprecated')).toBe(true)
    } finally {
      harness.dispose()
    }
  })

  it('re-reads the orchestration document per cleanup attempt so a concurrent hidden entry survives', async () => {
    const { url } = await listingServer(200, JSON.stringify({
      object: 'list',
      data: [{ id: 'kept' }, { id: 'retired' }, { id: 'hidden-gone' }],
    }))
    const directory = mkdtempSync(join(tmpdir(), 'dsh-sync-'))
    directories.push(directory)
    process.env.DSH_DISCOVERED_MODELS = join(directory, 'discovered-models.json')
    process.env.DSH_MODELS_DEV_PATH = writeFreshCatalog(directory, {})
    // The overlay drops an unreferenced advertised id, so the cleanup has a
    // hidden-map payload to rewrite. The favorite names a kept id and survives.
    const overlays = join(directory, 'catalog-overlays.json')
    writeFileSync(overlays, JSON.stringify({ routes: { antigravity: { remove: ['hidden-gone'] } } }))
    process.env.DSH_CATALOG_OVERLAYS = overlays
    const fresh = await freshSyncModule()
    stubProviderNetwork()
    const orchestration: {
      uiPreferences: { hiddenModels: Record<string, string[]>; favorites: Array<Record<string, unknown>> }
    } = {
      uiPreferences: {
        hiddenModels: { antigravity: ['hidden-gone'], other: ['keep'] },
        favorites: [{ provider: 'antigravity', modelId: 'retired' }],
      },
    }
    const harness = syncHarness({
      antigravity: {
        baseURL: url,
        api: 'anthropic-messages',
        models: [{ id: 'kept' }, { id: 'retired' }, { id: 'hidden-gone' }],
      },
    }, {}, {
      applyFn: fresh.apply,
      orchestration,
      conflictsByNs: { 'enpoi-orchestration': 1 },
      onConflict: (ns) => {
        if (ns === 'enpoi-orchestration') orchestration.uiPreferences.hiddenModels.other2 = ['x']
      },
    })
    try {
      await vi.waitFor(() => { expect(harness.mutations.filter(m => m.ns === 'enpoi-orchestration')).toHaveLength(2) })
      const cleanup = harness.mutations.filter(m => m.ns === 'enpoi-orchestration')[1]!
      // The hidden entry another writer added while the first payload was in
      // flight is in the rewritten map, not clobbered by the stale one.
      const hidden = cleanup.ops.find(op => op.path.join('.') === 'uiPreferences.hiddenModels')
      expect(hidden?.value).toEqual({ other: ['keep'], other2: ['x'] })
      // The favorite's referenced id was never removed, so no favorites rewrite.
      expect(cleanup.ops.some(op => op.path.join('.') === 'uiPreferences.favorites')).toBe(false)
      const written = harness.mutations.find(m => m.ns === 'llm-pi-ai')!.ops[0]!.value
      expect(written.map(model => model.id)).toEqual(['kept', 'retired'])
    } finally {
      harness.dispose()
    }
  })

  it('skips the cleanup write when a conflict-winning edit already cleaned the references', async () => {
    const { url } = await listingServer(200, JSON.stringify({
      object: 'list',
      data: [{ id: 'kept' }],
    }))
    const directory = mkdtempSync(join(tmpdir(), 'dsh-sync-'))
    directories.push(directory)
    process.env.DSH_DISCOVERED_MODELS = join(directory, 'discovered-models.json')
    process.env.DSH_MODELS_DEV_PATH = writeFreshCatalog(directory, {})
    const fresh = await freshSyncModule()
    stubProviderNetwork()
    const orchestration = { uiPreferences: { hiddenModels: { antigravity: ['retired'] } as Record<string, string[]> } }
    const harness = syncHarness({
      antigravity: { baseURL: url, api: 'anthropic-messages', models: [{ id: 'kept' }, { id: 'retired' }] },
    }, {}, {
      applyFn: fresh.apply,
      orchestration,
      conflictsByNs: { 'enpoi-orchestration': 1 },
      onConflict: (ns) => {
        if (ns === 'enpoi-orchestration') orchestration.uiPreferences.hiddenModels = {}
      },
    })
    try {
      // The discovered-cache line lands after persist and cleanup, so it is
      // the pass's completion signal.
      await vi.waitFor(() => { expect(harness.infos.some(line => line.includes('discovered'))).toBe(true) })
      expect(harness.mutations.filter(m => m.ns === 'enpoi-orchestration')).toHaveLength(1)
    } finally {
      harness.dispose()
    }
  })

  it('prunes a catalog route to the endpoint ∩ models.dev set, pins referenced ids, and cleans hidden models', async () => {
    const { url } = await listingServer(200, JSON.stringify({
      object: 'list',
      data: [{ id: 'kept-model' }, { id: 'retired-old' }],
    }))
    const directory = mkdtempSync(join(tmpdir(), 'dsh-sync-'))
    directories.push(directory)
    process.env.DSH_MODELS_DEV_PATH = writeFreshCatalog(directory, {
      deepseek: { models: { 'kept-model': { name: 'Kept Model' } } },
    })
    const fresh = await freshSyncModule()
    stubProviderNetwork()
    const harness = syncHarness({
      deepseek: {
        baseURL: url,
        api: 'openai-completions',
        models: [{ id: 'kept-model' }, { id: 'retired-old' }, { id: 'retired-long-ago' }],
      },
    }, {}, {
      applyFn: fresh.apply,
      orchestration: {
        uiPreferences: {
          hiddenModels: { deepseek: ['retired-old', 'still-listed'], opencode: ['x'] },
          favorites: [{ provider: 'deepseek', modelId: 'retired-long-ago' }, { provider: 'opencode', modelId: 'x' }],
        },
      },
    })
    try {
      await vi.waitFor(() => { expect(harness.mutations.some(mutation => mutation.ns === 'enpoi-orchestration')).toBe(true) })
      const modelsMutation = harness.mutations.find(mutation => mutation.ns === 'llm-pi-ai')
      const written = modelsMutation!.ops[0]!.value
      // The advertised id models.dev dropped is pruned; the referenced
      // long-retired favorite is kept, stamped deprecated.
      expect(written.map(model => model.id)).toEqual(['kept-model', 'retired-long-ago'])
      expect(written[1]).toMatchObject({ source: 'pinned-in-use', deprecated: true })
      // Hidden entries for pruned ids are cleaned; untouched providers and
      // still-kept favorites stay.
      const cleanup = harness.mutations.find(mutation => mutation.ns === 'enpoi-orchestration')
      expect(cleanup!.ops).toEqual([
        { op: 'set', path: ['uiPreferences', 'hiddenModels'], value: { deepseek: ['still-listed'], opencode: ['x'] } },
      ])
      expect(cleanup!.revision).toBe(9)
      expect(harness.diagnostics.map(entry => entry.kind)).toEqual(expect.arrayContaining([
        'provider-sync/model-pruned',
        'provider-sync/active-model-deprecated',
        'provider-sync/pass-summary',
      ]))
    } finally {
      harness.dispose()
    }
  })

  it('removes ids a discovery route no longer advertises and refreshes its discovered cache', async () => {
    const { url } = await listingServer(200, JSON.stringify({
      object: 'list',
      data: [{ id: 'gemini-3.1-pro-high', name: 'Gemini 3.1 Pro (High)' }],
    }))
    const directory = mkdtempSync(join(tmpdir(), 'dsh-sync-'))
    directories.push(directory)
    process.env.DSH_DISCOVERED_MODELS = join(directory, 'discovered-models.json')
    process.env.DSH_MODELS_DEV_PATH = writeFreshCatalog(directory, {})
    const fresh = await freshSyncModule()
    stubProviderNetwork()
    const harness = syncHarness({
      antigravity: {
        baseURL: url,
        api: 'anthropic-messages',
        models: [{ id: 'gemini-3.1-pro-high' }, { id: 'gemini-2.5-flash' }],
      },
    }, {}, { applyFn: fresh.apply })
    try {
      await vi.waitFor(() => { expect(harness.mutations).toHaveLength(1) })
      expect(harness.mutations[0]!.ops[0]!.value.map(model => model.id)).toEqual(['gemini-3.1-pro-high'])
      const discovered = JSON.parse(readFileSync(join(directory, 'discovered-models.json'), 'utf8')) as {
        routes: Record<string, { models: Array<{ id: string }> }>
      }
      expect(discovered.routes.antigravity?.models.map(model => model.id)).toEqual(['gemini-3.1-pro-high'])
    } finally {
      harness.dispose()
    }
  })
})

describe('ladder-only updates', () => {
  it('rewrites a route whose only change is an advertised ladder wire value', async () => {
    const { url } = await listingServer(200, JSON.stringify({
      data: [{ id: 'ladder-model', capabilities: { effort: { high: { supported: true } } } }],
    }))
    const directory = mkdtempSync(join(tmpdir(), 'dsh-ladder-update-'))
    directories.push(directory)
    process.env.DSH_DISCOVERED_MODELS = join(directory, 'discovered-models.json')
    process.env.DSH_MODELS_DEV_PATH = writeFreshCatalog(directory, {})
    stubProviderNetwork()

    // First pass: the endpoint's own record is what the sync writes.
    const first = syncHarness({ alpha: { baseURL: url, api: 'openai-completions', models: [] } })
    let fresh: Array<Record<string, unknown>> = []
    try {
      await vi.waitFor(() => { expect(first.mutations).toHaveLength(1) })
      fresh = first.mutations[0]!.ops[0]!.value
    } finally {
      first.dispose()
    }
    expect(fresh[0]).toMatchObject({ reasoningEfforts: { high: 'high' } })

    // Second pass: every field matches except the wire spelling, so only a
    // comparator that reads the ladder's values notices the difference.
    const stale = fresh.map(model => ({ ...model, reasoningEfforts: { high: 'HIGH' } }))
    const second = syncHarness({ alpha: { baseURL: url, api: 'openai-completions', models: stale } })
    try {
      await vi.waitFor(() => { expect(second.mutations).toHaveLength(1) })
      expect(second.mutations[0]!.ops[0]!.value[0]).toMatchObject({ reasoningEfforts: { high: 'high' } })
    } finally {
      second.dispose()
    }
  })
})

describe('listing body reader', () => {
  it('keeps enriched-map gateway extras when the map key differs from the row id', async () => {
    const { url } = await listingServer(200, JSON.stringify({
      models: {
        alias: {
          id: 'canonical-id',
          pricing: { prompt: '0.25', completion: '1' },
          isFree: false,
        },
      },
    }))
    const live = await fetchModels(url, undefined)
    expect(live).toEqual([{
      id: 'alias',
      pricing: { prompt: '0.25', completion: '1' },
      isFree: false,
      gated: true,
      gateReason: 'sign-in required',
    }])
  })

  it('refuses a listing reply larger than the response bound', async () => {
    const oversized = JSON.stringify({ data: [{ id: 'big', name: 'x'.repeat(MAX_MODEL_LISTING_BYTES + 1) }] })
    const { url } = await listingServer(200, oversized)
    await expect(fetchModels(url, undefined)).rejects.toThrow(new RegExp(`more than ${String(MAX_MODEL_LISTING_BYTES)} bytes`))
  })
})

describe('exact-id enrichment', () => {
  it('does not inherit metadata through a suffix or family prefix', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'dsh-exact-id-'))
    directories.push(directory)
    process.env.DSH_MODELS_DEV_PATH = join(directory, 'models.json')
    writeFileSync(join(directory, 'models.json'), JSON.stringify({
      'zzz-provider': {
        models: {
          'foo-preview': { name: 'Foo Preview', limit: { context: 111_111, output: 1111 } },
        },
      },
    }))
    vi.resetModules()
    const fresh = await import('../src/index.ts')
    const merge = fresh.mergeConfiguredModels('zzz-provider', undefined, [{ id: 'foo-thinking' }], undefined)
    expect(merge.models[0]).toMatchObject({ id: 'foo-thinking', name: 'Foo Thinking', unverified: true })
    expect(merge.models[0]).not.toHaveProperty('contextWindow')
    expect(merge.models[0]).not.toHaveProperty('maxTokens')
  })

  it('lets a later mapped provider exact hit beat an earlier provider non-exact record', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'dsh-exact-id-'))
    directories.push(directory)
    process.env.DSH_MODELS_DEV_PATH = join(directory, 'models.json')
    writeFileSync(join(directory, 'models.json'), JSON.stringify({
      'aaa-first': { models: { 'foo-preview': { name: 'Prefix Guess', limit: { context: 111 } } } },
      'zzz-second': { models: { 'foo-thinking': { name: 'Exact Hit', limit: { context: 222, output: 22 } } } },
    }))
    vi.resetModules()
    const fresh = await import('../src/index.ts')
    const merge = fresh.mergeConfiguredModels(
      'zzz-route',
      undefined,
      [{ id: 'foo-thinking' }],
      undefined,
      { 'zzz-route': ['aaa-first', 'zzz-second'] },
    )
    expect(merge.models[0]).toMatchObject({
      id: 'foo-thinking',
      name: 'Exact Hit',
      contextWindow: 222,
      maxTokens: 22,
    })
  })

  it('does not confirm a differently-cased models.dev key as membership', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'dsh-exact-id-'))
    directories.push(directory)
    process.env.DSH_MODELS_DEV_PATH = join(directory, 'models.json')
    writeFileSync(join(directory, 'models.json'), JSON.stringify({
      verity: { models: { 'Kept-Exact': {}, 'Case-Model': {} } },
    }))
    vi.resetModules()
    const fresh = await import('../src/index.ts')
    const planned = fresh.planRouteModels({
      route: 'verity',
      configured: [{ id: 'Kept-Exact' }, { id: 'case-model' }],
      live: [{ id: 'Kept-Exact' }, { id: 'case-model' }],
      catalogRoute: true,
      catalogProviderKey: 'verity',
      endpointFresh: true,
      catalogFresh: true,
      now: 1_000_000,
    })
    expect(planned.models.map(model => model.id)).toEqual(['Kept-Exact'])
    expect(planned.report.removed).toEqual(['case-model'])
  })
})

describe('route provider mapping', () => {
  /** One models.dev cache with the same model id under two providers. */
  function writeSharedIdCatalogue(directory: string): string {
    const cache = join(directory, 'models.json')
    writeFileSync(cache, JSON.stringify({
      'aaa-first': { models: { 'mapped-model': { name: 'From First' } } },
      'zzz-second': { models: { 'mapped-model': { name: 'From Second' } } },
    }))
    return cache
  }

  it('resolves a route only through its mapped provider list, never by global id search', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'dsh-route-map-'))
    directories.push(directory)
    process.env.DSH_MODELS_DEV_PATH = writeSharedIdCatalogue(directory)
    vi.resetModules()
    const fresh = await import('../src/index.ts')
    // Unmapped, no other provider's namespace may answer: the id stays
    // undisclosed rather than inheriting a foreign vendor's metadata.
    const unmapped = fresh.mergeConfiguredModels('zzz-route', undefined, [{ id: 'mapped-model' }], undefined)
    expect(unmapped.models[0]).not.toMatchObject({ name: 'From First' })
    expect(unmapped.models[0]).toMatchObject({ id: 'mapped-model', unverified: true })
    // Mapped, the route's own provider list is the only namespace consulted.
    const mapped = fresh.mergeConfiguredModels('zzz-route', undefined, [{ id: 'mapped-model' }], undefined, { 'zzz-route': ['zzz-second'] })
    expect(mapped.models[0]).toMatchObject({ id: 'mapped-model', name: 'From Second' })
  })

  it('threads the configured routeProviderMap through the mounted pass', async () => {
    const { url } = await listingServer(200, JSON.stringify({ data: [{ id: 'mapped-model' }] }))
    const directory = mkdtempSync(join(tmpdir(), 'dsh-route-map-'))
    directories.push(directory)
    process.env.DSH_MODELS_DEV_PATH = writeSharedIdCatalogue(directory)
    process.env.DSH_DISCOVERED_MODELS = join(directory, 'discovered-models.json')
    stubProviderNetwork()
    vi.resetModules()
    const fresh = await import('../src/index.ts')
    const harness = syncHarness(
      { 'zzz-route': { baseURL: url, api: 'openai-completions', models: [] } },
      {},
      { routeProviderMap: { 'zzz-route': ['zzz-second'] }, applyFn: fresh.apply },
    )
    try {
      await vi.waitFor(() => { expect(harness.mutations).toHaveLength(1) })
      expect(harness.mutations[0]!.ops[0]!.value[0]).toMatchObject({ id: 'mapped-model', name: 'From Second' })
    } finally {
      harness.dispose()
    }
  })
})

describe('models.dev display tags', () => {
  it('accepts published release dates and normalizes the price tiers', () => {
    expect(modelsDevReleaseDate('2026-05-21')).toBe('2026-05-21')
    expect(modelsDevReleaseDate('2026-5-1')).toBeUndefined()
    expect(modelsDevReleaseDate('not-a-date')).toBeUndefined()
    expect(modelsDevReleaseDate(20260521)).toBeUndefined()

    expect(modelsDevCostTiers({
      input: 2,
      output: 12,
      tiers: [
        { input: 3, output: 18, tier: { type: 'context', size: 128_000 } },
        { input: 9, tier: { size: 0 } },
        { input: 5, output: 'free', tier: { size: 64_000 } },
      ],
      context_over_200k: { input: 4, output: 24 },
    })).toEqual([
      { inputTokensAbove: 64_000, input: 5 },
      { inputTokensAbove: 128_000, input: 3, output: 18 },
      { inputTokensAbove: 200_000, input: 4, output: 24 },
    ])
    // The named 200K tier is not duplicated when `tiers` already carries it.
    expect(modelsDevCostTiers({ tiers: [{ input: 4, tier: { size: 200_000 } }], context_over_200k: { input: 4 } }))
      .toEqual([{ inputTokensAbove: 200_000, input: 4 }])
    expect(modelsDevCostTiers({ input: 2 })).toBeUndefined()
    expect(modelsDevCostTiers(undefined)).toBeUndefined()
  })

  it('keeps models.dev limit.input separate from limit.context', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'dsh-models-dev-'))
    directories.push(directory)
    const cache = join(directory, 'opencode', 'models.json')
    mkdirSync(dirname(cache), { recursive: true })
    writeFileSync(cache, JSON.stringify({
      'zzz-provider': {
        models: {
          'input-only': { limit: { input: 200_000 } },
          'both-limits': { limit: { context: 200_000, input: 180_000 } },
          'context-only': { limit: { context: 100_000 } },
        },
      },
    }))
    const previous = process.env.XDG_CACHE_HOME
    process.env.XDG_CACHE_HOME = directory
    try {
      vi.resetModules()
      const fresh = await import('../src/index.ts')
      const live = [{ id: 'input-only' }, { id: 'both-limits' }, { id: 'context-only' }]
      const merged = fresh.mergeConfiguredModels('zzz-provider', undefined, live, undefined)
      expect(merged.models[0]).toMatchObject({ id: 'input-only', maxInputTokens: 200_000 })
      expect(merged.models[0]).not.toHaveProperty('contextWindow')
      expect(merged.models[1]).toMatchObject({
        id: 'both-limits',
        contextWindow: 200_000,
        maxInputTokens: 180_000,
      })
      expect(merged.models[2]).toMatchObject({ id: 'context-only', contextWindow: 100_000 })
      expect(merged.models[2]).not.toHaveProperty('maxInputTokens')
      const discovered = fresh.mergeDiscoveredModels('zzz-provider', live, undefined)
      expect(discovered[0]).toMatchObject({ id: 'input-only', maxInputTokens: 200_000 })
      expect(discovered[0]).not.toHaveProperty('contextWindow')
    } finally {
      if (previous === undefined) Reflect.deleteProperty(process.env, 'XDG_CACHE_HOME')
      else process.env.XDG_CACHE_HOME = previous
    }
  })

  it('carries release dates and cost tiers into the settings and discovered entries', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'dsh-models-dev-'))
    directories.push(directory)
    const cache = join(directory, 'opencode', 'models.json')
    mkdirSync(dirname(cache), { recursive: true })
    writeFileSync(cache, JSON.stringify({
      'zzz-provider': {
        id: 'zzz-provider',
        models: {
          'zzz-tagged-model': {
            id: 'zzz-tagged-model',
            name: 'Tagged Model',
            release_date: '2026-05-21',
            modalities: { input: ['text', 'image', 'audio', 'video', 'pdf', 'hologram'] },
            cost: { input: 2, output: 12, context_over_200k: { input: 4, output: 24 } },
          },
        },
      },
    }))
    const previous = process.env.XDG_CACHE_HOME
    process.env.XDG_CACHE_HOME = directory
    try {
      // A fresh module copy, so the memoized models.dev database is the one
      // written above rather than whatever the host machine has cached.
      vi.resetModules()
      const fresh = await import('../src/index.ts')
      const settings = fresh.mergeConfiguredModels('zzz-provider', undefined, [{ id: 'zzz-tagged-model' }], undefined)
      expect(settings.models[0]).toMatchObject({
        id: 'zzz-tagged-model',
        input: ['text', 'image', 'audio', 'video', 'pdf'],
        releaseDate: '2026-05-21',
        costTiers: [{ inputTokensAbove: 200_000, input: 4, output: 24 }],
      })
      const [discovered] = fresh.mergeDiscoveredModels('zzz-provider', [{ id: 'zzz-tagged-model' }], undefined)
      expect(discovered).toMatchObject({
        releaseDate: '2026-05-21',
        costTiers: [{ inputTokensAbove: 200_000, input: 4, output: 24 }],
      })
    } finally {
      if (previous === undefined) Reflect.deleteProperty(process.env, 'XDG_CACHE_HOME')
      else process.env.XDG_CACHE_HOME = previous
    }
  })
})

describe('cache capability round-trip', () => {
  it('writes the advertised ladder and modalities through to the llm-pi-ai reader', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'dsh-roundtrip-'))
    directories.push(directory)
    process.env.DSH_DISCOVERED_MODELS = join(directory, 'discovered-models.json')
    const record = mergeDiscoveredRoute(undefined, 'https://kilo.test', mergeDiscoveredModels('kilo', [{
      id: 'thinking-vision',
      contextWindow: 200_000,
      maxTokens: 32_000,
      input: ['text', 'image', 'pdf'],
      reasoningEfforts: { low: 'low', high: 'high' },
    }], undefined), 1234)
    await writeDiscoveredRoute('kilo', record)
    // The other package is the cache's reader, not a second copy of the shape.
    resetDiscoveredModelsCache()
    const [model] = discoveredModelsFor('kilo') ?? []
    expect(model).toMatchObject({
      id: 'thinking-vision',
      contextWindow: 200_000,
      maxTokens: 32_000,
      input: ['text', 'image', 'pdf'],
      reasoningEfforts: { low: 'low', high: 'high' },
      source: 'discovered',
      discoveredAt: 1234,
    })
  })
})

describe('hourly discovered-cache merge', () => {
  it('updates changed capacities, modalities, and ladders, re-stamping only changed models', () => {
    const first = mergeDiscoveredRoute(undefined, 'https://kilo.test', mergeDiscoveredModels('kilo', [
      { id: 'changing', contextWindow: 131_072, maxTokens: 8192, input: ['text'] },
      { id: 'stable', contextWindow: 65_536 },
    ], undefined), 1000)
    const changed = mergeDiscoveredModels('kilo', [
      { id: 'changing', contextWindow: 200_000, maxTokens: 16_384, input: ['text', 'image'], reasoningEfforts: { high: 'high' } },
      { id: 'stable', contextWindow: 65_536 },
    ], undefined)
    const second = mergeDiscoveredRoute(first, 'https://kilo.test', changed, 2000)
    expect(second.models.find(model => model.id === 'changing')).toMatchObject({
      contextWindow: 200_000,
      maxTokens: 16_384,
      input: ['text', 'image'],
      reasoningEfforts: { high: 'high' },
      discoveredAt: 2000,
    })
    expect(second.models.find(model => model.id === 'stable')?.discoveredAt).toBe(1000)
  })

  it('keeps a retired id a reference still names, marked deprecated, and drops it when unreferenced', () => {
    const first = mergeDiscoveredRoute(undefined, 'https://kilo.test', mergeDiscoveredModels('kilo', [
      { id: 'kept' },
      { id: 'retired' },
    ], undefined), 1000)
    const advertised = mergeDiscoveredModels('kilo', [{ id: 'kept' }], undefined)

    const retained = mergeDiscoveredRoute(first, 'https://kilo.test', advertised, 2000, ['retired'])
    expect(retained.models.map(model => model.id)).toEqual(['kept', 'retired'])
    expect(retained.models[1]).toMatchObject({ id: 'retired', deprecated: true, discoveredAt: 1000 })
    expect(retained.fetchedAt).toBe(2000)

    // Retention is idempotent: an unchanged pass keeps every stamp and the
    // file's fetch time, so the hourly write stays byte-identical.
    expect(mergeDiscoveredRoute(retained, 'https://kilo.test', advertised, 3000, ['retired'])).toEqual(retained)

    // The same retired id without a reference is removed, exactly as before.
    expect(mergeDiscoveredRoute(first, 'https://kilo.test', advertised, 4000).models.map(model => model.id))
      .toEqual(['kept'])

    // An advertised id clears the marker; a retained record drops once the
    // reference that kept it is gone.
    const readvertised = mergeDiscoveredRoute(retained, 'https://kilo.test', mergeDiscoveredModels('kilo', [
      { id: 'kept' },
      { id: 'retired' },
    ], undefined), 5000, ['retired'])
    expect(readvertised.models.find(model => model.id === 'retired')?.deprecated).toBeUndefined()
    expect(mergeDiscoveredRoute(retained, 'https://kilo.test', advertised, 6000, []).models.map(model => model.id))
      .toEqual(['kept'])
  })
})

describe('manual full refresh', () => {
  /** Mount the plugin over a real Context with one fixed settings document. */
  async function mountedContext(input: {
    providers: Record<string, HarnessRoute>
    endpoints?: Record<string, string>
    defaultModel?: Record<string, unknown>
    mutate?: (ns: string, ops: unknown[]) => Promise<void>
  }): Promise<Context & {
    providerSync: { refreshRoutes(routes?: string[]): Promise<unknown> }
    diagnosticLog: Array<{ kind: string; message: string }>
  }> {
    const ctx = new Context()
    contexts.push(ctx)
    const diagnosticLog: Array<{ kind: string; message: string }> = []
    ctx.provide('remote', { registerService: () => {} })
    ctx.provide('diagnostics', {
      report: (request: { kind: string; message: string }) => { diagnosticLog.push(request); return {} },
    })
    ctx.provide('settings', {
      describe: () => [
        { ns: 'llm-pi-ai', revision: 1, value: { providers: input.providers } },
        ...input.defaultModel === undefined ? [] : [{ ns: 'agent-default-model', revision: 1, value: input.defaultModel }],
      ],
      mutate: input.mutate ?? (async () => {}),
    })
    const { apply: mountedApply } = await freshSyncModule()
    mountedApply(ctx, {
      intervalMs: { get: () => 3_600_000 },
      syncOnStart: { get: () => false },
      syncDelayMs: { get: () => 0 },
      endpoints: { get: () => input.endpoints ?? {} },
      capacityDefaults: { get: () => ({}) },
      sessionHeaders: { get: () => ({}) },
      modelsDevUrl: { get: () => DEFAULT_MODELS_DEV_URL },
      routeProviderMap: { get: () => ({}) },
      pinnedModels: { get: () => ({}) },
      endpointGraceMs: { get: () => 14 * 24 * 60 * 60 * 1000 },
      catalogFreshMs: { get: () => 48 * 60 * 60 * 1000 },
      metadataSources: { get: () => ({}) },
    } as unknown as Config)
    await vi.waitFor(() => { expect((ctx as unknown as { providerSync?: unknown }).providerSync).toBeDefined() })
    return Object.assign(ctx, { diagnosticLog }) as Context & {
      providerSync: { refreshRoutes(routes?: string[]): Promise<unknown> }
      diagnosticLog: Array<{ kind: string; message: string }>
    }
  }

  it('re-lists every route, reports ok / unreachable / no-listing / static-catalog, and persists each ok route', async () => {
    const healthy = await listingServer(200, JSON.stringify({ object: 'list', data: [{ id: 'fresh-model', context_length: 64_000 }] }))
    const refusing = await listingServer(404, '{"error":"not found"}')
    const directory = mkdtempSync(join(tmpdir(), 'dsh-full-pass-'))
    directories.push(directory)
    process.env.DSH_DISCOVERED_MODELS = join(directory, 'discovered-models.json')
    process.env.DSH_MODELS_DEV_PATH = writeFreshCatalog(directory, {})
    stubProviderNetwork()
    const mutations: Array<{ ns: string; ops: Array<{ op: string; path: string[]; value: Array<Record<string, unknown>> }> }> = []
    const ctx = await mountedContext({
      providers: {
        alpha: { baseURL: healthy.url, api: 'openai-completions', models: [{ id: 'stale-model' }] },
        beta: { baseURL: refusing.url, api: 'openai-completions', models: [{ id: 'kept-model' }] },
        gamma: { api: 'openai-completions', models: [{ id: 'unreachable-endpoint' }] },
      },
      endpoints: { huggingface: 'https://router.huggingface.co/v1' },
      mutate: async (ns, ops) => { mutations.push({ ns, ops: ops as never }) },
    })
    const answer = await ctx.providerSync.refreshRoutes() as {
      routes: Array<{ route: string; status: string; source: string; advertised?: number; modelCount: number; removed: string[]; cached: boolean; message?: string }>
    }
    expect(answer.routes.map(route => ({ route: route.route, status: route.status }))).toEqual([
      { route: 'alpha', status: 'ok' },
      { route: 'beta', status: 'unreachable' },
      { route: 'gamma', status: 'no-listing' },
      { route: 'huggingface', status: 'static-catalog' },
    ])
    expect(answer.routes[0]).toMatchObject({
      source: 'live', advertised: 1, modelCount: 1, removed: ['stale-model'], cached: true, degraded: false,
    })
    expect(answer.routes[1]?.message).toContain('404')
    expect(answer.routes[1]?.modelCount).toBe(1)
    // The healthy route's plan was persisted; the failed route's was not.
    expect(mutations).toHaveLength(1)
    expect(mutations[0]?.ns).toBe('llm-pi-ai')
    expect(mutations[0]?.ops[0]?.path).toEqual(['providers', 'alpha', 'models'])
    expect(mutations[0]?.ops[0]?.value.map(model => model.id)).toEqual(['fresh-model'])
    // Only the route whose listing answered has a cache entry.
    const cache = JSON.parse(readFileSync(join(directory, 'discovered-models.json'), 'utf8')) as {
      routes: Record<string, { models: Array<{ id: string }> }>
    }
    expect(Object.keys(cache.routes)).toEqual(['alpha'])
    expect(cache.routes.alpha?.models.map(model => model.id)).toEqual(['fresh-model'])
  })

  it('keeps a referenced retired id in the cache across passes, then drops it once unreferenced', async () => {
    const first = await listingServer(200, JSON.stringify({ data: [{ id: 'still-listed' }, { id: 'retired' }] }))
    const second = await listingServer(200, JSON.stringify({ data: [{ id: 'still-listed' }] }))
    const directory = mkdtempSync(join(tmpdir(), 'dsh-retain-'))
    directories.push(directory)
    const cachePath = join(directory, 'discovered-models.json')
    process.env.DSH_DISCOVERED_MODELS = cachePath
    process.env.DSH_MODELS_DEV_PATH = writeFreshCatalog(directory, {})
    stubProviderNetwork()

    /** Read the cache, or undefined while the first pass has not written it. */
    const readCache = (): Array<{ id: string; deprecated?: boolean }> | undefined => {
      if (!existsSync(cachePath)) return undefined
      const document = JSON.parse(readFileSync(cachePath, 'utf8')) as {
        routes: Record<string, { models: Array<{ id: string; deprecated?: boolean }> }>
      }
      return document.routes.alpha?.models
    }

    const referenced = syncHarness(
      { alpha: { baseURL: first.url, api: 'openai-completions', models: [] } },
      {},
      { defaultModel: { provider: 'alpha', model: 'retired' } },
    )
    try {
      await vi.waitFor(() => { expect(readCache()?.map(model => model.id)).toEqual(['still-listed', 'retired']) })
    } finally {
      referenced.dispose()
    }

    // The endpoint now advertises only `still-listed`, but the default model
    // still names `retired`: the cache keeps it, marked deprecated.
    const stillReferenced = syncHarness(
      { alpha: { baseURL: second.url, api: 'openai-completions', models: [] } },
      {},
      { defaultModel: { provider: 'alpha', model: 'retired' } },
    )
    try {
      await vi.waitFor(() => {
        expect(readCache()).toEqual([
          expect.objectContaining({ id: 'still-listed' }),
          expect.objectContaining({ id: 'retired', deprecated: true }),
        ])
      })
    } finally {
      stillReferenced.dispose()
    }

    // Nothing references it any more: the next pass drops it.
    const unreferenced = syncHarness(
      { alpha: { baseURL: second.url, api: 'openai-completions', models: [] } },
      {},
      { defaultModel: { provider: 'other', model: 'elsewhere' } },
    )
    try {
      await vi.waitFor(() => { expect(readCache()?.map(model => model.id)).toEqual(['still-listed']) })
    } finally {
      unreferenced.dispose()
    }
  })

  it('refuses a malformed overlay file with a diagnostic and keeps the last good document', async () => {
    const { url } = await listingServer(200, JSON.stringify({
      object: 'list',
      data: [{ id: 'kept' }, { id: 'overlay-gone' }],
    }))
    const directory = mkdtempSync(join(tmpdir(), 'dsh-full-overlay-'))
    directories.push(directory)
    process.env.DSH_DISCOVERED_MODELS = join(directory, 'discovered-models.json')
    process.env.DSH_MODELS_DEV_PATH = writeFreshCatalog(directory, {})
    const overlays = join(directory, 'catalog-overlays.json')
    writeFileSync(overlays, JSON.stringify({ routes: { alpha: { remove: ['overlay-gone'] } } }))
    process.env.DSH_CATALOG_OVERLAYS = overlays
    stubProviderNetwork()
    const ctx = await mountedContext({
      providers: {
        alpha: {
          baseURL: url,
          api: 'openai-completions',
          models: [{ id: 'kept' }, { id: 'overlay-gone' }],
        },
      },
    })
    const first = await ctx.providerSync.refreshRoutes(['alpha']) as {
      routes: Array<{ removed: string[]; modelCount: number }>
    }
    expect(first.routes[0]).toMatchObject({ removed: ['overlay-gone'], modelCount: 1 })

    // A hand edit breaks the schema. The file is refused whole and reported;
    // the previous good document keeps applying instead of silently vanishing.
    writeFileSync(overlays, '{"routes":{"alpha":{"upsert":[{"id":"bad","contextWindow":"1M"}]}}}')
    const second = await ctx.providerSync.refreshRoutes(['alpha']) as {
      routes: Array<{ removed: string[]; modelCount: number }>
    }
    expect(second.routes[0]).toMatchObject({ removed: ['overlay-gone'], modelCount: 1 })
    expect(ctx.diagnosticLog.some(entry => entry.kind === 'provider-sync/catalog-overlays')).toBe(true)
    expect(ctx.diagnosticLog.find(entry => entry.kind === 'provider-sync/catalog-overlays')?.message)
      .toMatch(/contextWindow/)
  })

  it('reports an overlay removal in the full pass status so the client drops the row', async () => {
    const { url } = await listingServer(200, JSON.stringify({
      object: 'list',
      data: [{ id: 'kept' }, { id: 'overlay-gone' }],
    }))
    const directory = mkdtempSync(join(tmpdir(), 'dsh-full-overlay-'))
    directories.push(directory)
    process.env.DSH_DISCOVERED_MODELS = join(directory, 'discovered-models.json')
    process.env.DSH_MODELS_DEV_PATH = writeFreshCatalog(directory, {})
    const overlays = join(directory, 'catalog-overlays.json')
    writeFileSync(overlays, JSON.stringify({ routes: { alpha: { remove: ['overlay-gone'] } } }))
    process.env.DSH_CATALOG_OVERLAYS = overlays
    stubProviderNetwork()
    const ctx = await mountedContext({
      providers: {
        alpha: {
          baseURL: url,
          api: 'openai-completions',
          models: [{ id: 'kept' }, { id: 'overlay-gone' }],
        },
      },
    })
    const answer = await ctx.providerSync.refreshRoutes(['alpha']) as {
      routes: Array<{ removed: string[]; modelCount: number }>
    }
    expect(answer.routes[0]).toMatchObject({ removed: ['overlay-gone'], modelCount: 1 })
  })
})

describe('Windows home resolution preference', () => {
  it('prefers USERPROFILE over HOME on win32 and keeps HOME on POSIX', async () => {
    const { resolveDshHome } = await import('../src/index.ts')
    expect(resolveDshHome({ HOME: 'C:\\Users\\home', USERPROFILE: 'C:\\Users\\profile' }, 'win32'))
      .toBe(join('C:\\Users\\profile', '.dsh'))
    expect(resolveDshHome({ HOME: '/users/home', USERPROFILE: '/users/profile' }, 'linux'))
      .toBe(join('/users/home', '.dsh'))
  })
})

describe('Vercel Token Pass enrichment', () => {
  it('maps vercel-token-pass to models.dev vercel for list-price cost and fallback metadata', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'dsh-vercel-pass-'))
    directories.push(directory)
    process.env.DSH_MODELS_DEV_PATH = writeFreshCatalog(directory, {
      vercel: {
        models: {
          'zai/glm-5.3': {
            name: 'GLM 5.3',
            reasoning: true,
            reasoning_options: [{ type: 'effort', values: ['low', 'high', 'max'] }],
            modalities: { input: ['text'], output: ['text'] },
            limit: { context: 1_000_000, output: 131_072 },
            cost: { input: 1.4, output: 4.4, cache_read: 0.14 },
          },
        },
      },
    })
    vi.resetModules()
    const fresh = await import('../src/index.ts')
    expect(fresh.DEFAULT_ROUTE_PROVIDER_MAP['vercel-token-pass']).toEqual(['vercel'])
    const live = fresh.normalizeListingEntry({
      id: 'zai/glm-5.3',
      context_window: 1_000_000,
      max_tokens: 131_072,
      modalities: { input: ['text'], output: ['text'] },
      supported_parameters: ['max_tokens', 'temperature', 'tools', 'reasoning'],
      reasoning_options: [{ type: 'effort', values: ['low', 'high', 'max'] }],
    })!
    const merged = fresh.mergeConfiguredModels('vercel-token-pass', undefined, [live], undefined)
    expect(merged.models).toHaveLength(1)
    expect(merged.models[0]).toMatchObject({
      id: 'zai/glm-5.3',
      name: 'GLM 5.3',
      contextWindow: 1_000_000,
      maxTokens: 131_072,
      input: ['text'],
      tools: true,
      reasoning: true,
      reasoningEfforts: { low: 'low', high: 'high', max: 'max' },
      cost: { input: 1.4, output: 4.4, cache_read: 0.14 },
    })
  })
})
