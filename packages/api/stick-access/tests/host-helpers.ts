import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { PairStore, readIdentity } from '@deepseek-ai/dsh-api-peer'
import type { RemoteInvocation } from '@deepseek-ai/dsh-typert-protocol'
import { StickAccessService } from '../src/index.ts'
import { StickAccessStickService, type StickAccessStickConfig } from '../src/stick-service.ts'
import { TestScope, startRelay, type TestRelay } from './helpers.ts'

export function invocation(principal: { readonly kind: string }, namespace: string, method: string): RemoteInvocation {
  const signal = new AbortController().signal
  return {
    service: namespace,
    request: { namespace, method, args: {} },
    signal,
    peer: { principal, signal },
    uplink: () => ({ [Symbol.asyncIterator]: () => ({ next: () => Promise.resolve({ done: true, value: undefined }) }) }),
  } as never
}

export function ownerContext(ctx: Context, namespace: string, method: string): Context {
  return ctx.extend({ invocation: invocation({ kind: 'owner' }, namespace, method) })
}

export function guestContext(ctx: Context, namespace: string, method: string): Context {
  return ctx.extend({ invocation: invocation({ kind: 'guest' }, namespace, method) })
}

export interface FakeSettings {
  readonly state: { relayUrl: string; revision: number }
  describeNamespace(ns: string): { value: { relayUrl: string }; revision: number } | undefined
  mutate(ns: string, ops: readonly { op: string; path: string[]; value?: unknown }[], revision?: number): Promise<void>
}

export function fakeSettings(initial = ''): FakeSettings {
  const state = { relayUrl: initial, revision: 1 }
  return {
    state,
    describeNamespace: ns => ns === 'stick-access' ? { value: { relayUrl: state.relayUrl }, revision: state.revision } : undefined,
    mutate: async (ns, ops) => {
      if (ns !== 'stick-access') throw new Error(`No configurable plugin entry "${ns}"`)
      for (const op of ops) {
        if (op.op === 'set' && op.path[0] === 'relayUrl') state.relayUrl = op.value as string
      }
      state.revision += 1
    },
  }
}

export interface FakeConnections {
  readonly state: { enabled: boolean }
  isRemoteEnabled(): boolean
}

export function fakeConnections(enabled = true): FakeConnections {
  const state = { enabled }
  return { state, isRemoteEnabled: () => state.enabled }
}

export interface OwnerHost {
  readonly relay: TestRelay
  readonly ctx: Context
  readonly service: StickAccessService
  readonly settings: FakeSettings
  readonly connections: FakeConnections
  readonly identityPath: string
  readonly connectionsDir: string
  readonly pairsDir: string
  readonly storeDir: string
  readonly owner: Context
  readonly guest: Context
}

export async function makeOwnerHost(
  scope: TestScope,
  options: { readonly relayUrl?: string; readonly settingsUrl?: string; readonly remoteEnabled?: boolean } = {},
): Promise<OwnerHost> {
  const relay = await startRelay(join(scope.dir, `relay-${String(Math.random())}.json`))
  scope.onCleanup(() => relay.close())
  const connectionsDir = join(scope.dir, `owner-${String(Math.random())}`, 'connections')
  const identityPath = join(connectionsDir, 'identity.json')
  const pairsDir = join(connectionsDir, 'pairs')
  const storeDir = join(scope.dir, `owner-${String(Math.random())}`, 'stick-access')
  const pairStore = new PairStore({ connectionsDir, identityPath, pairsDir })
  const identity = pairStore.identity()
  relay.server.addOwner({ deviceId: identity.deviceId, name: identity.name, ed25519Public: identity.keys.ed25519Public })
  const ctx = new Context()
  scope.onCleanup(() => ctx.fiber.dispose())
  const settings = fakeSettings(options.settingsUrl ?? options.relayUrl ?? relay.url)
  const connections = fakeConnections(options.remoteEnabled ?? true)
  ctx.provide('settings', settings as never)
  ctx.provide('connections', connections as never)
  const service = new StickAccessService(ctx, {
    relayUrl: { get: () => settings.state.relayUrl } as never,
    storeDir,
    connectionsDir,
    identityPath,
    pairsDir,
  })
  return {
    relay,
    ctx,
    service,
    settings,
    connections,
    identityPath,
    connectionsDir,
    pairsDir,
    storeDir,
    owner: ownerContext(ctx, 'stickAccess', 'status'),
    guest: guestContext(ctx, 'stickAccess', 'status'),
  }
}

export interface StickHost {
  readonly ctx: Context
  readonly service: StickAccessStickService
  readonly storeDir: string
  readonly owner: Context
  readonly guest: Context
}

export function makeStickHost(
  scope: TestScope,
  options: StickAccessStickConfig & { readonly storeDir?: string } = {},
): StickHost {
  const storeDir = options.storeDir ?? join(scope.dir, `stick-${String(Math.random())}`, 'stick-access')
  const ctx = new Context()
  scope.onCleanup(() => ctx.fiber.dispose())
  const service = new StickAccessStickService(ctx, { ...options, storeDir })
  return {
    ctx,
    service,
    storeDir,
    owner: ownerContext(ctx, 'stickAccessStick', 'state'),
    guest: guestContext(ctx, 'stickAccessStick', 'state'),
  }
}

export function readOwnerIdentity(identityPath: string) {
  return readIdentity(identityPath)
}
