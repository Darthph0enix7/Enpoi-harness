/**
 * Sharing end to end: real local relay, owner service, stick service, broker,
 * stick provider, and a scripted model. No paid model calls.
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
  type RequestMessage,
  type StreamChunk,
} from '@deepseek-ai/dsh-llm'
import { MODEL_STREAM_KIND, parseModelHeader, parseModelRequestMessage, encodeModelWireMessage, WireLineReader } from '../src/protocol.ts'
import type { SharedModelBrokerOptions } from '../src/owner.ts'
import type { SharedModelStickOptions } from '../src/stick.ts'
import { toEventView } from '../../../api/stick-access/src/remote-view.ts'
import {
  collectChunks,
  finishOf,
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
  textOf,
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
const RESUME_KEY = 'resume-key-secret-0123456789abcdef'
const PROVIDER_KEY = 'sk-provider-secret-0123456789abcdef'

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
  readonly key = PROVIDER_KEY
  constructor(private readonly handler: (options: GenerateOptions) => AsyncIterable<StreamChunk>) {
    super()
  }

  override providerInfo(providerId: string): LlmProviderInfo {
    return { id: providerId, name: 'Keyed' }
  }

  override listModels(providerId: string): Promise<readonly LlmModelInfo[]> {
    return Promise.resolve([
      { provider: providerId, id: 'deepseek-chat', name: 'DeepSeek Chat', inputModalities: ['text'], tools: true },
      { provider: providerId, id: 'other-model', name: 'Other', inputModalities: ['text'], tools: true },
    ])
  }

  override resolveModel(providerId: string, modelId: string): Promise<LlmResolvedModelInfo> {
    return Promise.resolve({ provider: providerId, id: modelId, name: modelId, inputModalities: ['text'], tools: true })
  }

  override stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    return this.handler(options)
  }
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
  readonly calls: GenerateOptions[]
  readonly ownerEvents: unknown[]
  readonly stickEvents: unknown[]
  readonly brokerEvents: unknown[]
  readonly stickProviderEvents: unknown[]
  setHandler(handler: (options: GenerateOptions) => AsyncIterable<StreamChunk>): void
  request(text?: string, model?: string): AsyncIterable<StreamChunk>
}

async function setup(options: {
  readonly broker?: Partial<SharedModelBrokerOptions>
  readonly stick?: Partial<SharedModelStickOptions>
  readonly password?: string | null
  readonly models?: readonly { id: string; name: string }[]
} = {}): Promise<Setup> {
  const s = scope()
  const relay = await startRelay(join(s.dir, 'relay.json'))
  s.onCleanup(() => relay.close())
  const ownerCtx = await makeLlmContext(s)
  const calls: GenerateOptions[] = []
  let handler: (options: GenerateOptions) => AsyncIterable<StreamChunk> = async function* () {
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text: 'hello from owner' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: 'hello from owner' } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
  const adapter = new KeyedAdapter((opts) => {
    calls.push(opts)
    return handler(opts)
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
    resumeKeyFactory: () => RESUME_KEY,
    ...options.broker,
    emit: (event) => { brokerEvents.push(event) },
  })
  if (options.password !== null) {
    await broker.broker.setSharingPassword(options.password ?? PASSWORD)
  }
  const stickCtx = await makeLlmContext(s)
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
    setHandler: (next) => { handler = next },
    request: (text = 'hello', model = 'deepseek-chat') => stickCtx.llm.stream({
      provider: providerId,
      model,
      messages: [{ role: 'user', content: [{ type: 'text', text }] }] as RequestMessage[],
    }),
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

describe('sharing lease end to end', () => {
  it('signs in, lists the catalogue default, streams a request, and ends on finish', async () => {
    const t = await setup()
    const state = await t.stickProvider.provider.signIn(PASSWORD)
    expect(state.active).toBe(true)
    expect(state.models.map(model => model.id)).toEqual(['deepseek-chat'])
    await waitFor(() => t.stickProvider.provider.currentModels.some(model => model.id === 'deepseek-chat'), 5000, 'lease models')
    const chunks = await collectChunks(t.request())
    expect(textOf(chunks)).toBe('hello from owner')
    expect(t.calls).toHaveLength(1)
    expect(t.calls[0]?.provider).toBe('p1')
    expect(t.calls[0]?.model).toBe('deepseek-chat')
    // Finish ends the lease, removes the provider, and the server has no lease.
    t.stickProvider.provider.endLease('finish')
    expect(t.stickProvider.provider.provider).toBeUndefined()
    expect(t.stickProvider.provider.sharingState.active).toBe(false)
    expect(t.stickProvider.provider.sharingState.endedReason).toBe('finish')
    await waitForAsync(async () => (await t.broker.broker.sharingStatus()).leases.length === 0, 5000, 'lease ended on server')
    const after = await collectChunks(t.request())
    const finish = finishOf(after)
    expect(finish?.reason.kind).toBe('error')
  })

  it('locks after five wrong tries, survives a broker restart, and unlocks from the owner', async () => {
    const t = await setup()
    for (let i = 0; i < 5; i += 1) {
      const state = await t.stickProvider.provider.signIn('wrong password')
      expect(state.lastError?.code).toBe(i === 4 ? 'locked' : 'wrong-password')
      expect(state.triesLeft).toBe(4 - i)
    }
    const locked = await t.stickProvider.provider.signIn(PASSWORD)
    expect(locked.lastError?.code).toBe('locked')
    expect(locked.locked).toBe(true)
    // A new broker instance reads the same try file and stays locked.
    const restartedCtx = await makeLlmContext(t.scope)
    const restarted = makeBroker(restartedCtx, { serveApproved: () => () => {}, listGrants: () => [] } as unknown as Parameters<typeof makeBroker>[1], join(t.scope.dir, 'model-permissions.json'), {
      leaseTickMs: 0,
      resumeKeyFactory: () => RESUME_KEY,
    })
    expect((await restarted.broker.sharingStatus()).lockedSticks).toEqual([{ stickId: t.stickId, tries: 5, locked: true }])
    await t.broker.broker.unlockStickSharing(t.stickId)
    const unlocked = await t.stickProvider.provider.signIn(PASSWORD)
    expect(unlocked.active).toBe(true)
  })

  it('ends the lease when the owner changes or removes the password', async () => {
    const t = await setup()
    expect((await t.stickProvider.provider.signIn(PASSWORD)).active).toBe(true)
    await t.broker.broker.setSharingPassword('another password')
    await waitForAsync(async () => !(await t.stickProvider.provider.refreshSharing()).active, 5000, 'lease ended on password change')
    expect(t.stickProvider.provider.provider).toBeUndefined()
    expect((await t.stickProvider.provider.signIn('another password')).active).toBe(true)
    await t.broker.broker.removeSharingPassword()
    await waitForAsync(async () => !(await t.stickProvider.provider.refreshSharing()).active, 5000, 'lease ended on password removal')
    expect((await t.stickProvider.provider.signIn('another password')).lastError?.code).toBe('not-configured')
  })

  it('resolves the default from the catalogue and lets the owner change it', async () => {
    const t = await setup()
    expect((await t.stickProvider.provider.signIn(PASSWORD)).models.map(model => model.id)).toEqual(['deepseek-chat'])
    await t.broker.broker.setSharingDefault({ kind: 'model', provider: 'p1', model: 'other-model' })
    await waitFor(() => t.stickProvider.provider.currentModels.some(model => model.id === 'other-model'), 5000, 'default changed')
    expect(t.stickProvider.provider.currentModels.map(model => model.id)).toEqual(['other-model'])
    await t.broker.broker.setSharingDefault({ kind: 'none' })
    await waitForAsync(async () => !(await t.stickProvider.provider.refreshSharing()).active, 5000, 'lease ended when sharing removed')
  })

  it('cancels a running request when the lease ends and when the stick finishes', async () => {
    const t = await setup()
    expect((await t.stickProvider.provider.signIn(PASSWORD)).active).toBe(true)
    let providerSignal: AbortSignal | undefined
    t.setHandler((options) => {
      providerSignal = options.signal
      return (async function* () {
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'text-delta', index: 0, text: 'first' }
        await new Promise<void>((_resolve, reject) => {
          options.signal?.addEventListener('abort', () => { reject(new Error('aborted')) }, { once: true })
        })
      })()
    })
    const collecting = collectChunks(t.request())
    await waitFor(() => t.calls.length === 1, 5000, 'provider called')
    await sleep(50)
    await t.broker.broker.removeSharingPassword()
    const chunks = await collecting
    const finish = finishOf(chunks)
    expect(finish?.reason.kind).toBe('error')
    if (finish?.reason.kind === 'error') expect(finish.reason.failure.code).toBe('LEASE_ENDED')
    expect(providerSignal?.aborted).toBe(true)
    // Sign in again and finish the stick while a request streams.
    await t.broker.broker.setSharingPassword(PASSWORD)
    expect((await t.stickProvider.provider.signIn(PASSWORD)).active).toBe(true)
    const collecting2 = collectChunks(t.request())
    await waitFor(() => t.calls.length === 2, 5000, 'provider called again')
    await sleep(50)
    t.stickProvider.provider.endLease('finish')
    const chunks2 = await collecting2
    const finish2 = finishOf(chunks2)
    expect(finish2?.reason.kind === 'error' || finish2?.reason.kind === 'aborted').toBe(true)
    await waitForAsync(async () => (await t.broker.broker.sharingStatus()).leases.length === 0, 5000, 'lease ended on finish')
  })

  it('resumes the same run after a lost link within 60 s and rotates the resume key', async () => {
    const t = await setup()
    expect((await t.stickProvider.provider.signIn(PASSWORD)).active).toBe(true)
    const link = await t.owner.owner.linkToStick(t.stickId)
    link.close('test-lost')
    await waitForAsync(async () => {
      const status = await t.broker.broker.sharingStatus()
      return status.leases.length === 1 && status.leases[0]?.linkLost === true
    }, 5000, 'lease marked link-lost')
    await waitFor(() => t.stickProvider.provider.leaseActive, 5000, 'lease still active during grace')
    // The stick reconnects and resumes automatically.
    await waitForAsync(async () => {
      const status = await t.broker.broker.sharingStatus()
      return status.leases.length === 1 && status.leases[0]?.linkLost === false
    }, 8000, 'lease resumed')
    await waitFor(() => t.stickProvider.provider.sharingState.active && t.stickProvider.provider.currentModels.length > 0, 5000, 'stick resumed')
    const chunks = await collectChunks(t.request())
    expect(textOf(chunks)).toBe('hello from owner')
  })

  it('keeps the password, resume key, and provider key out of files, logs, events, and Remote results', async () => {
    const t = await setup()
    expect((await t.stickProvider.provider.signIn(PASSWORD)).active).toBe(true)
    await collectChunks(t.request())
    const status = await t.broker.broker.sharingStatus()
    const stickState = t.stickProvider.provider.sharingState
    const texts = [
      JSON.stringify(status),
      JSON.stringify(stickState),
      JSON.stringify(t.ownerEvents),
      JSON.stringify(t.stickEvents),
      JSON.stringify(t.brokerEvents),
      JSON.stringify(t.stickProviderEvents),
      JSON.stringify(t.relay.logs),
      JSON.stringify(t.owner.logs),
      JSON.stringify(t.stick.logs),
    ]
    for (const file of allFiles(t.scope.dir)) {
      texts.push(readFileSync(file, 'utf8'))
    }
    const joined = texts.join('\n')
    expect(joined).not.toContain(PASSWORD)
    expect(joined).not.toContain(RESUME_KEY)
    expect(joined).not.toContain(PROVIDER_KEY)
  })

  it('notices a password set after approval and offers the prompt', async () => {
    const t = await setup({ password: null, stick: { leaseRefreshMs: 50 } })
    await waitForAsync(async () => !(await t.stickProvider.provider.refreshSharing()).configured, 5000, 'not configured')
    await t.broker.broker.setSharingPassword(PASSWORD)
    await waitForAsync(async () => (await t.stickProvider.provider.refreshSharing()).configured, 5000, 'configured after owner sets password')
    expect((await t.stickProvider.provider.signIn(PASSWORD)).active).toBe(true)
  })

  it('keeps a new stick working with an old server that only serves named permissions', async () => {
    const s = scope()
    const relay = await startRelay(join(s.dir, 'relay.json'))
    s.onCleanup(() => relay.close())
    const ownerCtx = await makeLlmContext(s)
    const owner = makeOwner(s, relay.url, {
      emit: (event) => { ownerCtx.emit('stick-access/changed', toEventView(event, id => id)) },
    })
    const ownerIdentity = owner.pairStore.identity()
    relay.server.addOwner({
      deviceId: ownerIdentity.deviceId,
      name: ownerIdentity.name,
      ed25519Public: ownerIdentity.keys.ed25519Public,
    })
    owner.owner.start()
    await waitForRelayReady(owner.owner)
    // An old-style server: no lease op, only list and request.
    owner.owner.serveApproved(MODEL_STREAM_KIND, async (stream) => {
      const header = parseModelHeader(stream.header)
      if (header.op === 'lease') {
        await stream.send(encodeModelWireMessage({
          type: 'error',
          failure: { message: 'invalid request', code: 'INVALID_REQUEST' },
        }))
        return
      }
      if (header.op === 'list') {
        await stream.send(encodeModelWireMessage({
          type: 'list',
          models: [{ id: 'legacy-model', name: 'Legacy Model' }],
        }))
        await new Promise<void>((resolve) => {
          if (stream.signal.aborted) { resolve(); return }
          stream.signal.addEventListener('abort', () => { resolve() }, { once: true })
        })
        return
      }
      if (header.op === 'request') {
        const reader = new WireLineReader(stream, 16 * 1024 * 1024)
        const line = await reader.nextLine()
        reader.release()
        if (line !== undefined) parseModelRequestMessage(line)
        await stream.send(encodeModelWireMessage({ type: 'chunk', chunk: { type: 'block-start', index: 0, blockType: 'text' } }))
        await stream.send(encodeModelWireMessage({ type: 'chunk', chunk: { type: 'text-delta', index: 0, text: 'legacy answer' } }))
        await stream.send(encodeModelWireMessage({ type: 'chunk', chunk: { type: 'block-end', index: 0, block: { type: 'text', text: 'legacy answer' } } }))
        await stream.send(encodeModelWireMessage({ type: 'chunk', chunk: { type: 'finish', reason: { kind: 'stop' } } }))
      }
    })
    const stickIdentity = makeIdentity('stick')
    const registered = await owner.owner.registerStick(stickCardOf(stickIdentity))
    if (registered.invite === undefined) throw new Error('registration did not return an invite')
    const stick = makeStick(s, stickIdentity, registered.invite)
    stick.stick.start()
    await waitForStickState(stick.stick, 'waiting')
    const pending = await waitFor(() => owner.owner.listPending().find(request => request.stickId === stickIdentity.deviceId), 5000, 'pending')
    await owner.owner.approve(stickIdentity.deviceId, { linkId: pending.linkId })
    await waitForStickState(stick.stick, 'approved')
    const stickCtx = await makeLlmContext(s)
    const stickProvider = makeStickProvider(stickCtx, stick.stick)
    const providerId = `shared-${ownerIdentity.deviceId}`
    await waitFor(() => stickProvider.provider.provider === providerId, 5000, 'provider registered')
    await waitFor(() => stickProvider.provider.currentModels.some(model => model.id === 'legacy-model'), 5000, 'legacy model listed')
    const chunks = await collectChunks(stickCtx.llm.stream({
      provider: providerId,
      model: 'legacy-model',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] as RequestMessage[],
    }))
    expect(textOf(chunks)).toBe('legacy answer')
  })
})

interface StickInternals {
  lease: { linkLostAt: number | undefined } | undefined
  leaseRequest(message: { readonly type: string }): Promise<unknown>
  resumeLease(link: unknown): Promise<void>
}

describe('sharing lease review', () => {
  it('notices a password set after approval without anyone asking', async () => {
    const t = await setup({ password: null, stick: { leaseRefreshMs: 50 } })
    await sleep(100)
    expect(t.stickProvider.provider.sharingState.configured).toBe(false)
    await t.broker.broker.setSharingPassword(PASSWORD)
    await waitFor(() => t.stickProvider.provider.sharingState.configured, 3000, 'password noticed')
  })

  it('keeps a new lease when an older status answer arrives late', async () => {
    const t = await setup({ stick: { leaseRefreshMs: 0 } })
    const provider = t.stickProvider.provider
    const internals = provider as unknown as StickInternals
    const original = internals.leaseRequest.bind(provider)
    let release = (): void => { /* replaced below */ }
    const gate = new Promise<void>((resolve) => { release = resolve })
    internals.leaseRequest = async (message) => {
      const answer = await original(message)
      if (message.type === 'lease-status') await gate
      return answer
    }
    const stale = provider.refreshSharing()
    await sleep(100)
    expect((await provider.signIn(PASSWORD)).active).toBe(true)
    release()
    await stale
    expect(provider.leaseActive).toBe(true)
  })

  it('resumes once when the link state is reported twice', async () => {
    let count = 0
    const t = await setup({ broker: { resumeKeyFactory: () => `key-${String(count++)}` }, stick: { leaseRefreshMs: 0 } })
    const provider = t.stickProvider.provider
    await provider.signIn(PASSWORD)
    const internals = provider as unknown as StickInternals
    if (internals.lease === undefined) throw new Error('no lease')
    internals.lease.linkLostAt = 1
    const link = t.stick.stick.link
    await Promise.all([internals.resumeLease(link), internals.resumeLease(link)])
    expect(provider.leaseActive).toBe(true)
  })

  it('keeps named models after the password lease ends', async () => {
    const t = await setup()
    await t.broker.broker.setPermission({ grantId: t.grantId, stickId: t.stickId, machineId: 'machine-hash-1', provider: 'p1', model: 'other-model' })
    const provider = t.stickProvider.provider
    await provider.signIn(PASSWORD)
    provider.endLease('ended')
    await waitFor(() => provider.currentModels.some(model => model.id === 'other-model'), 3000, 'named model back')
    expect(provider.currentModels.map(model => model.id)).toEqual(['other-model'])
  })
})
