import { readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import type { IncomingMessage, Server, ServerResponse } from 'node:http'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import LlmRuntime, { userAgent } from '@deepseek-ai/dsh-llm'
import * as LlmPiAi from '@deepseek-ai/dsh-llm-pi-ai'
import { getBuiltinModels } from '@earendil-works/pi-ai/providers/all'
import { discoverModels } from '../src/discovery.ts'

const servers: Server[] = []
/** Credential variables a test set, cleared so the next one starts unset. */
const touchedEnv: string[] = []

afterEach(async () => {
  // A no-op when the test never stubbed `fetch`; only 'probe key format'
  // below installs one.
  vi.unstubAllGlobals()
  for (const name of touchedEnv.splice(0)) Reflect.deleteProperty(process.env, name)
  await Promise.all(servers.splice(0).map(server => new Promise(resolve => server.close(resolve))))
})

interface ListingServer {
  url: string
  paths: string[]
  headers: IncomingMessage['headers'][]
}

/**
 * A stand-in provider that answers one scripted `GET /models`. `chunks` writes
 * without a declared length, which is how a real streamed reply arrives.
 */
async function listingServer(behavior: {
  status?: number
  body?: string
  chunks?: string[]
  holdOpenMs?: number
}): Promise<ListingServer> {
  const paths: string[] = []
  const headers: IncomingMessage['headers'][] = []
  const server = createServer((request: IncomingMessage, response: ServerResponse) => {
    paths.push(request.url ?? '')
    headers.push(request.headers)
    if (behavior.chunks !== undefined) {
      // No declared length: the ceiling has to hold on what is read.
      response.writeHead(behavior.status ?? 200, { 'content-type': 'application/json' })
      for (const chunk of behavior.chunks) response.write(chunk)
      if (behavior.holdOpenMs === undefined) { response.end(); return }
      // Left open so a caller's cancellation lands while the body is still
      // being read rather than after it completed.
      setTimeout(() => { response.end() }, behavior.holdOpenMs)
      return
    }
    const body = behavior.body ?? '{}'
    response.writeHead(behavior.status ?? 200, {
      'content-type': 'application/json',
      'content-length': String(Buffer.byteLength(body)),
    })
    response.end(body)
  })
  servers.push(server)
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('no port')
  return { url: `http://127.0.0.1:${address.port}`, paths, headers }
}

/** A bare dormant mount: discovery is offered whether or not a route exists. */
async function harness(): Promise<Context> {
  const ctx = new Context()
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(LlmPiAi, {})
  return ctx
}

describe('catalog-route model discovery', () => {
  it('includes the installed model input types for vision models', async () => {
    const ctx = await harness()
    const models = await ctx.llm.discoverModels('llm-pi-ai', { provider: 'openai' })
    const installed = getBuiltinModels('openai').find(model => model.id === 'gpt-6-astra')
    expect(installed?.input).toContain('image')
    expect(models.find(model => model.id === 'gpt-6-astra')).toMatchObject({ inputModalities: installed?.input })
  })

  it('asks a catalog route\'s endpoint first and enriches the answer from the installed registry', async () => {
    const server = await listingServer({
      body: JSON.stringify({
        data: [
          // A catalog id the listing named and sized not at all: every field
          // the endpoint left out comes from the catalog.
          { id: 'deepseek-flash' },
          // A catalog id the listing sized itself: the live values win.
          { id: 'deepseek-v4-pro', display_name: 'DeepSeek V4 Pro', context_length: 400_000, max_output_tokens: 90_000 },
          // An id the catalog does not describe: returned as the listing read it.
          { id: 'deepseek-v4-edge', context_length: 65_536 },
        ],
      }),
    })
    const ctx = await harness()

    // No protocol is named: the route's installed models agree on one, so the
    // probe asks in that protocol instead of guessing OpenAI Chat Completions.
    const models = await ctx.llm.discoverModels('llm-pi-ai', { provider: 'deepseek', baseURL: server.url })

    expect(server.paths).toEqual(['/models'])
    const installed = new Map(getBuiltinModels('deepseek').map(model => [model.id, model]))
    const flash = installed.get('deepseek-flash')
    const pro = installed.get('deepseek-v4-pro')
    expect(models).toMatchObject([
      {
        id: 'deepseek-flash',
        name: flash?.name,
        contextWindow: flash?.contextWindow,
        maxTokens: flash?.maxTokens,
        inputModalities: flash?.input,
      },
      {
        id: 'deepseek-v4-pro',
        name: 'DeepSeek V4 Pro',
        contextWindow: 400_000,
        maxTokens: 90_000,
        inputModalities: pro?.input,
      },
      { id: 'deepseek-v4-edge', name: 'deepseek-v4-edge', contextWindow: 65_536 },
    ])
  })

  it('asks a route whose installed models disagree on protocol as OpenAI Chat Completions', async () => {
    const server = await listingServer({ body: JSON.stringify({ data: [{ id: 'zen-1' }] }) })
    const ctx = await harness()

    // opencode-go's installed models span Anthropic Messages and OpenAI
    // protocols, so there is no shared answer; the listing path falls through
    // to the OpenAI default, and an id the catalog does not describe is
    // returned exactly as the listing read it.
    await expect(ctx.llm.discoverModels('llm-pi-ai', { provider: 'opencode-go', baseURL: server.url }))
      .resolves.toMatchObject([{ id: 'zen-1', name: 'zen-1', source: 'endpoint' }])
    expect(server.paths).toEqual(['/models'])
  })

  it('tags every live row as an endpoint answer', async () => {
    const server = await listingServer({ body: JSON.stringify({ data: [{ id: 'live-1' }] }) })
    const ctx = await harness()
    const models = await ctx.llm.discoverModels('llm-pi-ai', { baseURL: server.url })
    expect(models).toEqual([{ id: 'live-1', name: 'live-1', source: 'endpoint' }])
  })

  it('tags a catalog fallback with its source and the probe failure reason', async () => {
    const server = await listingServer({ status: 401, body: '{"error":"unauthorized"}' })
    const ctx = await harness()
    const models = await ctx.llm.discoverModels('llm-pi-ai', {
      provider: 'deepseek',
      baseURL: server.url,
    })
    expect(models.length).toBeGreaterThan(0)
    expect(models.every(model => model.source === 'catalog')).toBe(true)
    expect(models[0]?.fallbackReason).toContain('401')
  })

  it('leaves the no-probe catalog answer untagged by a failure reason', async () => {
    const ctx = await harness()
    const models = await ctx.llm.discoverModels('llm-pi-ai', { provider: 'deepseek' })
    expect(models.every(model => model.source === 'catalog' && model.fallbackReason === undefined)).toBe(true)
  })

  it('falls back to the installed registry when a catalog route\'s endpoint cannot be reached', async () => {
    const ctx = await harness()

    // Port 9 is the discard service: nothing accepts a connection there. The
    // route is a catalog one, so its installed entries are the fail-soft
    // answer instead of an error.
    const models = await ctx.llm.discoverModels('llm-pi-ai', {
      provider: 'deepseek',
      baseURL: 'http://127.0.0.1:9/v1',
    })

    expect(models.map(model => model.id).sort())
      .toEqual(getBuiltinModels('deepseek').map(model => model.id).sort())
    expect(models.every(model => (model.contextWindow ?? 0) > 0 && (model.maxTokens ?? 0) > 0)).toBe(true)
  })

  it('falls back to the installed registry for a protocol it cannot interrogate', async () => {
    const ctx = await harness()

    // The probe refuses before any fetch; a catalog route still answers with
    // its installed entries rather than surfacing the unsupported protocol.
    const models = await ctx.llm.discoverModels('llm-pi-ai', {
      provider: 'google',
      baseURL: 'https://gateway.example/v1',
      api: 'google-generative-ai',
    })

    expect(models.map(model => model.id).sort())
      .toEqual(getBuiltinModels('google').map(model => model.id).sort())
  })

  it('reports caller cancellation for a catalog route instead of falling back', async () => {
    const ctx = await harness()
    const aborted = AbortSignal.abort('test cancellation')

    await expect(ctx.llm.discoverModels('llm-pi-ai', {
      provider: 'deepseek',
      baseURL: 'http://127.0.0.1:9/v1',
    }, aborted)).rejects.toMatchObject({ code: 'ABORTED' })
  })

  it('needs no endpoint for a route the catalog describes', async () => {
    const ctx = await harness()
    await expect(ctx.llm.discoverModels('llm-pi-ai', { provider: 'deepseek' })).resolves.not.toHaveLength(0)
  })

  it('says where a route the catalog does not describe must get its models', async () => {
    const ctx = await harness()
    await expect(ctx.llm.discoverModels('llm-pi-ai', { provider: 'acme-gateway' }))
      .rejects.toThrow(/ships no catalog for provider "acme-gateway".*set a baseURL/s)
    // A form that cleared the field says the same thing as one that never had it.
    await expect(ctx.llm.discoverModels('llm-pi-ai', { provider: 'acme-gateway', baseURL: '' }))
      .rejects.toThrow(/set a baseURL/)
    // The seam refuses a request naming neither, so the module's own guard for
    // that shape is only reachable by calling it directly.
    await expect(discoverModels({})).rejects.toThrow(/set a baseURL/)
  })
})

describe('draft-provider model discovery', () => {
  it('reads an OpenAI-compatible listing and keeps the capacities it discloses', async () => {
    const server = await listingServer({
      body: JSON.stringify({
        data: [
          { id: 'acme-large', display_name: 'Acme Large', context_length: 65_536, max_output_tokens: 4096 },
          { id: 'acme-camel', displayName: 'Acme Camel', contextWindow: 131_072, maxOutputTokens: 8192 },
          { id: 'acme-mixed', name: 'Acme Mixed', context_window: 32_768, maxTokens: 2048 },
          { id: 'acme-legacy', max_tokens: 1024 },
          { id: 'acme-small' },
        ],
      }),
    })
    const ctx = await harness()

    const models = await ctx.llm.discoverModels('llm-pi-ai', { baseURL: `${server.url}/v1`, apiKey: 'probe-key' })

    expect(models).toMatchObject([
      { id: 'acme-large', name: 'Acme Large', contextWindow: 65_536, maxTokens: 4096 },
      { id: 'acme-camel', name: 'Acme Camel', contextWindow: 131_072, maxTokens: 8192 },
      { id: 'acme-mixed', name: 'Acme Mixed', contextWindow: 32_768, maxTokens: 2048 },
      { id: 'acme-legacy', name: 'acme-legacy', maxTokens: 1024 },
      { id: 'acme-small', name: 'acme-small' },
    ])
    expect(server.paths).toEqual(['/v1/models'])
    expect(server.headers[0]?.authorization).toBe('Bearer probe-key')
    expect(server.headers[0]?.['user-agent']).toBe(userAgent())
  })

  it('reads an enriched models map using route ids and nested capacities', async () => {
    const server = await listingServer({
      body: JSON.stringify({
        models: {
          'lobechat-deepseek-chat': {
            id: 'deepseek/deepseek-v4-flash',
            name: 'DeepSeek V4 Flash',
            limit: { context: 1_048_576, output: 384_000 },
          },
          'bare-route': {},
          '': { id: 'nested-id', display_name: 'Nested fallback' },
          'malformed-route': null,
          'primitive-route': 'not a model record',
        },
      }),
    })
    const ctx = await harness()

    expect(await ctx.llm.discoverModels('llm-pi-ai', { baseURL: server.url })).toMatchObject([
      {
        id: 'lobechat-deepseek-chat',
        name: 'DeepSeek V4 Flash',
        contextWindow: 1_048_576,
        maxTokens: 384_000,
      },
      { id: 'bare-route', name: 'bare-route' },
      { id: 'nested-id', name: 'Nested fallback' },
    ])
  })

  it('uses Anthropic model-listing paths, headers, and capacity fields', async () => {
    const server = await listingServer({
      body: JSON.stringify({
        data: [
          {
            id: 'claude-sonnet',
            display_name: 'Claude Sonnet',
            max_input_tokens: 200_000,
            max_tokens: 64_000,
          },
        ],
      }),
    })
    const ctx = await harness()

    const rootModels = await ctx.llm.discoverModels('llm-pi-ai', {
      baseURL: server.url,
      api: 'anthropic-messages',
      apiKey: 'anthropic-key',
    })
    const versionedModels = await ctx.llm.discoverModels('llm-pi-ai', {
      baseURL: `${server.url}/v1`,
      api: 'anthropic-messages',
      apiKey: 'anthropic-key',
    })
    await ctx.llm.discoverModels('llm-pi-ai', {
      baseURL: server.url,
      api: 'anthropic-messages',
    })

    expect(rootModels).toMatchObject([
      { id: 'claude-sonnet', name: 'Claude Sonnet', maxInputTokens: 200_000, maxTokens: 64_000 },
    ])
    expect(versionedModels).toEqual(rootModels)
    expect(server.paths).toEqual([
      '/v1/models?limit=1000',
      '/v1/models?limit=1000',
      '/v1/models?limit=1000',
    ])
    expect(server.headers.map(headers => headers['x-api-key']))
      .toEqual(['anthropic-key', 'anthropic-key', undefined])
    expect(server.headers.map(headers => headers['anthropic-version']))
      .toEqual(['2023-06-01', '2023-06-01', '2023-06-01'])
    expect(server.headers.map(headers => headers.authorization)).toEqual([undefined, undefined, undefined])
    expect(server.headers.map(headers => headers['user-agent'])).toEqual([userAgent(), userAgent(), userAgent()])
  })

  it('maps an advertised effort ladder and input capabilities onto a discovered model', async () => {
    const server = await listingServer({
      body: JSON.stringify({
        data: [
          {
            id: 'claude-sonnet-5-5',
            context_window: 1_000_000,
            capabilities: {
              image_input: { supported: true },
              pdf_input: { supported: true },
              effort: {
                low: { supported: true },
                medium: { supported: true },
                high: { supported: true },
                xhigh: { supported: true },
                max: { supported: true },
                // Advertised as unavailable: the ladder must not offer it.
                minimal: { supported: false },
                // The block's own marker is not a level.
                supported: true,
              },
            },
          },
        ],
      }),
    })
    const ctx = await harness()

    expect(await ctx.llm.discoverModels('llm-pi-ai', { baseURL: server.url, api: 'anthropic-messages' })).toMatchObject([
      {
        id: 'claude-sonnet-5-5',
        name: 'claude-sonnet-5-5',
        contextWindow: 1_000_000,
        inputModalities: ['text', 'image', 'pdf'],
        reasoningEfforts: {
          low: 'low',
          medium: 'medium',
          high: 'high',
          xhigh: 'xhigh',
          max: 'max',
        },
      },
    ])
    expect(server.paths).toEqual(['/v1/models?limit=1000'])
  })

  it('maps explicit modalities and drops effort identifiers the profile schema cannot accept', async () => {
    const server = await listingServer({
      body: JSON.stringify({
        data: [
          { id: 'text-only', input_modalities: ['text'] },
          {
            id: 'raw-registry',
            supported_reasoning_levels: [{ effort: 'low' }, { effort: 'ultra' }],
            thinking: { zero_allowed: true },
          },
        ],
      }),
    })
    const ctx = await harness()

    expect(await ctx.llm.discoverModels('llm-pi-ai', { baseURL: server.url })).toMatchObject([
      { id: 'text-only', name: 'text-only', inputModalities: ['text'] },
      {
        id: 'raw-registry',
        name: 'raw-registry',
        // `ultra` is an advertised identifier, not a configured level; the
        // ladder carries only levels the profile schema accepts, and the
        // identifier itself survives as a diagnostic.
        reasoningEfforts: { low: 'low', off: '' },
        unsupportedReasoningEfforts: ['ultra'],
      },
    ])
  })

  it('forwards a stated input cap, capability flags, and an explicitly empty ladder', async () => {
    const server = await listingServer({
      body: JSON.stringify({
        data: [
          {
            id: 'capped',
            max_input_tokens: 900_000,
            tools: false,
            reasoning: true,
            supported_reasoning_levels: [],
          },
        ],
      }),
    })
    const ctx = await harness()

    // A stated negative and an explicitly empty effort ladder are answers, not
    // absence: the surface must be able to show "no tools" and "reasoning with
    // no selectable level" instead of treating both as undisclosed.
    expect(await ctx.llm.discoverModels('llm-pi-ai', { baseURL: server.url })).toMatchObject([
      {
        id: 'capped',
        name: 'capped',
        maxInputTokens: 900_000,
        tools: false,
        reasoning: true,
        reasoningEfforts: {},
      },
    ])
  })

  it('leaves a listing with no capabilities exactly as read', async () => {
    const server = await listingServer({
      body: JSON.stringify({
        data: [
          { id: 'plain-large', context_window: 65_536, max_output_tokens: 4096 },
          { id: 'plain-small' },
        ],
      }),
    })
    const ctx = await harness()

    expect(await ctx.llm.discoverModels('llm-pi-ai', { baseURL: server.url })).toMatchObject([
      { id: 'plain-large', name: 'plain-large', contextWindow: 65_536, maxTokens: 4096 },
      { id: 'plain-small', name: 'plain-small' },
    ])
  })

  it('still discovers a model whose capabilities block is malformed', async () => {
    const server = await listingServer({
      body: JSON.stringify({
        data: [
          { id: 'not-an-object', capabilities: 'nope' },
          { id: 'an-array', capabilities: [{ effort: { low: { supported: true } } }] },
          {
            id: 'bad-fields',
            context_window: 32_768,
            capabilities: {
              effort: ['low', 'high'],
              image_input: null,
              pdf_input: { supported: 'yes' },
            },
          },
          {
            id: 'bad-levels',
            capabilities: {
              effort: {
                low: { supported: 'true' },
                high: {},
                max: null,
              },
            },
          },
        ],
      }),
    })
    const ctx = await harness()

    expect(await ctx.llm.discoverModels('llm-pi-ai', { baseURL: server.url })).toMatchObject([
      { id: 'not-an-object', name: 'not-an-object' },
      { id: 'an-array', name: 'an-array' },
      { id: 'bad-fields', name: 'bad-fields', contextWindow: 32_768 },
      { id: 'bad-levels', name: 'bad-levels', reasoningEfforts: {} },
    ])
  })

  it('prefers the standard data array when both supported formats are present', async () => {
    const server = await listingServer({
      body: JSON.stringify({
        data: [{ id: 'standard' }],
        models: { enriched: { name: 'Enriched' } },
      }),
    })
    const ctx = await harness()

    await expect(ctx.llm.discoverModels('llm-pi-ai', { baseURL: server.url }))
      .resolves.toMatchObject([{ id: 'standard', name: 'standard', source: 'endpoint' }])
  })

  it('keeps a deployment path instead of resolving it away', async () => {
    const server = await listingServer({ body: JSON.stringify({ data: [{ id: 'm' }] }) })
    const ctx = await harness()

    await ctx.llm.discoverModels('llm-pi-ai', { baseURL: `${server.url}/openai/v1/` })

    expect(server.paths).toEqual(['/openai/v1/models'])
  })

  it('offers no credential when the draft names none', async () => {
    const server = await listingServer({ body: JSON.stringify({ data: [{ id: 'm' }] }) })
    const ctx = await harness()

    await ctx.llm.discoverModels('llm-pi-ai', { baseURL: server.url })

    expect(server.headers[0]?.authorization).toBeUndefined()
  })

  it('authenticates configured routes the draft cannot supply a key for', async () => {
    // What the Models page actually sends after a key is saved: the form holds
    // the redacted descriptor, so the draft names the route and the endpoint
    // and no credential at all. Interrogating unauthenticated would answer 401
    // and read as a wrong key.
    const server = await listingServer({ body: JSON.stringify({ data: [{ id: 'm' }] }) })
    const ctx = new Context()
    await ctx.plugin(LlmRuntime)
    process.env['ACME_GATEWAY_KEY'] = 'stored-key'
    touchedEnv.push('ACME_GATEWAY_KEY')
    await ctx.plugin(LlmPiAi, {
      providers: {
        'acme-gateway': {
          apiKeyEnv: 'ACME_GATEWAY_KEY',
          api: 'openai-completions',
          baseURL: server.url,
          headers: { 'X-Company-Code': 'private-tenant' },
          models: [{ id: 'acme-large' }],
        },
        'plain-gateway': {
          apiKeyEnv: 'ACME_GATEWAY_KEY',
          api: 'openai-completions',
          baseURL: server.url,
          models: [{ id: 'plain-large' }],
        },
      },
    })

    await ctx.llm.discoverModels('llm-pi-ai', { provider: 'acme-gateway', baseURL: server.url })
    // A key typed into the form is the one being tested — possibly the
    // replacement for the stored one — so it wins without resolving the
    // missing stored credential, while the route's headers still apply.
    Reflect.deleteProperty(process.env, 'ACME_GATEWAY_KEY')
    await ctx.llm.discoverModels('llm-pi-ai', { provider: 'acme-gateway', baseURL: server.url, apiKey: 'typed' })
    // A route no profile declares yet is the create case: nothing is stored.
    await ctx.llm.discoverModels('llm-pi-ai', { provider: 'not-declared-yet', baseURL: server.url })
    // A configured route without deployment headers still contributes its
    // stored credential without inventing a header map.
    await ctx.llm.discoverModels('llm-pi-ai', { provider: 'plain-gateway', baseURL: server.url, apiKey: 'plain-typed' })

    expect(server.headers.map(headers => headers.authorization))
      .toEqual(['Bearer stored-key', 'Bearer typed', undefined, 'Bearer plain-typed'])
    expect(server.headers.map(headers => headers['x-company-code']))
      .toEqual(['private-tenant', 'private-tenant', undefined, undefined])
  })

  it('leaves a catalog route\'s credential unresolved, having never reached the network', async () => {
    // The catalog answers before any endpoint is asked, so a route whose
    // profile names a credential that is not set must still answer rather than
    // failing over a key the interrogation never needed.
    const ctx = new Context()
    await ctx.plugin(LlmRuntime)
    Reflect.deleteProperty(process.env, 'ABSENT_FOR_DISCOVERY')
    await ctx.plugin(LlmPiAi, { providers: { deepseek: { apiKeyEnv: 'ABSENT_FOR_DISCOVERY' } } })

    await expect(ctx.llm.discoverModels('llm-pi-ai', { provider: 'deepseek' })).resolves.not.toHaveLength(0)
  })

  it('drops unusable rows rather than failing the whole listing', async () => {
    const server = await listingServer({
      body: JSON.stringify({
        data: [
          { id: 'good' },
          { id: '' },
          { name: 'no id at all' },
          null,
          { id: 'good' },
          { id: 'zero-capacity', context_length: 0, max_tokens: -1 },
        ],
      }),
    })
    const ctx = await harness()

    expect(await ctx.llm.discoverModels('llm-pi-ai', { baseURL: server.url }))
      .toEqual([
        { id: 'good', name: 'good', source: 'endpoint' },
        { id: 'zero-capacity', name: 'zero-capacity', source: 'endpoint' },
      ])
  })

  it('points at the credential for a rejected one, and only then', async () => {
    const ctx = await harness()

    for (const status of [401, 403]) {
      const refused = await listingServer({ status, body: '{"error":"nope"}' })
      await expect(ctx.llm.discoverModels('llm-pi-ai', { baseURL: refused.url, apiKey: 'wrong' }))
        .rejects.toThrow(new RegExp(`answered ${status}; check the API key`))
    }

    // A server fault is not a credential problem, so it must not send the user
    // off to re-check a key that is fine.
    const broken = await listingServer({ status: 500, body: '{"error":"boom"}' })
    await expect(ctx.llm.discoverModels('llm-pi-ai', { baseURL: broken.url, apiKey: 'fine' }))
      .rejects.toThrow(/answered 500$/)
  })

  it('reports a reply that is not a model listing', async () => {
    const server = await listingServer({ body: '{"not":"a listing"}' })
    const ctx = await harness()

    await expect(ctx.llm.discoverModels('llm-pi-ai', { baseURL: server.url }))
      .rejects.toThrow(/neither a top-level array nor a "data" array or "models" map/)

    // A recognized but empty container is a valid empty answer, not a
    // malformed body: the endpoint did list models, it listed none.
    const empty = await listingServer({ body: '{"models":[]}' })
    await expect(ctx.llm.discoverModels('llm-pi-ai', { baseURL: empty.url })).resolves.toEqual([])

    const broken = await listingServer({ body: 'not json at all' })
    await expect(ctx.llm.discoverModels('llm-pi-ai', { baseURL: broken.url }))
      .rejects.toThrow(/did not answer with JSON/)
  })

  it('refuses an oversized reply, whether its length is declared or streamed', async () => {
    const ctx = await harness()
    // Just over the four-megabyte ceiling, as one padded model row.
    const oversized = `{"data":[{"id":"m","pad":"${'x'.repeat(4 * 1024 * 1024)}"}]}`

    const declared = await listingServer({ body: oversized })
    await expect(ctx.llm.discoverModels('llm-pi-ai', { baseURL: declared.url }))
      .rejects.toThrow(/answered with more than 4194304 bytes/)

    // A streamed reply declares no length, so the ceiling has to hold on the
    // body the harness actually read.
    const streamed = await listingServer({ chunks: ['{"data":[{"id":"m","pad":"', 'x'.repeat(4 * 1024 * 1024), '"}]}'] })
    await expect(ctx.llm.discoverModels('llm-pi-ai', { baseURL: streamed.url }))
      .rejects.toThrow(/answered with more than 4194304 bytes/)
  })

  it('honors a configured response bound and names it in the refusal', async () => {
    const server = await listingServer({ body: JSON.stringify({ data: [{ id: 'm' }], pad: 'x'.repeat(64) }) })
    const ctx = new Context()
    await ctx.plugin(LlmRuntime)
    await ctx.plugin(LlmPiAi, { modelDiscoveryMaxResponseBytes: 32 })
    await expect(ctx.llm.discoverModels('llm-pi-ai', { baseURL: server.url }))
      .rejects.toThrow(/answered with more than 32 bytes/)
  })

  it('resolves the shipped discovery bounds when the config omits them', () => {
    expect(LlmPiAi.Config({})).toMatchObject({
      modelDiscoveryTimeoutMs: 15_000,
      modelDiscoveryMaxResponseBytes: 4 * 1024 * 1024,
    })
  })

  it('reports an unreachable endpoint instead of an empty catalog', async () => {
    const ctx = await harness()
    // Port 9 is the discard service: nothing accepts a connection there.
    await expect(ctx.llm.discoverModels('llm-pi-ai', { baseURL: 'http://127.0.0.1:9/v1' }))
      .rejects.toMatchObject({ code: 'DISCOVERY_FAILED' })
  })

  it.each(['azure-openai-responses', 'openai-codex-responses'])(
    'says it cannot interrogate %s rather than guessing a shape',
    async (api) => {
      // Azure authenticates with an `api-key` header and an `api-version`
      // query despite its OpenAI lineage, and Codex uses OAuth; guessing at
      // either would report an auth failure as a provider with no models.
      const ctx = await harness()
      await expect(ctx.llm.discoverModels('llm-pi-ai', { baseURL: 'https://gateway.example/v1', api }))
        .rejects.toMatchObject({ code: 'DISCOVERY_UNSUPPORTED' })
    },
  )

  it('interrogates google-generative-ai through its native model listing', async () => {
    const server = await listingServer({ body: JSON.stringify({ models: [
      {
        name: 'models/gemini-test', displayName: 'Gemini Test',
        supportedGenerationMethods: ['generateContent'], inputTokenLimit: 1000, outputTokenLimit: 100,
      },
    ] }) })
    const ctx = await harness()
    const models = await ctx.llm.discoverModels('llm-pi-ai', {
      provider: 'google', baseURL: server.url, api: 'google-generative-ai',
    })
    expect(models).toMatchObject([{
      id: 'gemini-test', name: 'Gemini Test', contextWindow: 1000, maxTokens: 100, source: 'endpoint',
    }])
    expect(server.paths[0]).toContain('/models?pageSize=1000')
  })

  it('reports cancellation during the body read as an abort, not a raw reason', async () => {
    const ctx = await harness()
    const controller = new AbortController()
    const bodyRead = Promise.withResolvers<undefined>()
    vi.stubGlobal('fetch', async (_url: string | URL, init?: RequestInit) => {
      const signal = init?.signal
      if (signal === undefined || signal === null) throw new Error('expected a discovery signal')
      return new Response(new ReadableStream<Uint8Array>({
        pull(stream) {
          bodyRead.resolve(undefined)
          return new Promise<void>((resolve) => {
            signal.addEventListener('abort', () => {
              stream.error(signal.reason)
              resolve()
            }, { once: true })
          })
        },
      }))
    })
    const probe = ctx.llm.discoverModels('llm-pi-ai', {
      baseURL: 'https://slow.example/v1',
    }, controller.signal)
    await bodyRead.promise
    controller.abort('test cancellation')

    await expect(probe).rejects.toMatchObject({ code: 'ABORTED' })
  })

  it('honors caller cancellation', async () => {
    const ctx = await harness()
    const aborted = AbortSignal.abort('test cancellation')
    await expect(ctx.llm.discoverModels('llm-pi-ai', {
      baseURL: 'http://127.0.0.1:9/v1',
    }, aborted)).rejects.toMatchObject({ code: 'ABORTED' })
  })

  it('reports an endpoint that never answers instead of hanging the probe', async () => {
    const ctx = await harness()
    // A black-holed endpoint accepts nothing: the probe must end at its own
    // deadline with the hand-entry fallback, not wait forever on the fetch.
    vi.stubGlobal('fetch', (_url: string | URL, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
      const signal = init?.signal
      if (signal === undefined || signal === null) {
        reject(new Error('expected a discovery signal'))
        return
      }
      signal.addEventListener('abort', () => { reject(signal.reason as Error) }, { once: true })
    }))
    vi.useFakeTimers()
    try {
      const probe = ctx.llm.discoverModels('llm-pi-ai', { baseURL: 'https://blackhole.example/v1' })
      const rejection = expect(probe).rejects.toMatchObject({
        code: 'DISCOVERY_FAILED',
        message: expect.stringContaining('did not answer within 15 seconds') as string,
      })
      await vi.advanceTimersByTimeAsync(15_000)
      await rejection
    } finally {
      vi.useRealTimers()
    }
  })

  it('is offered for the namespace, and refuses one it does not serve', async () => {
    const ctx = await harness()

    await expect(ctx.llm.discoverModels('llm-pi-ai', { provider: 'openai' })).resolves.not.toHaveLength(0)
    await expect(ctx.llm.discoverModels('llm-deepseek', { baseURL: 'https://api.deepseek.com' }))
      .rejects.toMatchObject({ code: 'NO_DISCOVERY' })
    await expect(ctx.llm.discoverModels('llm-pi-ai', { baseURL: '' }))
      .rejects.toMatchObject({ code: 'INVALID_DISCOVERY' })
  })

  it('withdraws the offer when the plugin unloads', async () => {
    const ctx = new Context()
    await ctx.plugin(LlmRuntime)
    const fiber = await ctx.plugin(LlmPiAi, {})
    await expect(ctx.llm.discoverModels('llm-pi-ai', { provider: 'openai' })).resolves.not.toHaveLength(0)

    await fiber.dispose()

    await expect(ctx.llm.discoverModels('llm-pi-ai', { provider: 'openai' }))
      .rejects.toMatchObject({ code: 'NO_DISCOVERY' })
  })
})

describe('probe key format', () => {
  it('reports an illegal probe key as a credential fault, not an unreachable endpoint', async () => {
    await expect(discoverModels({
      baseURL: 'https://acme.test',
      api: 'openai-completions',
      apiKey: 'sk-\u{1F600}',
    })).rejects.toMatchObject({ code: 'INVALID_CREDENTIAL' })
  })

  it('reports a blank probe key as a credential fault too', async () => {
    // The Models page omits `apiKey` entirely for a cleared field rather than
    // sending '', so this pins the contract for every other caller: a supplied
    // key is judged, and only an absent one probes unauthenticated. '' means
    // "I have a key" and is answered as the empty key it is.
    await expect(discoverModels({
      baseURL: 'https://acme.test',
      api: 'openai-completions',
      apiKey: '',
    })).rejects.toMatchObject({ code: 'INVALID_CREDENTIAL' })
  })

  it('leaves a probe with no key unauthenticated', async () => {
    // The file's other cases capture headers through a real local HTTP server
    // (`listingServer`); this one has no route or stored key to resolve, so
    // the smallest real double is a `fetch` stub, scoped to this test and
    // unstubbed by the shared `afterEach` above.
    const requests: RequestInit[] = []
    vi.stubGlobal('fetch', async (_url: string | URL, init?: RequestInit) => {
      requests.push(init ?? {})
      return new Response(JSON.stringify({ data: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    })

    await discoverModels({ baseURL: 'https://acme.test', api: 'openai-completions' })

    const headers = new Headers(requests[0]?.headers)
    expect(headers.has('authorization')).toBe(false)
  })
})

/**
 * Replies recorded from live endpoints on 2026-09-02, plus the reply
 * Anthropic's List Models reference documents. Each file keeps the reply's
 * top-level fields and entry objects verbatim; only a recorded entry list is
 * cut down to the named entries so the archive stays small.
 */
const RECORDED_LISTINGS = [
  {
    name: 'OpenRouter GET /api/v1/models',
    file: 'openrouter-2026-09-02.json',
    api: 'openai-completions',
    models: [
      {
        id: 'anthropic/claude-fable-5.1',
        name: 'Anthropic: Claude Fable 5.1',
        contextWindow: 1_000_000,
        maxTokens: 128_000,
        inputModalities: ['text', 'image'],
        tools: true,
        reasoning: true,
      },
      // The router's own aggregate route reports no completion cap.
      {
        id: 'openrouter/auto-beta',
        name: 'Auto Router (Beta)',
        contextWindow: 2_000_000,
        inputModalities: ['text', 'image', 'audio', 'video'],
        tools: true,
        reasoning: true,
      },
      {
        id: 'deepseek/deepseek-v4-flash',
        name: 'DeepSeek: DeepSeek V4 Flash 0423',
        contextWindow: 1_048_576,
        maxTokens: 384_000,
        inputModalities: ['text'],
        tools: true,
        reasoning: true,
      },
    ],
  },
  {
    name: 'the models.dev anthropic provider object',
    file: 'models-dev-anthropic-2026-09-02.json',
    api: 'openai-completions',
    models: [
      {
        id: 'claude-opus-4-7',
        name: 'Claude Opus 4.7',
        contextWindow: 1_000_000,
        maxTokens: 128_000,
        inputModalities: ['text', 'image', 'pdf'],
        tools: true,
        reasoning: true,
      },
      {
        id: 'claude-fable-5-1',
        name: 'Claude Fable 5.1',
        contextWindow: 1_000_000,
        maxTokens: 128_000,
        inputModalities: ['text', 'image', 'pdf'],
        tools: true,
        reasoning: true,
      },
      {
        id: 'claude-haiku-4-5',
        name: 'Claude Haiku 4.5 (latest)',
        contextWindow: 200_000,
        maxTokens: 64_000,
        inputModalities: ['text', 'image', 'pdf'],
        tools: true,
        reasoning: true,
      },
    ],
  },
  {
    name: 'DeepSeek GET /models',
    file: 'deepseek-2026-09-02.json',
    api: 'openai-completions',
    models: [
      { id: 'deepseek-v4-flash', name: 'deepseek-v4-flash' },
      { id: 'deepseek-v4-pro', name: 'deepseek-v4-pro' },
      { id: 'deepseek-v4-flash-vision-exp', name: 'deepseek-v4-flash-vision-exp' },
    ],
  },
  {
    name: "Anthropic's documented GET /v1/models example",
    file: 'anthropic-reference-example.json',
    api: 'anthropic-messages',
    // The reference example fills both capacities with 0, which is not a
    // usable capacity; its capabilities block still discloses the effort
    // ladder and the accepted input types.
    models: [{
      id: 'claude-opus-5',
      name: 'Claude Opus 5',
      inputModalities: ['text', 'image', 'pdf'],
      reasoning: true,
      reasoningEfforts: { high: 'high', low: 'low', max: 'max', medium: 'medium', xhigh: 'xhigh' },
    }],
  },
]

describe('recorded provider listings', () => {
  it.each(RECORDED_LISTINGS)('reads $name as recorded', async ({ file, api, models }) => {
    const body = await readFile(new URL(`./fixtures/model-listings/${file}`, import.meta.url), 'utf8')
    const server = await listingServer({ body })
    const ctx = await harness()

    await expect(ctx.llm.discoverModels('llm-pi-ai', { baseURL: server.url, api })).resolves.toMatchObject(models)
  })
})
