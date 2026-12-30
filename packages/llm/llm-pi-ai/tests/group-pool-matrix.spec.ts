import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import LlmRuntime, { createUserMessage, type GenerateOptions, type ResolvedModelChain, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { PiAiAdapter } from '@deepseek-ai/dsh-llm-pi-ai'
import { resolveProfiles } from '../src/config.ts'
import { PoolEngine } from '../src/pool.ts'
import { memoryAuth } from './auth-double.ts'
import { createFakeOpenAI, type FakeOpenAIHandle } from '../../../support/fake-openai/src/index.ts'

let stateDir: string
const engines: PoolEngine[] = []
const fakes: FakeOpenAIHandle[] = []

beforeEach(async () => {
  stateDir = await mkdtemp(join(tmpdir(), 'group-pool-matrix-'))
  engines.length = 0
  fakes.length = 0
})

afterEach(async () => {
  await Promise.all(engines.map(engine => engine.flush().catch(() => {})))
  await Promise.all(fakes.map(fake => fake.close().catch(() => {})))
  await rm(stateDir, { recursive: true, force: true }).catch(() => {})
  vi.restoreAllMocks()
})

interface KeySpec {
  id: string
  token: string
  priority?: number
  ref?: string
}

async function fakeOf(keys: KeySpec[]): Promise<FakeOpenAIHandle> {
  const fake = await createFakeOpenAI({
    keys: keys.map(key => ({ id: key.id, key: key.token })),
  })
  fakes.push(fake)
  return fake
}

interface ProviderSpec {
  fake: FakeOpenAIHandle | string
  keys: KeySpec[]
  maxAttempts?: number
}

interface Mounted {
  ctx: Context
  engine: PoolEngine
  stream: (chain: string, provider?: string, model?: string, signal?: AbortSignal) => Promise<StreamChunk[]>
}

async function mount(
  providers: Record<string, ProviderSpec>,
  options: { runtime?: Record<string, unknown>; engine?: PoolEngine; model?: string } = {},
): Promise<Mounted> {
  const ctx = new Context()
  await ctx.plugin(LlmRuntime, { chainRetryBudgetMs: 0, ...options.runtime })
  const engine = options.engine ?? new PoolEngine({ stateDir, saveDebounceMs: 5 })
  if (options.engine === undefined) engines.push(engine)
  const credentials: Record<string, string> = {}
  const profiles: Record<string, unknown> = {}
  for (const [provider, spec] of Object.entries(providers)) {
    const baseURL = typeof spec.fake === 'string' ? spec.fake : spec.fake.url
    profiles[provider] = {
      api: 'openai-completions',
      baseURL,
      models: [{ id: 'deepseek-flash', contextWindow: 128_000, maxTokens: 8192 }],
      pool: {
        identities: spec.keys.map((key, index) => ({
          id: key.id,
          credentialRef: key.ref ?? `REF_${provider}_${key.id}`,
          priority: key.priority ?? index + 1,
        })),
        ...(spec.maxAttempts === undefined ? {} : { maxAttempts: spec.maxAttempts }),
      },
    }
    for (const key of spec.keys) credentials[key.ref ?? `REF_${provider}_${key.id}`] = key.token
  }
  const adapter = new PiAiAdapter({
    profiles: () => resolveProfiles(profiles as Parameters<typeof resolveProfiles>[0]),
    resolveApiKey: () => Promise.resolve('unused'),
    pool: engine,
    resolveCredential: async ref => credentials[ref],
    log: () => {},
    auth: memoryAuth(),
  })
  ctx.llm.registerAdapter(Object.keys(providers), adapter)
  const links: ResolvedModelChain['links'] = Object.keys(providers).map(provider => ({
    provider,
    model: options.model ?? 'deepseek-flash',
  }))
  ctx.provide('modelChains', {
    resolve: (id: string): ResolvedModelChain | undefined => id === 'group'
      ? { id, links: [...links] }
      : undefined,
  })
  vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
  return {
    ctx,
    engine,
    stream: async (chain = 'group', provider = '', model = '', signal?: AbortSignal): Promise<StreamChunk[]> => {
      const request: GenerateOptions = {
        provider,
        model,
        chain,
        messages: [createUserMessage({ content: [{ type: 'text', text: 'hello' }], source: { kind: 'user' } })],
        ...(signal === undefined ? {} : { signal }),
      }
      const chunks: StreamChunk[] = []
      for await (const chunk of ctx.llm.stream(request)) chunks.push(chunk)
      return chunks
    },
  }
}

function finishOf(chunks: readonly StreamChunk[]): Extract<StreamChunk, { type: 'finish' }> {
  const finish = chunks.at(-1)
  if (finish?.type !== 'finish') throw new Error('expected a finish chunk')
  return finish
}

describe('model group + key pool end-to-end matrix (w135)', () => {
  it('429 with Retry-After rotates keys inside the pool and honors the header window', async () => {
    const fake = await fakeOf([
      { id: 'k1', token: 'key-a' },
      { id: 'k2', token: 'key-b' },
    ])
    fake.setScenario('k1', {
      failMode: '429',
      resetAfterMs: 120_000,
      errorBody: { error: { code: 'rate_limit_exceeded', message: 'Rate limit exceeded. Resets in 120sec' } },
    })
    const m = await mount({ p1: { fake, keys: [{ id: 'k1', token: 'key-a' }, { id: 'k2', token: 'key-b' }] } })

    const chunks = await m.stream('group', 'p1', 'deepseek-flash')

    expect(finishOf(chunks)).toMatchObject({ reason: { kind: 'stop' } })
    expect(fake.requests.map(record => record.keyId)).toEqual(['k1', 'k2'])
    expect(m.engine.cooldownRemaining('p1', 'k1', 'deepseek-flash')).toBeGreaterThan(100_000)
    expect(m.engine.cooldownRemaining('p1', 'k2', 'deepseek-flash')).toBe(0)
  })

  it('429 without Retry-After still rotates to the sibling key', async () => {
    const fake = await fakeOf([
      { id: 'k1', token: 'key-a' },
      { id: 'k2', token: 'key-b' },
    ])
    fake.setScenario('k1', { failMode: '429', omitRetryAfter: true })
    const m = await mount({ p1: { fake, keys: [{ id: 'k1', token: 'key-a' }, { id: 'k2', token: 'key-b' }] } })

    const chunks = await m.stream('group', 'p1', 'deepseek-flash')

    expect(finishOf(chunks)).toMatchObject({ reason: { kind: 'stop' } })
    expect(fake.requests.map(record => record.keyId)).toEqual(['k1', 'k2'])
  })

  it('tries every key when several answer a 429 without a reset time', async () => {
    const keys = [{ id: 'k1', token: 'key-a' }, { id: 'k2', token: 'key-b' }, { id: 'k3', token: 'key-c' }]
    const fake = await fakeOf(keys)
    fake.setScenario('k1', { failMode: '429', omitRetryAfter: true })
    fake.setScenario('k2', { failMode: '429', omitRetryAfter: true })
    const m = await mount({ p1: { fake, keys } })

    const chunks = await m.stream('group', 'p1', 'deepseek-flash')

    expect(finishOf(chunks)).toMatchObject({ reason: { kind: 'stop' } })
    expect(fake.requests.map(record => record.keyId)).toEqual(['k1', 'k2', 'k3'])
  })

  it('keeps a long reset of the last key instead of calling it a refusal', async () => {
    const keys = [{ id: 'k1', token: 'key-a' }, { id: 'k2', token: 'key-b' }]
    const fake = await fakeOf(keys)
    fake.setScenario('k1', { failMode: '429', omitRetryAfter: true })
    fake.setScenario('k2', { failMode: '429', resetAfterMs: 3_600_000 })
    const m = await mount({ p1: { fake, keys } })

    const finish = finishOf(await m.stream('group', 'p1', 'deepseek-flash'))

    expect(finish.reason.kind).toBe('error')
    if (finish.reason.kind === 'error') expect(finish.reason.failure.code).not.toBe('RATE_LIMIT_REFUSED')
  })

  it('stops a pooled route after one rotation when a no-reset 429 is followed by a proxy cooldown', async () => {
    const fake = await fakeOf([
      { id: 'k1', token: 'key-a' },
      { id: 'k2', token: 'key-b' },
    ])
    fake.setScenario('k1', { failMode: '429', omitRetryAfter: true })
    fake.setScenario('k2', { failMode: '429', resetAfterMs: 1_000 })
    const m = await mount({ p1: { fake, keys: [{ id: 'k1', token: 'key-a' }, { id: 'k2', token: 'key-b' }] } })

    const chunks = await m.stream('group', 'p1', 'deepseek-flash')

    const finish = finishOf(chunks)
    expect(finish.reason.kind).toBe('error')
    if (finish.reason.kind === 'error') expect(finish.reason.failure.code).toBe('RATE_LIMIT_REFUSED')
    expect(fake.requests.map(record => record.keyId)).toEqual(['k1', 'k2'])
  })

  it('quota exhaustion honors the reset window and rotates to a healthy key', async () => {
    const fake = await fakeOf([
      { id: 'k1', token: 'key-a' },
      { id: 'k2', token: 'key-b' },
    ])
    fake.setScenario('k1', {
      failMode: '429',
      resetAfterMs: 300_000,
      errorBody: { error: { code: 'insufficient_quota', message: 'Quota exhausted. Resets in 5min.' } },
    })
    const m = await mount({ p1: { fake, keys: [{ id: 'k1', token: 'key-a' }, { id: 'k2', token: 'key-b' }] } })

    const chunks = await m.stream('group', 'p1', 'deepseek-flash')

    expect(finishOf(chunks)).toMatchObject({ reason: { kind: 'stop' } })
    expect(fake.requests.map(record => record.keyId)).toEqual(['k1', 'k2'])
    expect(m.engine.cooldownRemaining('p1', 'k1', 'deepseek-flash')).toBeGreaterThan(4 * 60_000)
    expect(m.engine.cooldownRemaining('p1', 'k2', 'deepseek-flash')).toBe(0)
  })

  it('401 cools only the bad key and the sibling key serves the same request', async () => {
    const fake = await fakeOf([
      { id: 'k1', token: 'key-a' },
      { id: 'k2', token: 'key-b' },
    ])
    fake.setScenario('k1', { failMode: '401' })
    const m = await mount({ p1: { fake, keys: [{ id: 'k1', token: 'key-a' }, { id: 'k2', token: 'key-b' }] } })

    const chunks = await m.stream('group', 'p1', 'deepseek-flash')

    expect(finishOf(chunks)).toMatchObject({ reason: { kind: 'stop' } })
    expect(fake.requests.map(record => record.keyId)).toEqual(['k1', 'k2'])
    expect(m.engine.cooldownRemaining('p1', 'k1', 'deepseek-flash')).toBeGreaterThan(0)
    expect(m.engine.cooldownRemaining('p1', 'k2', 'deepseek-flash')).toBe(0)
  })

  it('5xx exhausts the first provider pool and the group moves to the next provider', async () => {
    const fake1 = await fakeOf([
      { id: 'k1', token: 'key-a' },
      { id: 'k2', token: 'key-b' },
    ])
    const fake2 = await fakeOf([{ id: 'k3', token: 'key-c' }])
    fake1.setScenario('k1', { failMode: '500' })
    fake1.setScenario('k2', { failMode: '500' })
    const m = await mount({
      p1: { fake: fake1, keys: [{ id: 'k1', token: 'key-a' }, { id: 'k2', token: 'key-b' }] },
      p2: { fake: fake2, keys: [{ id: 'k3', token: 'key-c' }] },
    })

    const chunks = await m.stream('group')

    expect(finishOf(chunks)).toMatchObject({
      reason: { kind: 'stop' },
      answeringLink: { provider: 'p2', model: 'deepseek-flash' },
    })
    expect(fake1.requests.map(record => record.keyId)).toEqual(['k1', 'k2'])
    expect(fake2.requests.map(record => record.keyId)).toEqual(['k3'])
  })

  it('silent hang times out and the group moves to the next provider', async () => {
    const fake1 = await fakeOf([{ id: 'k1', token: 'key-a' }])
    const fake2 = await fakeOf([{ id: 'k2', token: 'key-b' }])
    fake1.setScenario('k1', { failMode: 'hang' })
    const m = await mount({
      p1: { fake: fake1, keys: [{ id: 'k1', token: 'key-a' }] },
      p2: { fake: fake2, keys: [{ id: 'k2', token: 'key-b' }] },
    }, { runtime: { firstByteTimeoutMs: 100, idleTimeoutMs: 100 } })

    const chunks = await m.stream('group')

    expect(finishOf(chunks)).toMatchObject({
      reason: { kind: 'stop' },
      answeringLink: { provider: 'p2', model: 'deepseek-flash' },
    })
    expect(fake1.requests).toHaveLength(1)
    expect(fake2.requests.map(record => record.keyId)).toEqual(['k2'])
  })

  it('empty answer fails over to the next provider', async () => {
    const fake1 = await fakeOf([{ id: 'k1', token: 'key-a' }])
    const fake2 = await fakeOf([{ id: 'k2', token: 'key-b' }])
    fake1.setScenario('k1', { failMode: 'empty' })
    const m = await mount({
      p1: { fake: fake1, keys: [{ id: 'k1', token: 'key-a' }] },
      p2: { fake: fake2, keys: [{ id: 'k2', token: 'key-b' }] },
    })

    const chunks = await m.stream('group')

    expect(finishOf(chunks)).toMatchObject({
      reason: { kind: 'stop' },
      answeringLink: { provider: 'p2', model: 'deepseek-flash' },
    })
    expect(fake1.requests.map(record => record.keyId)).toEqual(['k1'])
    expect(fake2.requests.map(record => record.keyId)).toEqual(['k2'])
  })

  it('cut before content rotates the pool and moves the group on', async () => {
    const fake1 = await fakeOf([
      { id: 'k1', token: 'key-a' },
      { id: 'k2', token: 'key-b' },
    ])
    const fake2 = await fakeOf([{ id: 'k3', token: 'key-c' }])
    fake1.setScenario('k1', { failMode: 'cut' })
    fake1.setScenario('k2', { failMode: 'cut' })
    const m = await mount({
      p1: { fake: fake1, keys: [{ id: 'k1', token: 'key-a' }, { id: 'k2', token: 'key-b' }] },
      p2: { fake: fake2, keys: [{ id: 'k3', token: 'key-c' }] },
    })

    const chunks = await m.stream('group')

    expect(finishOf(chunks)).toMatchObject({
      reason: { kind: 'stop' },
      answeringLink: { provider: 'p2', model: 'deepseek-flash' },
    })
    expect(fake1.requests.map(record => record.keyId)).toEqual(['k1', 'k2'])
    expect(fake2.requests.map(record => record.keyId)).toEqual(['k3'])
  })

  it('a committed mid-stream cut is terminal and never reissued on another member', async () => {
    const fake1 = await fakeOf([{ id: 'k1', token: 'key-a' }])
    const fake2 = await fakeOf([{ id: 'k2', token: 'key-b' }])
    fake1.setScenario('k1', { failMode: 'mid-stream' })
    const m = await mount({
      p1: { fake: fake1, keys: [{ id: 'k1', token: 'key-a' }] },
      p2: { fake: fake2, keys: [{ id: 'k2', token: 'key-b' }] },
    })

    const chunks = await m.stream('group')

    expect(finishOf(chunks).reason.kind).toBe('error')
    expect(fake1.requests).toHaveLength(1)
    expect(fake2.requests).toHaveLength(0)
  })

  it('connection refused moves the group to the next provider', async () => {
    const dead = await createFakeOpenAI({ keys: [{ id: 'k1', key: 'key-a' }] })
    const deadUrl = dead.url
    await dead.close()
    const fake2 = await fakeOf([{ id: 'k2', token: 'key-b' }])
    const m = await mount({
      p1: { fake: deadUrl, keys: [{ id: 'k1', token: 'key-a' }] },
      p2: { fake: fake2, keys: [{ id: 'k2', token: 'key-b' }] },
    })

    const chunks = await m.stream('group')

    expect(finishOf(chunks)).toMatchObject({
      reason: { kind: 'stop' },
      answeringLink: { provider: 'p2', model: 'deepseek-flash' },
    })
    expect(fake2.requests.map(record => record.keyId)).toEqual(['k2'])
  })

  it('mixed failures exhaust each pool in turn and the last healthy key serves', async () => {
    const fake1 = await fakeOf([
      { id: 'k1', token: 'key-a' },
      { id: 'k2', token: 'key-b' },
    ])
    const fake2 = await fakeOf([
      { id: 'k3', token: 'key-c' },
      { id: 'k4', token: 'key-d' },
    ])
    fake1.setScenario('k1', { failMode: '403' })
    fake1.setScenario('k2', {
      failMode: '429',
      resetAfterMs: 120_000,
      errorBody: { error: { code: 'insufficient_quota', message: 'Quota exhausted. Resets in 2min.' } },
    })
    fake2.setScenario('k3', {
      failMode: '429',
      resetAfterMs: 120_000,
      errorBody: { error: { code: 'insufficient_quota', message: 'Quota exhausted. Resets in 2min.' } },
    })
    const m = await mount({
      p1: { fake: fake1, keys: [{ id: 'k1', token: 'key-a' }, { id: 'k2', token: 'key-b' }] },
      p2: { fake: fake2, keys: [{ id: 'k3', token: 'key-c' }, { id: 'k4', token: 'key-d' }] },
    })

    const chunks = await m.stream('group')

    expect(finishOf(chunks)).toMatchObject({
      reason: { kind: 'stop' },
      answeringLink: { provider: 'p2', model: 'deepseek-flash' },
    })
    expect(fake1.requests.map(record => record.keyId)).toEqual(['k1', 'k2'])
    expect(fake2.requests.map(record => record.keyId)).toEqual(['k3', 'k4'])
  })

  it('all members cooling are still optimistically attempted and recover', async () => {
    const fake1 = await fakeOf([{ id: 'k1', token: 'key-a' }])
    const fake2 = await fakeOf([{ id: 'k2', token: 'key-b' }])
    const quota = {
      failMode: '429' as const,
      resetAfterMs: 120_000,
      errorBody: { error: { code: 'insufficient_quota', message: 'Quota exhausted. Resets in 2min.' } },
    }
    fake1.setScenario('k1', quota)
    fake2.setScenario('k2', quota)
    const m = await mount({
      p1: { fake: fake1, keys: [{ id: 'k1', token: 'key-a' }] },
      p2: { fake: fake2, keys: [{ id: 'k2', token: 'key-b' }] },
    })

    const first = finishOf(await m.stream('group'))
    expect(first.reason.kind).toBe('error')
    expect(m.ctx.llm.routeHealth().map(entry => entry.provider)).toEqual(['p1', 'p2'])

    fake1.resetKey('k1')
    const second = finishOf(await m.stream('group'))
    expect(second).toMatchObject({ reason: { kind: 'stop' } })
    expect(fake1.requests.filter(record => record.status === 200)).toHaveLength(1)
  })

  it('recovers during the chain wait after every key was rate limited', async () => {
    const fake = await fakeOf([{ id: 'k1', token: 'key-a' }])
    fake.setScenario('k1', { failMode: '429', omitRetryAfter: true })
    setTimeout(() => { fake.resetKey('k1') }, 50)
    const m = await mount({ p1: { fake, keys: [{ id: 'k1', token: 'key-a' }] } }, {
      runtime: {
        chainRetryBudgetMs: 2_000,
        chainRetryInitialDelayMs: 150,
        chainRetryMaxDelayMs: 150,
        chainRounds: 3,
        firstByteTimeoutMs: 500,
      },
    })

    const chunks = await m.stream('group')

    expect(finishOf(chunks)).toMatchObject({ reason: { kind: 'stop' } })
    expect(fake.requests.map(record => record.status)).toEqual([429, 200])
  })

  it('persisted cooldowns survive a restart and skip the cooling key', async () => {
    const fake = await fakeOf([
      { id: 'k1', token: 'key-a' },
      { id: 'k2', token: 'key-b' },
    ])
    const first = new PoolEngine({ stateDir, saveDebounceMs: 5 })
    engines.push(first)
    first.recordFailure('p1', 'k1', 'deepseek-flash', 'QUOTA', 'Resets in 5min.')
    await first.flush()

    const restarted = new PoolEngine({ stateDir, saveDebounceMs: 5 })
    engines.push(restarted)
    const m = await mount(
      { p1: { fake, keys: [{ id: 'k1', token: 'key-a' }, { id: 'k2', token: 'key-b' }] } },
      { engine: restarted },
    )

    const chunks = await m.stream('group', 'p1', 'deepseek-flash')

    expect(finishOf(chunks)).toMatchObject({ reason: { kind: 'stop' } })
    expect(fake.requests.map(record => record.keyId)).toEqual(['k2'])
  })

  it('a configured maxAttempts caps pool attempts while the default tries every key', async () => {
    const fake = await fakeOf([
      { id: 'k1', token: 'key-a' },
      { id: 'k2', token: 'key-b' },
      { id: 'k3', token: 'key-c' },
    ])
    for (const id of ['k1', 'k2', 'k3']) fake.setScenario(id, { failMode: '500' })
    const m = await mount({
      p1: {
        fake,
        keys: [{ id: 'k1', token: 'key-a' }, { id: 'k2', token: 'key-b' }, { id: 'k3', token: 'key-c' }],
        maxAttempts: 2,
      },
    })

    const finish = finishOf(await m.stream('group', 'p1', 'deepseek-flash'))

    expect(finish.reason.kind).toBe('error')
    expect(fake.requests.map(record => record.keyId)).toEqual(['k1', 'k2'])
  })

  it('concurrent balanced requests start on different keys', async () => {
    const fake = await fakeOf([
      { id: 'k1', token: 'key-a' },
      { id: 'k2', token: 'key-b' },
    ])
    const engine = new PoolEngine({ stateDir, saveDebounceMs: 5 })
    engines.push(engine)
    const ctx = new Context()
    await ctx.plugin(LlmRuntime, { chainRetryBudgetMs: 0 })
    const credentials: Record<string, string> = { REF_A: 'key-a', REF_B: 'key-b' }
    const adapter = new PiAiAdapter({
      profiles: () => resolveProfiles({
        p1: {
          api: 'openai-completions',
          baseURL: fake.url,
          models: [{ id: 'deepseek-flash', contextWindow: 128_000, maxTokens: 8192 }],
          pool: {
            strategy: 'balanced',
            identities: [
              { id: 'k1', credentialRef: 'REF_A', priority: 1 },
              { id: 'k2', credentialRef: 'REF_B', priority: 2 },
            ],
          },
        },
      } as Parameters<typeof resolveProfiles>[0]),
      resolveApiKey: () => Promise.resolve('unused'),
      pool: engine,
      resolveCredential: async ref => credentials[ref],
      log: () => {},
      auth: memoryAuth(),
    })
    ctx.llm.registerAdapter(['p1'], adapter)
    const drain = async (): Promise<void> => {
      for await (const _chunk of adapter.stream({
        provider: 'p1',
        model: 'deepseek-flash',
        messages: [createUserMessage({ content: [{ type: 'text', text: 'hi' }], source: { kind: 'user' } })],
      })) { /* drain */ }
    }
    await Promise.all([drain(), drain()])

    expect(fake.requests).toHaveLength(2)
    expect(new Set(fake.requests.map(record => record.keyId))).toEqual(new Set(['k1', 'k2']))
  })
})
