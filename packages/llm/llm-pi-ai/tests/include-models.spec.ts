// @vitest-environment node
import { afterEach, expect, it, vi } from 'vitest'
import * as LlmPiAi from '@deepseek-ai/dsh-llm-pi-ai'
import { discoverModels } from '../src/discovery.ts'
import type { StoredModelDiscoveryProfile } from '../src/discovery.ts'

const request = { provider: 'acme-plan', baseURL: 'https://acme.test/v1', api: 'openai-completions' }

/** Answer every listing request with these ids. */
function listing(...ids: string[]): void {
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ data: ids.map(id => ({ id })) }), {
    headers: { 'content-type': 'application/json' },
  })))
}

function stored(includeModels?: readonly string[]): () => StoredModelDiscoveryProfile {
  return () => ({
    headers: undefined,
    resolveApiKey: async () => undefined,
    ...includeModels === undefined ? {} : { includeModels },
  })
}

afterEach(() => { vi.unstubAllGlobals() })

it('keeps only the listed models the route includes', async () => {
  listing('a/one', 'a/two', 'b/three')
  const models = await discoverModels(request, stored(['a/two', 'not/listed']))
  expect(models.map(model => model.id)).toEqual(['a/two'])
})

it('returns the whole listing when the route includes nothing explicitly', async () => {
  listing('a/one', 'a/two')
  expect(await discoverModels(request, stored())).toHaveLength(2)
  expect(await discoverModels(request, stored([]))).toHaveLength(2)
})

it('stores the include list and leaves it absent on other routes', () => {
  const providers = LlmPiAi.Config({
    providers: {
      'acme-plan': { ...request, provider: undefined, includeModels: ['a/two'] },
      'acme-open': { api: request.api, baseURL: request.baseURL },
    },
  } as never).providers.get() as unknown as Record<string, { includeModels?: string[] }>
  expect(providers['acme-plan']?.includeModels).toEqual(['a/two'])
  expect(providers['acme-open']?.includeModels).toBeUndefined()
})
