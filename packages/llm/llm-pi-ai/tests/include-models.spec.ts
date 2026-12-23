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

it('keeps the featured Vercel Token Pass models with their reasoning ladder', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
    object: 'list',
    data: [
      {
        id: 'deepseek/deepseek-v4.1-flash',
        context_window: 1_048_576,
        max_tokens: 32_768,
        modalities: { input: ['text', 'image', 'pdf'], output: ['text'] },
        supported_parameters: ['max_tokens', 'tools', 'reasoning'],
        reasoning_options: [
          { type: 'toggle' },
          { type: 'effort', values: ['none', 'low', 'high', 'max'] },
        ],
      },
      {
        id: 'zai/glm-5.3',
        context_window: 1_000_000,
        max_tokens: 1_000_000,
        modalities: { input: ['text'], output: ['text'] },
        supported_parameters: ['tools', 'reasoning'],
        reasoning_options: [{ type: 'effort', values: ['low', 'high', 'max'] }],
      },
      { id: 'zai/glm-5.3-fast' },
    ],
  }), { headers: { 'content-type': 'application/json' } })))

  const models = await discoverModels(
    { provider: 'vercel-token-pass', baseURL: 'https://ai-gateway.vercel.sh/v1', api: 'openai-completions' },
    stored(['deepseek/deepseek-v4.1-flash', 'zai/glm-5.3']),
  )
  expect(models).toEqual([
    {
      id: 'deepseek/deepseek-v4.1-flash',
      name: 'deepseek/deepseek-v4.1-flash',
      contextWindow: 1_048_576,
      maxTokens: 32_768,
      inputModalities: ['text', 'image', 'pdf'],
      tools: true,
      reasoning: true,
      reasoningEfforts: { off: 'none', low: 'low', high: 'high', max: 'max' },
      source: 'endpoint',
    },
    {
      id: 'zai/glm-5.3',
      name: 'zai/glm-5.3',
      contextWindow: 1_000_000,
      maxTokens: 1_000_000,
      inputModalities: ['text'],
      tools: true,
      reasoning: true,
      reasoningEfforts: { low: 'low', high: 'high', max: 'max' },
      source: 'endpoint',
    },
  ])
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
