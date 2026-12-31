import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { generateDeviceKeys, PairStore } from '@deepseek-ai/dsh-api-peer'
import { RelayServer, type RelayAddress, type RelayServerOptions } from '@deepseek-ai/dsh-api-relay/server'
import type { LinkIdentity, LinkStream, SecureLink } from '@deepseek-ai/dsh-api-relay/link'
import type { RelayLogEntry } from '@deepseek-ai/dsh-api-relay/protocol'
import { encodeStickCard } from '@deepseek-ai/dsh-api-stick-access'
import { StickAccessClient, type StickAccessClientEvent, type StickAccessClientOptions, type StickAccessStatus } from '@deepseek-ai/dsh-api-stick-access'
import { StickAccessOwner, type StickAccessEvent, type StickAccessOwnerOptions } from '@deepseek-ai/dsh-api-stick-access'
import LlmRuntime, {
  LlmAdapter,
  type GenerateOptions,
  type LlmModelInfo,
  type LlmProviderInfo,
  type LlmResolvedModelInfo,
  type StreamChunk,
} from '@deepseek-ai/dsh-llm'
import { SharedModelBroker, type SharedModelBrokerOptions } from '../src/owner.ts'
import { SharedModelStick, type SharedModelStickEvent, type SharedModelStickOptions, type StickClientService } from '../src/stick.ts'

export function makeIdentity(name = 'device'): LinkIdentity {
  return { deviceId: randomUUID(), name, keys: generateDeviceKeys() }
}

export function stickCardOf(identity: LinkIdentity): string {
  return encodeStickCard({
    version: 1,
    deviceId: identity.deviceId,
    name: identity.name,
    x25519: identity.keys.x25519Public,
    ed25519: identity.keys.ed25519Public,
  })
}

export function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => { reject(new Error(`timeout: ${label}`)) }, ms)
    timer.unref()
    promise.then(
      (value) => { clearTimeout(timer); resolve(value) },
      (error: unknown) => { clearTimeout(timer); reject(error instanceof Error ? error : new Error(String(error))) },
    )
  })
}

export async function waitFor<T>(check: () => T | undefined | false, ms = 5000, label = 'condition'): Promise<T> {
  const deadline = Date.now() + ms
  for (;;) {
    const value = check()
    if (value !== undefined && value !== false) return value
    if (Date.now() >= deadline) throw new Error(`timeout: ${label}`)
    await new Promise<void>((resolve) => { setTimeout(resolve, 10) })
  }
}

export async function waitForAsync<T>(check: () => Promise<T | undefined | false>, ms = 5000, label = 'condition'): Promise<T> {
  const deadline = Date.now() + ms
  for (;;) {
    const value = await check()
    if (value !== undefined && value !== false) return value
    if (Date.now() >= deadline) throw new Error(`timeout: ${label}`)
    await new Promise<void>((resolve) => { setTimeout(resolve, 10) })
  }
}

export class TestScope {
  readonly dir = mkdtempSync(join(tmpdir(), 'dsh-llm-shared-'))
  private readonly cleanups: Array<() => void | Promise<void>> = []

  onCleanup(cleanup: () => void | Promise<void>): void {
    this.cleanups.push(cleanup)
  }

  async close(): Promise<void> {
    for (const cleanup of this.cleanups.splice(0).reverse()) {
      try { await cleanup() } catch { /* cleanup is best effort */ }
    }
    rmSync(this.dir, { recursive: true, force: true })
  }
}

export interface TestRelay {
  readonly server: RelayServer
  readonly address: RelayAddress
  readonly url: string
  readonly logs: RelayLogEntry[]
  close(): Promise<void>
}

export async function startRelay(statePath: string, options: Partial<RelayServerOptions> = {}): Promise<TestRelay> {
  const logs: RelayLogEntry[] = []
  const server = new RelayServer({
    statePath,
    host: '127.0.0.1',
    port: 0,
    heartbeatIntervalMs: 100,
    idleTimeoutMs: 5000,
    signinTimeoutMs: 1000,
    ticketTtlMs: 1000,
    failedSigninWindowMs: 1000,
    maxFailedSignins: 5,
    log: (entry) => { logs.push(entry) },
    ...options,
  })
  const address = await server.listen()
  return {
    server,
    address,
    url: `ws://127.0.0.1:${String(address.port)}`,
    logs,
    close: () => server.close(),
  }
}

export interface OwnerHarness {
  readonly owner: StickAccessOwner
  readonly pairStore: PairStore
  readonly events: StickAccessEvent[]
  readonly logs: RelayLogEntry[]
  readonly storeDir: string
}

export function makeOwner(
  scope: TestScope,
  relayUrl: string,
  options: Partial<StickAccessOwnerOptions> = {},
): OwnerHarness {
  const connectionsDir = join(scope.dir, `owner-${randomUUID()}`, 'connections')
  const pairStore = new PairStore({
    connectionsDir,
    identityPath: join(connectionsDir, 'identity.json'),
    pairsDir: join(connectionsDir, 'pairs'),
  })
  const events: StickAccessEvent[] = []
  const logs: RelayLogEntry[] = []
  const storeDir = join(scope.dir, `owner-${randomUUID()}`, 'stick-access')
  const extraEmit = options.emit
  const owner = new StickAccessOwner({
    pairStore,
    storeDir,
    relayUrl,
    remoteEnabled: () => true,
    log: (entry) => { logs.push(entry) },
    relayClient: { reconnect: { initialMs: 10, maxMs: 50, jitter: 0 }, heartbeatTimeoutMs: 1000, signinTimeoutMs: 500 },
    ...options,
    emit: (event) => {
      events.push(event)
      extraEmit?.(event)
    },
  })
  scope.onCleanup(() => { owner.stop() })
  return { owner, pairStore: options.pairStore ?? pairStore, events, logs, storeDir: options.storeDir ?? storeDir }
}

export interface StickHarness {
  readonly stick: StickAccessClient
  readonly events: StickAccessClientEvent[]
  readonly logs: RelayLogEntry[]
  readonly identity: LinkIdentity
}

export function makeStick(
  scope: TestScope,
  identity: LinkIdentity,
  invite: string,
  options: Partial<StickAccessClientOptions> = {},
): StickHarness {
  const events: StickAccessClientEvent[] = []
  const logs: RelayLogEntry[] = []
  const stick = new StickAccessClient({
    identity,
    invite,
    pcInfo: { pcName: 'Test PC', system: 'Linux test', user: 'tester', softwareVersion: '1.2.3' },
    machineId: async () => ({ ok: true, machineId: 'machine-hash-1' }),
    emit: (event) => { events.push(event) },
    log: (entry) => { logs.push(entry) },
    relayClient: { reconnect: { initialMs: 10, maxMs: 50, jitter: 0 }, heartbeatTimeoutMs: 1000, signinTimeoutMs: 500 },
    reaskDelayMs: 20,
    ...options,
  })
  scope.onCleanup(() => { stick.stop() })
  return { stick, events, logs, identity }
}

export function waitForStickState(stick: StickAccessClient, state: StickAccessStatus['state'], ms = 5000): Promise<StickAccessStatus> {
  const current = stick.status()
  if (current.state === state) return Promise.resolve(current)
  return withTimeout(new Promise<StickAccessStatus>((resolve) => {
    const off = stick.onState((status) => {
      if (status.state === state) {
        off()
        resolve(status)
      }
    })
  }), ms, `stick state ${state}`)
}

export async function waitForRelayReady(owner: StickAccessOwner, ms = 5000): Promise<void> {
  await waitFor(() => owner.relayActive, ms, 'owner relay active')
  await withTimeout(owner.whenRelayReady(), ms, 'owner relay ready')
}

export class FakeStickService implements StickClientService {
  private current: StickAccessClient | undefined

  constructor(private readonly ctx: Context) {}

  get client(): StickAccessClient | undefined {
    return this.current
  }

  setClient(client: StickAccessClient | undefined): void {
    this.current = client
    this.ctx.emit('stick-access/client-changed', client)
  }
}

export interface ScriptedModel {
  readonly id: string
  readonly name: string
  readonly contextWindow?: number
  readonly maxOutputTokens?: number
  readonly images?: boolean
  readonly tools?: boolean
}

export type ScriptHandler = (options: GenerateOptions) => AsyncIterable<StreamChunk>

export class ScriptedLlm {
  readonly calls: GenerateOptions[] = []
  private handler: ScriptHandler = async function* () { /* empty */ }
  private readonly adapter: LlmAdapter

  constructor(
    ctx: Context,
    readonly provider = 'scripted',
    readonly models: readonly ScriptedModel[] = [{ id: 'model-a', name: 'Model A', contextWindow: 128000, maxOutputTokens: 4096, images: true, tools: true }],
  ) {
    this.adapter = new ScriptedAdapter(this)
    ctx.llm.registerAdapter([provider], this.adapter)
  }

  setHandler(handler: ScriptHandler): void {
    this.handler = handler
  }

  run(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.calls.push(options)
    return this.handler(options)
  }
}

class ScriptedAdapter extends LlmAdapter {
  constructor(private readonly owner: ScriptedLlm) {
    super()
  }

  override providerInfo(providerId: string): LlmProviderInfo {
    return { id: providerId, name: 'Scripted' }
  }

  override listModels(providerId: string): Promise<readonly LlmModelInfo[]> {
    return Promise.resolve(this.owner.models.map(model => ({
      provider: providerId,
      id: model.id,
      name: model.name,
      inputModalities: model.images === true ? ['text', 'image'] : ['text'],
      tools: model.tools !== false,
    })))
  }

  override resolveModel(providerId: string, modelId: string): Promise<LlmResolvedModelInfo> {
    const model = this.owner.models.find(entry => entry.id === modelId)
    if (model === undefined) return Promise.resolve({ provider: providerId, id: modelId, name: modelId })
    return Promise.resolve({
      provider: providerId,
      id: modelId,
      name: model.name,
      inputModalities: model.images === true ? ['text', 'image'] : ['text'],
      tools: model.tools !== false,
      ...model.contextWindow === undefined ? {} : { context: { contextWindow: model.contextWindow, source: 'configured' as const } },
      ...model.maxOutputTokens === undefined ? {} : { maxOutputTokens: model.maxOutputTokens },
    })
  }

  override stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    return this.owner.run(options)
  }
}

export async function makeLlmContext(scope: TestScope): Promise<Context> {
  const ctx = new Context()
  await ctx.plugin(LlmRuntime)
  scope.onCleanup(() => ctx.fiber.dispose())
  return ctx
}

export interface BrokerHarness {
  readonly broker: SharedModelBroker
  readonly events: Array<{ readonly type: string }>
}

export function makeBroker(
  ctx: Context,
  owner: StickAccessOwner,
  storePath: string,
  options: Partial<SharedModelBrokerOptions> = {},
): BrokerHarness {
  const events: Array<{ readonly type: string }> = []
  const broker = new SharedModelBroker(ctx, {
    storePath,
    owner,
    emit: (event) => { events.push(event) },
    ...options,
  })
  return { broker, events }
}

export interface StickProviderHarness {
  readonly provider: SharedModelStick
  readonly service: FakeStickService
  readonly events: SharedModelStickEvent[]
}

export function makeStickProvider(
  ctx: Context,
  client: StickAccessClient | undefined,
  options: Partial<SharedModelStickOptions> = {},
): StickProviderHarness {
  const service = new FakeStickService(ctx)
  const events: SharedModelStickEvent[] = []
  const provider = new SharedModelStick(ctx, service, {
    emit: (event) => { events.push(event) },
    ...options,
  })
  service.setClient(client)
  return { provider, service, events }
}

export function wrapStream(stream: LinkStream, received: Uint8Array[], sent: Uint8Array[] = []): LinkStream {
  return {
    header: stream.header,
    send: (data) => {
      sent.push(data)
      return stream.send(data)
    },
    end: () => { stream.end() },
    cancel: (reason) => { stream.cancel(reason) },
    signal: stream.signal,
    [Symbol.asyncIterator]: () => {
      const iterator = stream[Symbol.asyncIterator]()
      return {
        next: async () => {
          const result = await iterator.next()
          if (result.done !== true) received.push(result.value)
          return result
        },
        return: async () => {
          if (iterator.return !== undefined) return await iterator.return()
          return { value: undefined, done: true }
        },
      }
    },
  }
}

export function collectChunks(stream: AsyncIterable<StreamChunk>): Promise<StreamChunk[]> {
  return (async () => {
    const chunks: StreamChunk[] = []
    for await (const chunk of stream) chunks.push(chunk)
    return chunks
  })()
}

export function textOf(chunks: readonly StreamChunk[]): string {
  return chunks
    .filter((chunk): chunk is Extract<StreamChunk, { type: 'text-delta' }> => chunk.type === 'text-delta')
    .map(chunk => chunk.text)
    .join('')
}

export function finishOf(chunks: readonly StreamChunk[]): Extract<StreamChunk, { type: 'finish' }> | undefined {
  return chunks.find((chunk): chunk is Extract<StreamChunk, { type: 'finish' }> => chunk.type === 'finish')
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => { setTimeout(resolve, ms) })
}


export type { SecureLink }
