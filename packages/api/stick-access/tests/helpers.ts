import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { generateDeviceKeys } from '@deepseek-ai/dsh-api-peer'
import { PairStore } from '@deepseek-ai/dsh-api-peer'
import { RelayServer, type RelayAddress, type RelayServerOptions } from '@deepseek-ai/dsh-api-relay/server'
import type { LinkIdentity, SecureLink } from '@deepseek-ai/dsh-api-relay/link'
import { encodeStickCard } from '../src/card.ts'
import { StickAccessOwner, type StickAccessEvent, type StickAccessOwnerOptions } from '../src/owner.ts'
import { StickAccessClient, type StickAccessClientEvent, type StickAccessClientOptions, type StickAccessStatus } from '../src/stick.ts'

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

export async function waitFor<T>(check: () => T | undefined | false, ms = 3000, label = 'condition'): Promise<T> {
  const deadline = Date.now() + ms
  for (;;) {
    const value = check()
    if (value !== undefined && value !== false) return value
    if (Date.now() >= deadline) throw new Error(`timeout: ${label}`)
    await new Promise<void>((resolve) => { setTimeout(resolve, 10) })
  }
}

export async function waitForAsync<T>(check: () => Promise<T | undefined | false>, ms = 3000, label = 'condition'): Promise<T> {
  const deadline = Date.now() + ms
  for (;;) {
    const value = await check()
    if (value !== undefined && value !== false) return value
    if (Date.now() >= deadline) throw new Error(`timeout: ${label}`)
    await new Promise<void>((resolve) => { setTimeout(resolve, 10) })
  }
}

export class TestScope {
  readonly dir = mkdtempSync(join(tmpdir(), 'dsh-stick-access-'))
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
  close(): Promise<void>
}

export async function startRelay(statePath: string, options: Partial<RelayServerOptions> = {}): Promise<TestRelay> {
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
    ...options,
  })
  const address = await server.listen()
  return {
    server,
    address,
    url: `ws://127.0.0.1:${String(address.port)}`,
    close: () => server.close(),
  }
}

export interface OwnerHarness {
  readonly owner: StickAccessOwner
  readonly pairStore: PairStore
  readonly events: StickAccessEvent[]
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
  const storeDir = join(scope.dir, `owner-${randomUUID()}`, 'stick-access')
  const owner = new StickAccessOwner({
    pairStore,
    storeDir,
    relayUrl,
    remoteEnabled: () => true,
    emit: (event) => { events.push(event) },
    relayClient: { reconnect: { initialMs: 10, maxMs: 50, jitter: 0 }, heartbeatTimeoutMs: 1000, signinTimeoutMs: 500 },
    ...options,
  })
  scope.onCleanup(() => { owner.stop() })
  return { owner, pairStore: options.pairStore ?? pairStore, events, storeDir: options.storeDir ?? storeDir }
}

export interface FakeReceiver {
  readonly attached: string[]
  readonly detached: string[]
  readonly attach: (link: SecureLink) => () => void
}

export function makeFakeReceiver(): FakeReceiver {
  const attached: string[] = []
  const detached: string[] = []
  return {
    attached,
    detached,
    attach: (link: SecureLink) => {
      attached.push(link.peer.deviceId)
      return () => { detached.push(link.peer.deviceId) }
    },
  }
}

export interface StickHarness {
  readonly stick: StickAccessClient
  readonly events: StickAccessClientEvent[]
  readonly receiver: FakeReceiver
  readonly identity: LinkIdentity
}

export function makeStick(
  scope: TestScope,
  identity: LinkIdentity,
  invite: string,
  options: Partial<StickAccessClientOptions> = {},
): StickHarness {
  const events: StickAccessClientEvent[] = []
  const receiver = makeFakeReceiver()
  const stick = new StickAccessClient({
    identity,
    invite,
    pcInfo: { pcName: 'Test PC', system: 'Linux test', user: 'tester', softwareVersion: '1.2.3' },
    machineId: async () => ({ ok: true, machineId: 'machine-hash-1' }),
    attachReceiver: receiver.attach,
    emit: (event) => { events.push(event) },
    relayClient: { reconnect: { initialMs: 10, maxMs: 50, jitter: 0 }, heartbeatTimeoutMs: 1000, signinTimeoutMs: 500 },
    reaskDelayMs: 20,
    ...options,
  })
  scope.onCleanup(() => { stick.stop() })
  return { stick, events, receiver, identity }
}

export function waitForStickState(stick: StickAccessClient, state: StickAccessStatus['state'], ms = 3000): Promise<StickAccessStatus> {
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

export async function waitForRelayReady(owner: StickAccessOwner, ms = 3000): Promise<void> {
  await waitFor(() => owner.relayActive, ms, 'owner relay active')
  await withTimeout(owner.whenRelayReady(), ms, 'owner relay ready')
}
