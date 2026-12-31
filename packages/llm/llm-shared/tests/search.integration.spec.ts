/**
 * Web search over the encrypted link: real relay, owner service, stick
 * service, broker, stick provider, and a fake server search provider.
 */
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import {
  LlmAdapter,
  type GenerateOptions,
  type LlmModelInfo,
  type LlmProviderInfo,
  type LlmResolvedModelInfo,
  type StreamChunk,
} from '@deepseek-ai/dsh-llm'
import WebRuntime from '../../../web/web/src/index.ts'
import {
  encodeModelSearchMessage,
  MAX_MODEL_MESSAGE_BYTES,
  MODEL_STREAM_KIND,
  parseLeaseServerMessage,
  parseModelWireMessage,
  WireLineReader,
} from '../src/protocol.ts'
import type { SharedModelBrokerOptions } from '../src/owner.ts'
import type { SharedModelStickOptions } from '../src/stick.ts'
import { toEventView } from '../../../api/stick-access/src/remote-view.ts'
import {
  makeBroker,
  makeIdentity,
  makeLlmContext,
  makeOwner,
  makeStick,
  makeStickProvider,
  sleep,
  startRelay,
  stickCardOf,
  TestScope,
  waitFor,
  waitForAsync,
  waitForRelayReady,
  waitForStickState,
  type BrokerHarness,
  type OwnerHarness,
  type StickHarness,
  type StickProviderHarness,
  type TestRelay,
} from './helpers.ts'

const PASSWORD = 'correct horse battery staple'
const SECRET_KEY = 'sk-search-secret-0123456789abcdef'
const SECRET_ADDRESS = 'https://search.provider.example/v1'

const scopes: TestScope[] = []
afterEach(async () => {
  vi.restoreAllMocks()
  for (const scope of scopes.splice(0)) await scope.close()
})

function scope(): TestScope {
  const created = new TestScope()
  scopes.push(created)
  return created
}

class KeyedAdapter extends LlmAdapter {
  readonly key = SECRET_KEY
  constructor(private readonly handler: (options: GenerateOptions) => AsyncIterable<StreamChunk>) {
    super()
  }

  override providerInfo(providerId: string): LlmProviderInfo {
    return { id: providerId, name: 'Keyed' }
  }

  override listModels(providerId: string): Promise<readonly LlmModelInfo[]> {
    return Promise.resolve([
      { provider: providerId, id: 'deepseek-chat', name: 'DeepSeek Chat', inputModalities: ['text'], tools: true },
    ])
  }

  override resolveModel(providerId: string, modelId: string): Promise<LlmResolvedModelInfo> {
    return Promise.resolve({ provider: providerId, id: modelId, name: modelId, inputModalities: ['text'], tools: true })
  }

  override stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    return this.handler(options)
  }
}

interface SearchCall {
  readonly query: string
  readonly maxResults?: number
  readonly llmProvider?: string
  readonly signal?: AbortSignal
}

interface SearchResultLike {
  readonly content?: string
  readonly sources: readonly {
    readonly url: string
    readonly title?: string
    readonly snippet?: string
    readonly summary?: string
    readonly publishedAt?: string
  }[]
  readonly truncated: boolean
}

interface Setup {
  readonly scope: TestScope
  readonly relay: TestRelay
  readonly owner: OwnerHarness
  readonly stick: StickHarness
  readonly ownerCtx: Context
  readonly stickCtx: Context
  readonly broker: BrokerHarness
  readonly stickProvider: StickProviderHarness
  readonly stickId: string
  readonly grantId: string
  readonly providerId: string
  readonly calls: SearchCall[]
  readonly ownerEvents: unknown[]
  readonly stickEvents: unknown[]
  readonly brokerEvents: unknown[]
  readonly stickProviderEvents: unknown[]
  setSearchHandler(handler: (request: SearchCall) => Promise<SearchResultLike>): void
  setSearchReady(ready: boolean): void
  search(query?: string, maxResults?: number, signal?: AbortSignal): Promise<SearchResultLike>
}

async function setup(options: {
  readonly broker?: Partial<SharedModelBrokerOptions>
  readonly stick?: Partial<SharedModelStickOptions>
  readonly withServerWeb?: boolean
  readonly withStickWeb?: boolean
} = {}): Promise<Setup> {
  const s = scope()
  const relay = await startRelay(join(s.dir, 'relay.json'))
  s.onCleanup(() => relay.close())
  const ownerCtx = await makeLlmContext(s)
  if (options.withServerWeb !== false) await ownerCtx.plugin(WebRuntime, {})
  const calls: SearchCall[] = []
  let searchHandler: (request: SearchCall) => Promise<SearchResultLike> = async () => ({
    content: 'server answer',
    sources: [{ url: 'https://example.com/a', title: 'A', snippet: 'about a' }],
    truncated: false,
  })
  let searchReady = true
  if (options.withServerWeb !== false) {
    ownerCtx.web.registerSearchProvider({
      id: 'fake-search',
      available: () => true,
      ready: async () => searchReady,
      search: async (request, signal) => {
        calls.push({
          query: request.query,
          ...request.maxResults === undefined ? {} : { maxResults: request.maxResults },
          ...request.llmProvider === undefined ? {} : { llmProvider: request.llmProvider },
          ...signal === undefined ? {} : { signal },
        })
        return await searchHandler({
          query: request.query,
          ...request.maxResults === undefined ? {} : { maxResults: request.maxResults },
          ...request.llmProvider === undefined ? {} : { llmProvider: request.llmProvider },
          ...signal === undefined ? {} : { signal },
        })
      },
    })
  }
  const adapter = new KeyedAdapter(async function* () {
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text: 'hello from owner' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: 'hello from owner' } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  })
  ownerCtx.llm.registerAdapter(['p1'], adapter)
  const ownerEvents: unknown[] = []
  const owner = makeOwner(s, relay.url, {
    emit: (event) => {
      ownerEvents.push(event)
      ownerCtx.emit('stick-access/changed', toEventView(event, id => id))
    },
  })
  const ownerIdentity = owner.pairStore.identity()
  relay.server.addOwner({
    deviceId: ownerIdentity.deviceId,
    name: ownerIdentity.name,
    ed25519Public: ownerIdentity.keys.ed25519Public,
  })
  owner.owner.start()
  await waitForRelayReady(owner.owner)
  const stickIdentity = makeIdentity('stick')
  const registered = await owner.owner.registerStick(stickCardOf(stickIdentity))
  if (registered.invite === undefined) throw new Error('registration did not return an invite')
  const stick = makeStick(s, stickIdentity, registered.invite)
  stick.stick.start()
  await waitForStickState(stick.stick, 'waiting')
  const pending = await waitFor(() => owner.owner.listPending().find(request => request.stickId === stickIdentity.deviceId), 5000, 'pending request')
  const grant = await owner.owner.approve(stickIdentity.deviceId, { linkId: pending.linkId })
  await waitForStickState(stick.stick, 'approved')
  const storePath = join(s.dir, 'model-permissions.json')
  const brokerEvents: unknown[] = []
  const broker = makeBroker(ownerCtx, owner.owner, storePath, {
    leaseTickMs: 0,
    ...options.broker,
    emit: (event) => { brokerEvents.push(event) },
  })
  await broker.broker.setSharingPassword(PASSWORD)
  const stickCtx = await makeLlmContext(s)
  if (options.withStickWeb !== false) await stickCtx.plugin(WebRuntime, {})
  const stickProviderEvents: unknown[] = []
  const stickProvider = makeStickProvider(stickCtx, stick.stick, {
    emit: (event) => { stickProviderEvents.push(event) },
    ...options.stick,
  })
  const providerId = `shared-${ownerIdentity.deviceId}`
  await waitFor(() => stickProvider.provider.provider === providerId, 5000, 'stick provider registered')
  return {
    scope: s,
    relay,
    owner,
    stick,
    ownerCtx,
    stickCtx,
    broker,
    stickProvider,
    stickId: stickIdentity.deviceId,
    grantId: grant.grantId,
    providerId,
    calls,
    ownerEvents,
    stickEvents: stick.events,
    brokerEvents,
    stickProviderEvents,
    setSearchHandler: (next) => { searchHandler = next },
    setSearchReady: (ready) => { searchReady = ready },
    search: async (query = 'hello', maxResults = 5, signal) => await stickCtx.web.search({
      query,
      maxResults,
    }, signal),
  }
}

function allFiles(dir: string): string[] {
  const files: string[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) files.push(...allFiles(path))
    else if (entry.isFile()) files.push(path)
  }
  return files
}

async function signIn(t: Setup): Promise<void> {
  const state = await t.stickProvider.provider.signIn(PASSWORD)
  expect(state.active).toBe(true)
  await waitFor(() => t.stickProvider.provider.leaseActive, 5000, 'stick lease active')
}

describe('web search over the encrypted link', () => {
  it('runs a search on the server through its own web seam while a lease is active', async () => {
    const t = await setup()
    await signIn(t)
    expect(await t.stickCtx.web.searchReady()).toBe(true)
    const result = await t.search('current news', 3)
    expect(result).toEqual({
      content: 'server answer',
      sources: [{ url: 'https://example.com/a', title: 'A', snippet: 'about a' }],
      truncated: false,
    })
    expect(t.calls).toHaveLength(1)
    expect(t.calls[0]?.query).toBe('current news')
    expect(t.calls[0]?.maxResults).toBe(3)
    expect(t.calls[0]?.llmProvider).toBeUndefined()
  })

  it('hides search without a lease and after the lease ends or access is revoked', async () => {
    const t = await setup()
    expect(await t.stickCtx.web.searchReady()).toBe(false)
    await expect(t.search('no lease')).rejects.toThrow(/not available without an active sharing lease/)
    expect(t.calls).toHaveLength(0)

    await signIn(t)
    expect(await t.stickCtx.web.searchReady()).toBe(true)
    t.stickProvider.provider.endLease('finish')
    expect(await t.stickCtx.web.searchReady()).toBe(false)
    await expect(t.search('after end')).rejects.toThrow(/not available without an active sharing lease/)

    await signIn(t)
    expect(await t.stickCtx.web.searchReady()).toBe(true)
    await t.owner.owner.revoke(t.grantId)
    await waitFor(() => !t.stickProvider.provider.searchReady, 5000, 'search hidden after revoke')
    expect(await t.stickCtx.web.searchReady()).toBe(false)
  })

  it('refuses a search for another run', async () => {
    const t = await setup()
    await signIn(t)
    const stream = t.stick.stick.openApproved(MODEL_STREAM_KIND, { v: 1, requestId: 'other-run', op: 'search' })
    await stream.send(encodeModelSearchMessage({ query: 'hello', runId: 'another-run' }))
    stream.end()
    const reader = new WireLineReader(stream, MAX_MODEL_MESSAGE_BYTES)
    const line = await reader.nextLine()
    reader.release()
    const message = parseModelWireMessage(line ?? '')
    expect(message.type).toBe('error')
    if (message.type === 'error') {
      expect(message.failure.code).toBe('LEASE_ENDED')
      expect(message.failure.message).toBe('sharing lease ended')
    }
    expect(t.calls).toHaveLength(0)
    stream.cancel('done')
  })

  it('cancels a running search when the lease ends and when the stick aborts', async () => {
    const t = await setup()
    await signIn(t)
    let providerSignal: AbortSignal | undefined
    t.setSearchHandler(async (request) => {
      providerSignal = request.signal
      await new Promise<void>((_resolve, reject) => {
        if (request.signal?.aborted === true) { reject(new Error('aborted')); return }
        request.signal?.addEventListener('abort', () => { reject(new Error('aborted')) }, { once: true })
      })
      return { sources: [], truncated: false }
    })
    const first = t.search('slow')
    await waitFor(() => t.calls.length === 1, 5000, 'provider called')
    t.stickProvider.provider.endLease('finish')
    await expect(first).rejects.toThrow(/sharing ended|link was lost/)
    await waitFor(() => providerSignal?.aborted === true, 2000, 'provider aborted on lease end')

    await signIn(t)
    providerSignal = undefined
    const controller = new AbortController()
    const second = t.search('slow again', 5, controller.signal)
    await waitFor(() => t.calls.length === 2, 5000, 'provider called again')
    controller.abort()
    await expect(second).rejects.toThrow(/aborted|link was lost/)
    await waitFor(() => providerSignal?.aborted === true, 2000, 'provider aborted on stick abort')
  })

  it('times out a search that ignores cancellation', async () => {
    const t = await setup({ broker: { searchTimeoutMs: 100 } })
    await signIn(t)
    t.setSearchHandler(async () => await new Promise(() => { /* never resolves */ }))
    await expect(t.search('slow')).rejects.toThrow(/search timed out/)
  })

  it('cancels a running search when the link drops', async () => {
    const t = await setup()
    await signIn(t)
    let providerSignal: AbortSignal | undefined
    t.setSearchHandler(async (request) => {
      providerSignal = request.signal
      await new Promise<void>((_resolve, reject) => {
        if (request.signal?.aborted === true) { reject(new Error('aborted')); return }
        request.signal?.addEventListener('abort', () => { reject(new Error('aborted')) }, { once: true })
      })
      return { sources: [], truncated: false }
    })
    const pending = t.search('slow')
    await waitFor(() => t.calls.length === 1, 5000, 'provider called')
    t.stick.stick.link?.close('cut')
    await expect(pending).rejects.toThrow(/sharing ended|link was lost/)
    await waitFor(() => providerSignal?.aborted === true, 2000, 'provider aborted on link drop')
  })

  it('enforces per-stick concurrency and rate limits', async () => {
    const t = await setup({ broker: { maxSearchRunningPerStick: 1, maxSearchesPerMinute: 1, searchRateWindowMs: 60_000 } })
    await signIn(t)
    let release: (() => void) | undefined
    const gate = new Promise<void>((resolve) => { release = resolve })
    t.setSearchHandler(async () => {
      await gate
      return { sources: [], truncated: false }
    })
    const first = t.search('one')
    await waitFor(() => t.calls.length === 1, 5000, 'first search running')
    await expect(t.search('two')).rejects.toThrow(/search limit reached/)
    release?.()
    await first
    await expect(t.search('three')).rejects.toThrow(/search limit reached/)
    expect(t.calls).toHaveLength(1)
  })

  it('turns search readiness on and off with the lease and the server search state', async () => {
    const t = await setup({ stick: { leaseRefreshMs: 0 } })
    expect(await t.stickCtx.web.searchReady()).toBe(false)
    await signIn(t)
    expect(await t.stickCtx.web.searchReady()).toBe(true)
    t.setSearchReady(false)
    await t.stickProvider.provider.refreshSharing()
    expect(await t.stickCtx.web.searchReady()).toBe(false)
    t.setSearchReady(true)
    await t.stickProvider.provider.refreshSharing()
    expect(await t.stickCtx.web.searchReady()).toBe(true)
    t.stickProvider.provider.endLease('finish')
    expect(await t.stickCtx.web.searchReady()).toBe(false)
  })

  it('keeps models working and search hidden with an older peer that omits the field', async () => {
    const t = await setup({ stick: { leaseRefreshMs: 0 } })
    const internals = t.stickProvider.provider as unknown as {
      leaseRequest(message: { readonly type: string }): Promise<unknown>
    }
    const original = internals.leaseRequest.bind(t.stickProvider.provider)
    internals.leaseRequest = async (message) => {
      if (message.type === 'lease-capabilities') {
        return { type: 'lease-error', code: 'invalid-request', message: 'unknown lease message type lease-capabilities' }
      }
      const response = await original(message) as Record<string, unknown>
      if (response.type === 'lease-state' && typeof response.state === 'object' && response.state !== null) {
        const { search: _search, ...state } = response.state as Record<string, unknown>
        return { ...response, state }
      }
      if (response.type === 'lease-granted') {
        const { search: _search, ...rest } = response
        return rest
      }
      return response
    }
    const state = await t.stickProvider.provider.signIn(PASSWORD)
    expect(state.active).toBe(true)
    expect(t.stickProvider.provider.searchReady).toBe(false)
    expect(await t.stickCtx.web.searchReady()).toBe(false)
    const chunks: StreamChunk[] = []
    for await (const chunk of t.stickCtx.llm.stream({
      provider: t.providerId,
      model: 'deepseek-chat',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }],
    })) chunks.push(chunk)
    expect(chunks.some(chunk => chunk.type === 'text-delta' && chunk.text === 'hello from owner')).toBe(true)
  })

  it('omits the search field for a stick that never announces capabilities', async () => {
    const t = await setup()
    const oldIdentity = makeIdentity('old-stick')
    const registered = await t.owner.owner.registerStick(stickCardOf(oldIdentity))
    if (registered.invite === undefined) throw new Error('registration did not return an invite')
    const oldStick = makeStick(t.scope, oldIdentity, registered.invite)
    oldStick.stick.start()
    await waitForStickState(oldStick.stick, 'waiting')
    const pending = await waitFor(() => t.owner.owner.listPending().find(request => request.stickId === oldIdentity.deviceId), 5000, 'old stick pending')
    await t.owner.owner.approve(oldIdentity.deviceId, { linkId: pending.linkId })
    await waitForStickState(oldStick.stick, 'approved')
    const stream = oldStick.stick.openApproved(MODEL_STREAM_KIND, { v: 1, requestId: 'old-stick', op: 'lease' })
    await stream.send(new Uint8Array(Buffer.from(`${JSON.stringify({ type: 'lease-status' })}\n`, 'utf8')))
    stream.end()
    const reader = new WireLineReader(stream, MAX_MODEL_MESSAGE_BYTES)
    const line = await reader.nextLine()
    reader.release()
    const message = parseLeaseServerMessage(line ?? '')
    expect(message.type).toBe('lease-state')
    if (message.type === 'lease-state') {
      expect('search' in message.state).toBe(false)
    }
    stream.cancel('done')
  })

  it('never leaks the provider key or internals in results, errors, files, or logs', async () => {
    const t = await setup()
    await signIn(t)
    const warn = vi.spyOn(t.ownerCtx.logger, 'warn')
    t.setSearchHandler(async () => {
      throw new Error(`provider failed at ${SECRET_ADDRESS} with key ${SECRET_KEY}`)
    })
    await expect(t.search('secret')).rejects.toThrow(/search failed/)
    try {
      await t.search('secret')
    } catch (error) {
      const text = error instanceof Error ? error.message : String(error)
      expect(text).not.toContain(SECRET_KEY)
      expect(text).not.toContain(SECRET_ADDRESS)
      expect(text).not.toContain('search.provider.example')
    }
    t.setSearchHandler(async () => ({
      content: `answer ${SECRET_KEY}`,
      sources: [
        { url: 'javascript:alert(1)', title: 'bad' },
        { url: 'https://example.com/ok', title: 'x'.repeat(5000), snippet: 's'.repeat(10000) },
      ],
      truncated: false,
    }))
    const result = await t.search('sanitize')
    expect(result.sources).toHaveLength(1)
    expect(result.sources[0]?.url).toBe('https://example.com/ok')
    expect(result.sources[0]?.title?.length).toBeLessThanOrEqual(1024)
    expect(result.sources[0]?.snippet?.length).toBeLessThanOrEqual(4096)
    const files = allFiles(t.scope.dir).map(path => readFileSync(path, 'utf8')).join('\n')
    const logs = JSON.stringify({
      relay: t.relay.logs,
      owner: t.owner.logs,
      stick: t.stick.logs,
      ownerEvents: t.ownerEvents,
      stickEvents: t.stickEvents,
      brokerEvents: t.brokerEvents,
      stickProviderEvents: t.stickProviderEvents,
      warn: warn.mock.calls,
    })
    for (const haystack of [files, logs]) {
      expect(haystack).not.toContain(SECRET_KEY)
      expect(haystack).not.toContain(SECRET_ADDRESS)
    }
  })

  it('hides search when the server web seam has no search provider', async () => {
    const t = await setup({ withServerWeb: false })
    await t.ownerCtx.plugin(WebRuntime, {})
    await signIn(t)
    expect(t.stickProvider.provider.searchReady).toBe(false)
    expect(await t.stickCtx.web.searchReady()).toBe(false)
  })

  it('keeps model sharing working when the server has no web service', async () => {
    const t = await setup({ withServerWeb: false })
    await signIn(t)
    expect(t.stickProvider.provider.searchReady).toBe(false)
    expect(await t.stickCtx.web.searchReady()).toBe(false)
    const chunks: StreamChunk[] = []
    for await (const chunk of t.stickCtx.llm.stream({
      provider: t.providerId,
      model: 'deepseek-chat',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }],
    })) chunks.push(chunk)
    expect(chunks.some(chunk => chunk.type === 'text-delta' && chunk.text === 'hello from owner')).toBe(true)
  })

  it('keeps model sharing working when the stick has no web service and registers later', async () => {
    const t = await setup({ withStickWeb: false })
    await signIn(t)
    expect(t.stickProvider.provider.searchReady).toBe(true)
    await t.stickCtx.plugin(WebRuntime, {})
    await waitForAsync(async () => await t.stickCtx.web.searchReady(), 5000, 'search provider registered after web mount')
    const result = await t.stickCtx.web.search({ query: 'late web', maxResults: 2 })
    expect(result.sources[0]?.url).toBe('https://example.com/a')
    t.stickProvider.provider.dispose()
    await sleep(50)
    expect(t.stickCtx.web.listProviders().search).toEqual([])
  })
})
