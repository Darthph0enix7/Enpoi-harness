// @vitest-environment jsdom
/** Adding a provider discovers and stores its models before the modal closes. */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { RemoteError } from '@deepseek-ai/dsh-client-test-runtime'
import type { LlmDiscoveredModel } from '@deepseek-ai/dsh-llm'
import type { SettingsNamespaceView } from '@deepseek-ai/dsh-api-remotes/client'
import { AddProviderModal } from '../src/client/AddProviderModal.tsx'
import { providerPreset } from '../src/client/provider-templates.ts'
import type { ModelsLlm, ModelsWire } from '../src/client/store.ts'
import { en } from '../src/client/locales.ts'
import { translateEn } from './translate.client.ts'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

/** One successful provider-sync RPC envelope around `value`. */
function syncAnswer(value: unknown) {
  return { ok: true, json: async () => ({ result: { ok: true, value } }) }
}

/** A discovery refusal as the Remote face delivers it: a real RemoteError. */
function discoveryRefused(message: string): RemoteError<'llm/model-discovery-rejected'> {
  return new RemoteError('llm/model-discovery-rejected', message, { settingsNs: 'llm-pi-ai' })
}

function wire(discoverModels: ReturnType<typeof vi.fn>, mutate: ReturnType<typeof vi.fn>): ModelsWire {
  return {
    settings: {
      // The create drafts do not read a fresh view; the describe only supplies
      // the fence, which is absent for an unregistered namespace.
      describe: vi.fn(async () => ({ ok: true as const, value: { writable: true, hasDocument: false, namespaces: [] } })),
      update: vi.fn(),
      replace: vi.fn(),
      mutate,
    },
    // eslint-disable-next-line @stylistic/max-len -- single-line credentials fixture
    credentials: { describe: vi.fn(async () => ({ ok: true as const, value: {} })), set: vi.fn(async () => ({ ok: true as const, value: undefined })), unset: vi.fn() },
    llm: {
      discoverModels,
      listConfigurableProviders: vi.fn(async () => ({ ok: true as const, value: [] })),
      listProviders: vi.fn(),
      poolStatus: vi.fn(),
      poolResetCooldown: vi.fn(),
      poolTestIdentity: vi.fn(),
    },
  } as unknown as ModelsWire
}

it('discovers and stores the new provider models before closing', async () => {
  const discovery = Promise.withResolvers<{
    ok: true
    value: Array<{ id: string; name?: string; contextWindow?: number; maxTokens?: number }>
  }>()
  const mutate = vi.fn(async () => ({ ok: true as const, value: {} }))
  const discoverModels = vi.fn<ModelsLlm['discoverModels']>(() => discovery.promise)
  const onClose = vi.fn()
  render(<AddProviderModal
    open
    taken={[]}
    protocols={['openai-completions']}
    api={wire(discoverModels, mutate)}
    t={translateEn}
    readOnly={false}
    onClose={onClose}
  />)

  fireEvent.click(screen.getByRole('button', { name: 'Empty Provider' }))
  fireEvent.change(screen.getByPlaceholderText('https://api.openai.com/v1'), { target: { value: 'https://api.example/v1' } })
  fireEvent.click(screen.getByRole('button', { name: en.create }))

  // The profile write lands first; discovery then holds the modal open with
  // its visible state until the models land.
  await waitFor(() => { expect(discoverModels).toHaveBeenCalledTimes(1) })
  expect(discoverModels).toHaveBeenCalledWith('llm-pi-ai', {
    provider: 'provider',
    baseURL: 'https://api.example/v1',
    api: 'openai-completions',
  })
  expect(screen.getByRole('button', { name: en.discovering })).toBeTruthy()
  expect(onClose).not.toHaveBeenCalled()

  discovery.resolve({
    ok: true,
    value: [
      { id: 'm-1', name: 'Model One', contextWindow: 128_000, maxTokens: 8_192 },
      { id: 'm-2' },
    ],
  })
  await waitFor(() => { expect(onClose).toHaveBeenCalledWith(true) })
  expect(mutate).toHaveBeenCalledTimes(2)
  expect(mutate).toHaveBeenLastCalledWith('llm-pi-ai', [{
    op: 'set',
    path: ['providers', 'provider', 'models'],
    value: [
      { id: 'm-1', name: 'Model One', contextWindow: 128_000, maxTokens: 8_192 },
      { id: 'm-2' },
    ],
  }], undefined)
})

it('converges the discovered list onto the provider-sync membership before closing', async () => {
  const mutate = vi.fn(async () => ({ ok: true as const, value: {} }))
  const discoverModels = vi.fn<ModelsLlm['discoverModels']>(async () => ({
    ok: true as const,
    value: [
      { id: 'kept', name: 'Kept' },
      { id: 'outdated', name: 'Outdated' },
    ],
  }))
  const fetchMock = vi.fn(async () => syncAnswer({
    route: 'provider',
    models: [
      { id: 'kept', name: 'Kept Fresh' },
      { id: 'canonical', name: 'Canonical' },
    ],
    removed: ['outdated'],
    deprecated: [],
    degraded: false,
    source: 'live',
    authority: 'catalog',
    fetchedAt: 42,
  }))
  vi.stubGlobal('fetch', fetchMock)
  const onClose = vi.fn()
  render(<AddProviderModal
    open
    taken={[]}
    protocols={['openai-completions']}
    api={wire(discoverModels, mutate)}
    t={translateEn}
    readOnly={false}
    onClose={onClose}
  />)

  fireEvent.click(screen.getByRole('button', { name: 'Empty Provider' }))
  fireEvent.change(screen.getByPlaceholderText('https://api.openai.com/v1'), { target: { value: 'https://api.example/v1' } })
  fireEvent.click(screen.getByRole('button', { name: en.create }))

  await waitFor(() => { expect(onClose).toHaveBeenCalledWith(true) })
  expect(fetchMock).toHaveBeenCalledWith('/api/providerSync.refreshRoute', expect.objectContaining({ method: 'POST' }))
  // Profile write, discovered write, then the sync's canonical membership:
  // the raw list never remains the stored one.
  expect(mutate).toHaveBeenCalledTimes(3)
  expect(mutate).toHaveBeenLastCalledWith('llm-pi-ai', [{
    op: 'set',
    path: ['providers', 'provider', 'models'],
    value: [
      { id: 'kept', name: 'Kept Fresh' },
      { id: 'canonical', name: 'Canonical' },
    ],
  }], undefined)
})

it('keeps the discovered list when the provider-sync RPC is unavailable', async () => {
  const mutate = vi.fn(async () => ({ ok: true as const, value: {} }))
  const discoverModels = vi.fn<ModelsLlm['discoverModels']>(async () => ({
    ok: true as const,
    value: [{ id: 'raw-1', name: 'Raw One' }],
  }))
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false, status: 404, json: async () => ({}) })))
  const onClose = vi.fn()
  render(<AddProviderModal
    open
    taken={[]}
    protocols={['openai-completions']}
    api={wire(discoverModels, mutate)}
    t={translateEn}
    readOnly={false}
    onClose={onClose}
  />)

  fireEvent.click(screen.getByRole('button', { name: 'Empty Provider' }))
  fireEvent.change(screen.getByPlaceholderText('https://api.openai.com/v1'), { target: { value: 'https://api.example/v1' } })
  fireEvent.click(screen.getByRole('button', { name: en.create }))

  await waitFor(() => { expect(onClose).toHaveBeenCalledWith(true) })
  // The fallback keeps the discovered write as the last stored list.
  expect(mutate).toHaveBeenCalledTimes(2)
  expect(mutate).toHaveBeenLastCalledWith('llm-pi-ai', [{
    op: 'set',
    path: ['providers', 'provider', 'models'],
    value: [{ id: 'raw-1', name: 'Raw One' }],
  }], undefined)
})

it('keeps the discovered list when the provider-sync pass degraded', async () => {
  const mutate = vi.fn(async () => ({ ok: true as const, value: {} }))
  const discoverModels = vi.fn<ModelsLlm['discoverModels']>(async () => ({
    ok: true as const,
    value: [{ id: 'raw-1' }, { id: 'raw-2' }],
  }))
  vi.stubGlobal('fetch', vi.fn(async () => syncAnswer({
    models: [{ id: 'raw-1' }],
    removed: [],
    deprecated: [],
    degraded: true,
    degradedReason: 'the models.dev catalogue is stale',
    source: 'none',
    authority: 'catalog',
    fetchedAt: 7,
  })))
  const onClose = vi.fn()
  render(<AddProviderModal
    open
    taken={[]}
    protocols={['openai-completions']}
    api={wire(discoverModels, mutate)}
    t={translateEn}
    readOnly={false}
    onClose={onClose}
  />)

  fireEvent.click(screen.getByRole('button', { name: 'Empty Provider' }))
  fireEvent.change(screen.getByPlaceholderText('https://api.openai.com/v1'), { target: { value: 'https://api.example/v1' } })
  fireEvent.click(screen.getByRole('button', { name: en.create }))

  await waitFor(() => { expect(onClose).toHaveBeenCalledWith(true) })
  // A degraded answer withholds removals: the discovered list stays whole.
  expect(mutate).toHaveBeenCalledTimes(2)
  expect(mutate).toHaveBeenLastCalledWith('llm-pi-ai', [{
    op: 'set',
    path: ['providers', 'provider', 'models'],
    value: [{ id: 'raw-1' }, { id: 'raw-2' }],
  }], undefined)
})

it('omits a stated-but-empty reasoning ladder the provider-sync fallback adopts', async () => {
  const mutate = vi.fn(async () => ({ ok: true as const, value: {} }))
  const discoverModels = vi.fn<ModelsLlm['discoverModels']>(async () => ({
    ok: true as const,
    value: [{ id: 'empty-ladder', name: 'Empty Ladder', reasoning: true, reasoningEfforts: {} }] as unknown as LlmDiscoveredModel[],
  }))
  // provider-sync is not mounted: the discovery list is the persisted answer.
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false, status: 404, json: async () => ({}) })))
  const onClose = vi.fn()
  render(<AddProviderModal
    open
    taken={[]}
    protocols={['openai-completions']}
    api={wire(discoverModels, mutate)}
    t={translateEn}
    readOnly={false}
    onClose={onClose}
  />)

  fireEvent.click(screen.getByRole('button', { name: 'Empty Provider' }))
  fireEvent.change(screen.getByPlaceholderText('https://api.openai.com/v1'), { target: { value: 'https://api.example/v1' } })
  fireEvent.click(screen.getByRole('button', { name: en.create }))

  await waitFor(() => { expect(onClose).toHaveBeenCalledWith(true) })
  expect(mutate).toHaveBeenCalledTimes(2)
  // The settings schema refuses an empty ladder, so it is omitted; the
  // endpoint's disclosed reasoning flag is not rewritten to false.
  expect(mutate).toHaveBeenLastCalledWith('llm-pi-ai', [{
    op: 'set',
    path: ['providers', 'provider', 'models'],
    value: [{ id: 'empty-ladder', name: 'Empty Ladder', reasoning: true }],
  }], undefined)
})

it('preserves a disclosed false ladder and a populated ladder with its off meaning', async () => {
  const mutate = vi.fn(async () => ({ ok: true as const, value: {} }))
  const discoverModels = vi.fn<ModelsLlm['discoverModels']>(async () => ({
    ok: true as const,
    value: [
      { id: 'plain', reasoning: false, reasoningEfforts: false },
      { id: 'ladder', reasoning: true, reasoningEfforts: { low: 'low', high: 'high', off: '' } },
    ] as unknown as LlmDiscoveredModel[],
  }))
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false, status: 404, json: async () => ({}) })))
  const onClose = vi.fn()
  render(<AddProviderModal
    open
    taken={[]}
    protocols={['openai-completions']}
    api={wire(discoverModels, mutate)}
    t={translateEn}
    readOnly={false}
    onClose={onClose}
  />)

  fireEvent.click(screen.getByRole('button', { name: 'Empty Provider' }))
  fireEvent.change(screen.getByPlaceholderText('https://api.openai.com/v1'), { target: { value: 'https://api.example/v1' } })
  fireEvent.click(screen.getByRole('button', { name: en.create }))

  await waitFor(() => { expect(onClose).toHaveBeenCalledWith(true) })
  expect(mutate).toHaveBeenCalledTimes(2)
  // `false` is an explicit disable; `off` carries no dispatch value, so the
  // discovery spelling of an empty string becomes the schema's `null`.
  expect(mutate).toHaveBeenLastCalledWith('llm-pi-ai', [{
    op: 'set',
    path: ['providers', 'provider', 'models'],
    value: [
      { id: 'plain', reasoning: false, reasoningEfforts: false },
      { id: 'ladder', reasoning: true, reasoningEfforts: { off: null, low: 'low', high: 'high' } },
    ],
  }], undefined)
})

it('keeps an empty ladder out of the route when the provider-sync pass degraded', async () => {
  const mutate = vi.fn(async () => ({ ok: true as const, value: {} }))
  const discoverModels = vi.fn<ModelsLlm['discoverModels']>(async () => ({
    ok: true as const,
    value: [{ id: 'raw-1', reasoning: true, reasoningEfforts: {} }] as unknown as LlmDiscoveredModel[],
  }))
  vi.stubGlobal('fetch', vi.fn(async () => syncAnswer({
    models: [{ id: 'raw-1', reasoning: true, reasoningEfforts: {} }],
    removed: [],
    deprecated: [],
    degraded: true,
    degradedReason: 'the models.dev catalogue is stale',
    source: 'none',
    authority: 'catalog',
    fetchedAt: 7,
  })))
  const onClose = vi.fn()
  render(<AddProviderModal
    open
    taken={[]}
    protocols={['openai-completions']}
    api={wire(discoverModels, mutate)}
    t={translateEn}
    readOnly={false}
    onClose={onClose}
  />)

  fireEvent.click(screen.getByRole('button', { name: 'Empty Provider' }))
  fireEvent.change(screen.getByPlaceholderText('https://api.openai.com/v1'), { target: { value: 'https://api.example/v1' } })
  fireEvent.click(screen.getByRole('button', { name: en.create }))

  await waitFor(() => { expect(onClose).toHaveBeenCalledWith(true) })
  // A degraded answer withholds convergence, leaving the normalized discovery
  // list; the invalid empty dictionary never reaches the settings write.
  expect(mutate).toHaveBeenCalledTimes(2)
  expect(mutate).toHaveBeenLastCalledWith('llm-pi-ai', [{
    op: 'set',
    path: ['providers', 'provider', 'models'],
    value: [{ id: 'raw-1', reasoning: true }],
  }], undefined)
})

it('closes with the discovered list when the convergence write rejects', async () => {
  const mutate = vi.fn()
    .mockResolvedValueOnce({ ok: true as const, value: {} })
    .mockResolvedValueOnce({ ok: true as const, value: {} })
    .mockRejectedValue(new Error('transport down'))
  const discoverModels = vi.fn<ModelsLlm['discoverModels']>(async () => ({
    ok: true as const,
    value: [{ id: 'raw-1' }],
  }))
  vi.stubGlobal('fetch', vi.fn(async () => syncAnswer({
    models: [{ id: 'canonical' }],
    removed: ['raw-1'],
    deprecated: [],
    degraded: false,
    source: 'live',
    authority: 'catalog',
    fetchedAt: 9,
  })))
  const onClose = vi.fn()
  render(<AddProviderModal
    open
    taken={[]}
    protocols={['openai-completions']}
    api={wire(discoverModels, mutate)}
    t={translateEn}
    readOnly={false}
    onClose={onClose}
  />)

  fireEvent.click(screen.getByRole('button', { name: 'Empty Provider' }))
  fireEvent.change(screen.getByPlaceholderText('https://api.openai.com/v1'), { target: { value: 'https://api.example/v1' } })
  fireEvent.click(screen.getByRole('button', { name: en.create }))

  // A rejected convergence write is swallowed: the route keeps the discovered
  // list and the add still closes successfully.
  await waitFor(() => { expect(onClose).toHaveBeenCalledWith(true) })
  expect(mutate).toHaveBeenCalledTimes(3)
})

it('adopts every capability field a discovery discloses onto the stored route', async () => {
  const mutate = vi.fn(async () => ({ ok: true as const, value: {} }))
  const discoverModels = vi.fn<ModelsLlm['discoverModels']>(async () => ({
    ok: true as const,
    value: [
      {
        id: 'rich',
        name: 'Rich',
        contextWindow: 4_000,
        maxTokens: 500,
        inputModalities: ['text', 'image'],
        reasoning: true,
        reasoningEfforts: { high: 'high' },
        supported_parameters: ['tools', 'reasoning'],
        tools: true,
        cost: { input: 1, output: 2 },
        gated: true,
        gateReason: 'sign-in required',
        isFree: false,
      },
      { id: 'silent-gate', gated: true },
      { id: 'bare', inputModalities: [] },
    ] as unknown as LlmDiscoveredModel[],
  }))
  const onClose = vi.fn()
  render(<AddProviderModal
    open
    taken={[]}
    protocols={['openai-completions']}
    api={wire(discoverModels, mutate)}
    t={translateEn}
    readOnly={false}
    onClose={onClose}
  />)

  fireEvent.click(screen.getByRole('button', { name: 'Empty Provider' }))
  fireEvent.change(screen.getByPlaceholderText('https://api.openai.com/v1'), { target: { value: 'https://api.example/v1' } })
  fireEvent.click(screen.getByRole('button', { name: en.create }))

  await waitFor(() => { expect(onClose).toHaveBeenCalledWith(true) })
  expect(mutate).toHaveBeenLastCalledWith('llm-pi-ai', [{
    op: 'set',
    path: ['providers', 'provider', 'models'],
    value: [
      {
        id: 'rich',
        name: 'Rich',
        contextWindow: 4_000,
        maxTokens: 500,
        input: ['text', 'image'],
        reasoning: true,
        reasoningEfforts: { high: 'high' },
        supported_parameters: ['tools', 'reasoning'],
        tools: true,
        cost: { input: 1, output: 2 },
        gated: true,
        gateReason: 'sign-in required',
        isFree: false,
      },
      // A gate without a reason is still a gate.
      { id: 'silent-gate', gated: true },
      // An empty modality list states no answer.
      { id: 'bare' },
    ],
  }], undefined)
})

it('closes with the provider created when discovery is refused', async () => {
  const mutate = vi.fn(async () => ({ ok: true as const, value: {} }))
  const discoverModels = vi.fn<ModelsLlm['discoverModels']>(async () => ({ ok: false as const, error: discoveryRefused('no endpoint') }))
  const onClose = vi.fn()
  render(<AddProviderModal
    open
    taken={[]}
    protocols={['openai-completions']}
    api={wire(discoverModels, mutate)}
    t={translateEn}
    readOnly={false}
    onClose={onClose}
  />)

  fireEvent.click(screen.getByRole('button', { name: 'Empty Provider' }))
  fireEvent.change(screen.getByPlaceholderText('https://api.openai.com/v1'), { target: { value: 'https://api.example/v1' } })
  fireEvent.click(screen.getByRole('button', { name: en.create }))

  await waitFor(() => { expect(onClose).toHaveBeenCalledWith(true) })
  // Only the profile write happened; the route stays created without models.
  expect(mutate).toHaveBeenCalledTimes(1)
})

it('closes with the provider created when discovery rejects', async () => {
  const mutate = vi.fn(async () => ({ ok: true as const, value: {} }))
  const discoverModels = vi.fn<ModelsLlm['discoverModels']>(async () => { throw new Error('transport down') })
  const onClose = vi.fn()
  render(<AddProviderModal
    open
    taken={[]}
    protocols={['openai-completions']}
    api={wire(discoverModels, mutate)}
    t={translateEn}
    readOnly={false}
    onClose={onClose}
  />)

  fireEvent.click(screen.getByRole('button', { name: 'Empty Provider' }))
  fireEvent.change(screen.getByPlaceholderText('https://api.openai.com/v1'), { target: { value: 'https://api.example/v1' } })
  fireEvent.click(screen.getByRole('button', { name: en.create }))

  await waitFor(() => { expect(onClose).toHaveBeenCalledWith(true) })
  expect(mutate).toHaveBeenCalledTimes(1)
})

it('offers /models discovery and the manual list when a config-only route resolves no models', async () => {
  const mutate = vi.fn(async () => ({ ok: true as const, value: {} }))
  const discoverModels = vi.fn<ModelsLlm['discoverModels']>(async () => ({ ok: false as const, error: discoveryRefused('no endpoint') }))
  const onClose = vi.fn()
  render(<AddProviderModal
    open
    taken={[]}
    protocols={['openai-completions']}
    api={{
      ...wire(discoverModels, mutate),
      llm: {
        discoverModels,
        listConfigurableProviders: vi.fn(async () => ({
          ok: true as const,
          value: [{ provider: 'opencode', displayName: 'OpenCode Zen', settingsNs: 'llm-pi-ai', settingsPath: ['providers', 'opencode'], declared: true }],
        })),
        listProviders: vi.fn(),
        poolStatus: vi.fn(),
        poolResetCooldown: vi.fn(),
        poolTestIdentity: vi.fn(),
      },
    } as unknown as ModelsWire}
    t={translateEn}
    readOnly={false}
    onClose={onClose}
  />)

  fireEvent.click(screen.getAllByText('OpenCode Zen')[0]!)
  fireEvent.click(screen.getByRole('button', { name: en.create }))

  await waitFor(() => { expect(document.querySelector('[data-add-recovery]')).not.toBeNull() })
  expect(onClose).not.toHaveBeenCalled()
  // Manual list: save writes the ids onto the route and closes.
  const save = screen.getByRole('button', { name: en.addSaveModels })
  expect((save as HTMLButtonElement).disabled).toBe(true)
  fireEvent.change(screen.getByPlaceholderText(en.addModelsHint), { target: { value: 'zen-1\nzen-2' } })
  expect(screen.getByRole<HTMLButtonElement>('button', { name: en.addSaveModels }).disabled).toBe(false)
  fireEvent.click(screen.getByRole('button', { name: en.addSaveModels }))
  await waitFor(() => { expect(onClose).toHaveBeenCalledWith(true) })
  const last = mutate.mock.calls.at(-1) as unknown as [
    string,
    Array<{ op: string; path: string[]; value: { models?: unknown } }>,
    unknown,
  ] | undefined
  expect(last?.[0]).toBe('llm-pi-ai')
  expect(last?.[1]).toEqual([{
    op: 'set',
    path: ['providers', 'opencode'],
    value: expect.objectContaining({ models: [{ id: 'zen-1' }, { id: 'zen-2' }] }),
  }])
})

it('stores the plan lock and drops listed models the plan does not cover', async () => {
  const mutate = vi.fn(async () => ({ ok: true as const, value: {} }))
  const discoverModels = vi.fn<ModelsLlm['discoverModels']>(async () => ({
    ok: true as const,
    value: [{ id: 'zai/glm-5.3' }, { id: 'openai/not-in-plan' }],
  }))
  const onClose = vi.fn()
  render(<AddProviderModal
    open
    taken={[]}
    protocols={['openai-completions']}
    api={wire(discoverModels, mutate)}
    t={translateEn}
    readOnly={false}
    onClose={onClose}
  />)

  fireEvent.click(screen.getAllByText('Vercel Token Pass')[0]!)
  fireEvent.click(screen.getByRole('button', { name: en.create }))
  await waitFor(() => { expect(onClose).toHaveBeenCalledWith(true) })

  const writes = (mutate.mock.calls as unknown as Array<[string, Array<{ path: string[]; value: unknown }>]>)
    .flatMap(call => call[1])
  expect(writes[0]?.path).toEqual(['providers', 'vercel-token-pass'])
  expect(writes[0]?.value).toMatchObject({
    compat: { vercelGatewayRouting: { only: ['token-pass'] } },
    includeModels: expect.arrayContaining(['zai/glm-5.3']),
  })
  const models = writes.find(write => write.path.at(-1) === 'models')?.value as Array<{ id: string }>
  expect(models.map(model => model.id)).toEqual(['zai/glm-5.3'])
})

it('retries /models from the recovery panel and rewrites the full profile', async () => {
  const mutate = vi.fn(async () => ({ ok: true as const, value: {} }))
  const discoverModels = vi.fn<ModelsLlm['discoverModels']>()
    .mockResolvedValueOnce({ ok: false as const, error: discoveryRefused('no endpoint') })
    .mockResolvedValueOnce({ ok: true as const, value: [{ id: 'zen-1', name: 'Zen One' }] })
  const onClose = vi.fn()
  render(<AddProviderModal
    open
    taken={[]}
    protocols={['openai-completions']}
    api={{
      ...wire(discoverModels, mutate),
      llm: {
        discoverModels,
        listConfigurableProviders: vi.fn(async () => ({
          ok: true as const,
          value: [{ provider: 'opencode', displayName: 'OpenCode Zen', settingsNs: 'llm-pi-ai', settingsPath: ['providers', 'opencode'], declared: true }],
        })),
        listProviders: vi.fn(),
        poolStatus: vi.fn(),
        poolResetCooldown: vi.fn(),
        poolTestIdentity: vi.fn(),
      },
    } as unknown as ModelsWire}
    t={translateEn}
    readOnly={false}
    onClose={onClose}
  />)

  fireEvent.click(screen.getAllByText('OpenCode Zen')[0]!)
  fireEvent.click(screen.getByRole('button', { name: en.create }))
  await waitFor(() => { expect(document.querySelector('[data-add-recovery]')).not.toBeNull() })
  fireEvent.click(screen.getByRole('button', { name: en.addDiscoverRetry }))
  await waitFor(() => { expect(onClose).toHaveBeenCalledWith(true) })
  const last = mutate.mock.calls.at(-1) as unknown as [
    string,
    Array<{ op: string; path: string[]; value: { models?: unknown } }>,
    unknown,
  ] | undefined
  expect(last?.[1]).toEqual([{
    op: 'set',
    path: ['providers', 'opencode'],
    value: expect.objectContaining({ models: [{ id: 'zen-1', name: 'Zen One' }] }),
  }])
})

it('keeps a repairable recovery panel when the profile write itself names missing models', async () => {
  const mutate = vi.fn(async () => ({
    ok: false as const,
    error: { code: 'settings/invalid', message: 'llm-pi-ai: provider "opencode" resolves no models; the installed catalog does not describe this route' },
  }))
  const discoverModels = vi.fn<ModelsLlm['discoverModels']>()
  const onClose = vi.fn()
  render(<AddProviderModal
    open
    taken={[]}
    protocols={['openai-completions']}
    api={wire(discoverModels, mutate)}
    t={translateEn}
    readOnly={false}
    onClose={onClose}
  />)

  fireEvent.click(screen.getAllByText('OpenCode Zen')[0]!)
  fireEvent.click(screen.getByRole('button', { name: en.create }))

  await waitFor(() => { expect(document.querySelector('[data-add-recovery]')).not.toBeNull() })
  expect(onClose).not.toHaveBeenCalled()
  expect(discoverModels).not.toHaveBeenCalled()
})

it('closes without recovery when the installed catalog describes the route', async () => {
  const mutate = vi.fn(async () => ({ ok: true as const, value: {} }))
  const discoverModels = vi.fn<ModelsLlm['discoverModels']>(async () => ({ ok: true as const, value: [] }))
  const onClose = vi.fn()
  render(<AddProviderModal
    open
    taken={[]}
    protocols={['openai-completions']}
    api={{
      ...wire(discoverModels, mutate),
      llm: {
        discoverModels,
        listConfigurableProviders: vi.fn(async () => ({
          ok: true as const,
          value: [{ provider: 'opencode', displayName: 'OpenCode Zen', settingsNs: 'llm-pi-ai', settingsPath: ['providers', 'opencode'], declared: false }],
        })),
        listProviders: vi.fn(),
        poolStatus: vi.fn(),
        poolResetCooldown: vi.fn(),
        poolTestIdentity: vi.fn(),
      },
    } as unknown as ModelsWire}
    t={translateEn}
    readOnly={false}
    onClose={onClose}
  />)

  fireEvent.click(screen.getAllByText('OpenCode Zen')[0]!)
  fireEvent.click(screen.getByRole('button', { name: en.create }))
  await waitFor(() => { expect(onClose).toHaveBeenCalledWith(true) })
  expect(document.querySelector('[data-add-recovery]')).toBeNull()
})

it('names a required key plainly, and does not ask a keyless preset for one', () => {
  const mutate = vi.fn(async () => ({ ok: true as const, value: {} }))
  const discoverModels = vi.fn<ModelsLlm['discoverModels']>()
  render(<AddProviderModal
    open
    taken={[]}
    protocols={['openai-completions']}
    api={wire(discoverModels, mutate)}
    t={translateEn}
    readOnly={false}
    onClose={vi.fn()}
  />)

  fireEvent.click(screen.getAllByText('OpenCode Zen')[0]!)
  expect(screen.getByText(en.addNeedsKeyHint)).toBeTruthy()
  fireEvent.change(screen.getByPlaceholderText('Env ref: OPENCODE_API_KEY'), { target: { value: 'sk-test' } })
  expect(screen.queryByText(en.addNeedsKeyHint)).toBeNull()

  // A keyless preset serves anonymously: no key note is shown.
  fireEvent.click(screen.getByRole('button', { name: 'Back' }))
  fireEvent.click(screen.getAllByText('Kilo Gateway')[0]!)
  expect(screen.queryByText(en.addNeedsKeyHint)).toBeNull()
})

it('keeps the recovery panel usable when the retrying write rejects', async () => {
  const mutate = vi.fn()
    .mockResolvedValueOnce({
      ok: false as const,
      error: { code: 'settings/rejected', message: 'llm-pi-ai: provider "opencode" resolves no models; the installed catalog does not describe this route' },
    })
    .mockRejectedValue(new Error('transport down'))
  const discoverModels = vi.fn<ModelsLlm['discoverModels']>(async () => ({ ok: true as const, value: [{ id: 'zen-1', name: 'Zen One' }] }))
  const onClose = vi.fn()
  render(<AddProviderModal
    open
    taken={[]}
    protocols={['openai-completions']}
    api={wire(discoverModels, mutate)}
    t={translateEn}
    readOnly={false}
    onClose={onClose}
  />)

  fireEvent.click(screen.getAllByText('OpenCode Zen')[0]!)
  fireEvent.click(screen.getByRole('button', { name: en.create }))
  await waitFor(() => { expect(document.querySelector('[data-add-recovery]')).not.toBeNull() })

  // The retry's profile write rejects: the panel reports it and re-enables.
  fireEvent.click(screen.getByRole('button', { name: en.addDiscoverRetry }))
  await waitFor(() => { expect(screen.getByText('transport down')).toBeTruthy() })
  expect(screen.getByRole<HTMLButtonElement>('button', { name: en.addDiscoverRetry }).disabled).toBe(false)

  // A retry that reports no models keeps the panel open with that message.
  discoverModels.mockResolvedValueOnce({ ok: false as const, error: discoveryRefused('no endpoint') })
  fireEvent.click(screen.getByRole('button', { name: en.addDiscoverRetry }))
  await waitFor(() => { expect(screen.getByText('no endpoint')).toBeTruthy() })
  expect(screen.getByRole<HTMLButtonElement>('button', { name: en.addDiscoverRetry }).disabled).toBe(false)

  // The manual save rejects the same way, without freezing the modal.
  fireEvent.change(screen.getByPlaceholderText(en.addModelsHint), { target: { value: 'zen-2' } })
  fireEvent.click(screen.getByRole('button', { name: en.addSaveModels }))
  await waitFor(() => { expect(screen.getByRole<HTMLButtonElement>('button', { name: en.addSaveModels }).disabled).toBe(false) })
  expect(onClose).not.toHaveBeenCalled()
})

it('keeps the recovery panel when the route still carries a catalog diagnostic', async () => {
  const mutate = vi.fn(async () => ({ ok: true as const, value: {} }))
  const discoverModels = vi.fn<ModelsLlm['discoverModels']>(async () => ({ ok: false as const, error: discoveryRefused('no endpoint') }))
  const onClose = vi.fn()
  render(<AddProviderModal
    open
    taken={[]}
    protocols={['openai-completions']}
    api={{
      ...wire(discoverModels, mutate),
      llm: {
        discoverModels,
        listConfigurableProviders: vi.fn(async () => ({
          ok: true as const,
          value: [{
            provider: 'opencode',
            displayName: 'OpenCode Zen',
            settingsNs: 'llm-pi-ai',
            settingsPath: ['providers', 'opencode'],
            declared: false,
            error: 'llm-pi-ai: provider "opencode" resolves no models; the installed catalog does not describe this route',
          }],
        })),
        listProviders: vi.fn(),
        poolStatus: vi.fn(),
        poolResetCooldown: vi.fn(),
        poolTestIdentity: vi.fn(),
      },
    } as unknown as ModelsWire}
    t={translateEn}
    readOnly={false}
    onClose={onClose}
  />)

  fireEvent.click(screen.getAllByText('OpenCode Zen')[0]!)
  fireEvent.click(screen.getByRole('button', { name: en.create }))
  await waitFor(() => { expect(document.querySelector('[data-add-recovery]')).not.toBeNull() })
  expect(onClose).not.toHaveBeenCalled()
})

it('hides an operator-hidden preset from the picker while its configured route still resolves', () => {
  const mutate = vi.fn(async () => ({ ok: true as const, value: {} }))
  const discoverModels = vi.fn<ModelsLlm['discoverModels']>()
  render(<AddProviderModal
    open
    taken={['anthropic']}
    protocols={['openai-completions']}
    overrides={{ anthropic: { hidden: true } }}
    api={wire(discoverModels, mutate)}
    t={translateEn}
    readOnly={false}
    onClose={vi.fn()}
  />)

  // Absent from the grouped listing...
  expect(screen.queryByText('Anthropic')).toBeNull()
  // ...and from search results.
  fireEvent.change(screen.getByPlaceholderText(/Search \d+ providers/), { target: { value: 'anthropic' } })
  expect(screen.queryByText('Anthropic')).toBeNull()
  // The configured route's own preset metadata never disappears from lookups.
  expect(providerPreset('anthropic')).toBeDefined()
})

it('honors a keyless override for a preset that ships with a key reference', () => {
  const mutate = vi.fn(async () => ({ ok: true as const, value: {} }))
  const discoverModels = vi.fn<ModelsLlm['discoverModels']>()
  render(<AddProviderModal
    open
    taken={[]}
    protocols={['openai-completions']}
    overrides={{ openai: { keyless: true } }}
    api={wire(discoverModels, mutate)}
    t={translateEn}
    readOnly={false}
    onClose={vi.fn()}
  />)

  fireEvent.click(screen.getAllByText('OpenAI')[0]!)
  // The shipped row carries a key reference; the override switches the form
  // to the anonymous path.
  expect(providerPreset('openai')?.keyless).toBeUndefined()
  expect(screen.queryByText(en.addNeedsKeyHint)).toBeNull()
  expect(screen.getByPlaceholderText(en.keylessApiKeyPlaceholder)).toBeTruthy()
})

it('re-applies the create draft after a conflict and writes the fresh revision', async () => {
  const conflict = {
    ok: false as const,
    error: new RemoteError('settings/conflict', 'stale', { ns: 'llm-pi-ai', expected: 1, actual: 2 }),
  }
  const mutate = vi.fn()
    .mockResolvedValueOnce(conflict)
    .mockResolvedValue({ ok: true as const, value: {} })
  const discoverModels = vi.fn<ModelsLlm['discoverModels']>(async () => ({ ok: true as const, value: [] }))
  const onClose = vi.fn()
  const api = wire(discoverModels, mutate)
  const namespace = (revision: number): SettingsNamespaceView => ({
    ns: 'llm-pi-ai', schema: {}, value: {}, autoGenerate: true, applies: 'live', secrets: [], revision,
  })
  vi.mocked(api.settings.describe)
    .mockResolvedValueOnce({ ok: true as const, value: { writable: true, hasDocument: false, namespaces: [namespace(1)] } })
    .mockResolvedValue({ ok: true as const, value: { writable: true, hasDocument: false, namespaces: [namespace(2)] } })
  render(<AddProviderModal
    open
    taken={[]}
    protocols={['openai-completions']}
    api={api}
    t={translateEn}
    readOnly={false}
    onClose={onClose}
  />)

  fireEvent.click(screen.getByRole('button', { name: 'Empty Provider' }))
  fireEvent.change(screen.getByPlaceholderText('https://api.openai.com/v1'), { target: { value: 'https://api.example/v1' } })
  fireEvent.click(screen.getByRole('button', { name: en.create }))

  await waitFor(() => { expect(onClose).toHaveBeenCalledWith(true) })
  expect(mutate).toHaveBeenCalledTimes(2)
  // The refused attempt and the retry carry the moving revision; the draft
  // profile is rebuilt on both attempts.
  expect(mutate.mock.calls.map(call => call[2])).toEqual([1, 2])
  expect(mutate.mock.calls[0]![1]).toEqual(mutate.mock.calls[1]![1])
  expect(mutate.mock.calls[1]![1]).toEqual([{
    op: 'set',
    path: ['providers', 'provider'],
    value: {
      displayName: 'New Provider',
      api: 'openai-completions',
      baseURL: 'https://api.example/v1',
      models: [{ id: 'auto' }],
    },
  }])
})

it('keeps the add dialog open with the installed-catalog fallback warning', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false, status: 404, json: async () => ({}) } as unknown as Response)))
  const mutate = vi.fn(async () => ({ ok: true as const, value: {} }))
  const discoverModels = vi.fn<ModelsLlm['discoverModels']>(async () => ({
    ok: true as const,
    value: [
      { id: 'masked', name: 'Masked', source: 'catalog', fallbackReason: 'HTTP 401 unauthorized' },
    ],
  }))
  const onClose = vi.fn()
  render(<AddProviderModal
    open
    taken={[]}
    protocols={['openai-completions']}
    api={wire(discoverModels, mutate)}
    t={translateEn}
    readOnly={false}
    onClose={onClose}
  />)

  fireEvent.click(screen.getByRole('button', { name: 'Empty Provider' }))
  fireEvent.change(screen.getByPlaceholderText('https://api.openai.com/v1'), { target: { value: 'https://api.example/v1' } })
  fireEvent.click(screen.getByRole('button', { name: en.create }))

  await waitFor(() => {
    expect(screen.getByText(en.discoveryCatalogFallback.replace('{reason}', 'HTTP 401 unauthorized'))).toBeTruthy()
  })
  expect(onClose).not.toHaveBeenCalled()
})
