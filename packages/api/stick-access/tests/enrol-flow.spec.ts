/**
 * Enrolment without cards, end to end with a real relay, owner, and stick:
 * the owner writes enrol.json with a one-time secret, the stick proves its
 * card with an HMAC, the owner accepts once, and the normal link and approval
 * start. The secret is removed after use or expiry; a second use is refused
 * and reported; a retry by the same stick key succeeds.
 */
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { PairStore } from '@deepseek-ai/dsh-api-peer'
import { StickAccessClient } from '../src/stick.ts'
import { StickAccessOwner, type StickAccessEvent } from '../src/owner.ts'
import { decodeStickCard } from '../src/card.ts'
import {
  ENROL_FILE_NAME,
  ENROL_TTL_MS,
  EnrolmentStore,
  decodeEnrolment,
  encodeEnrolment,
  hashEnrolSecret,
  newEnrolSecret,
  type AcceptedEnrolmentStick,
  type StickEnrolment,
} from '../src/enrol.ts'
import {
  TestScope,
  makeIdentity,
  startRelay,
  waitFor,
  waitForAsync,
  waitForRelayReady,
  waitForStickState,
  type TestRelay,
} from './helpers.ts'
import { makeStickHost } from './host-helpers.ts'

const scopes: TestScope[] = []
afterEach(async () => {
  for (const scope of scopes.splice(0)) await scope.close()
})

function scope(): TestScope {
  const created = new TestScope()
  scopes.push(created)
  return created
}

interface OwnerSetup {
  readonly owner: StickAccessOwner
  readonly pairStore: PairStore
  readonly storeDir: string
  readonly events: StickAccessEvent[]
  readonly identity: ReturnType<PairStore['identity']>
}

function makeOwnerAt(
  s: TestScope,
  relay: TestRelay,
  options: {
    readonly pairStore?: PairStore
    readonly storeDir?: string
    readonly now?: () => number
    readonly protocol?: number
  } = {},
): OwnerSetup {
  const connectionsDir = join(s.dir, `owner-${randomUUID()}`, 'connections')
  const pairStore = options.pairStore ?? new PairStore({
    connectionsDir,
    identityPath: join(connectionsDir, 'identity.json'),
    pairsDir: join(connectionsDir, 'pairs'),
  })
  const identity = pairStore.identity()
  if (!relay.server.devices().some(device => device.deviceId === identity.deviceId)) {
    relay.server.addOwner({ deviceId: identity.deviceId, name: identity.name, ed25519Public: identity.keys.ed25519Public })
  }
  const storeDir = options.storeDir ?? join(s.dir, `owner-${randomUUID()}`, 'stick-access')
  const events: StickAccessEvent[] = []
  const owner = new StickAccessOwner({
    pairStore,
    storeDir,
    relayUrl: relay.url,
    remoteEnabled: () => true,
    emit: (event) => { events.push(event) },
    relayClient: {
      reconnect: { initialMs: 10, maxMs: 50, jitter: 0 },
      heartbeatTimeoutMs: 1000,
      signinTimeoutMs: 500,
      ...(options.protocol === undefined ? {} : { protocol: options.protocol }),
    },
    ...(options.now === undefined ? {} : { now: options.now }),
  })
  s.onCleanup(() => { owner.stop() })
  owner.start()
  return { owner, pairStore, storeDir, events, identity }
}

async function startOwner(s: TestScope, relay: TestRelay, options: Parameters<typeof makeOwnerAt>[2] = {}): Promise<OwnerSetup> {
  const setup = makeOwnerAt(s, relay, options)
  await waitForRelayReady(setup.owner)
  return setup
}

function folder(s: TestScope, name = 'stick-data'): string {
  const dir = join(s.dir, `${name}-${randomUUID()}`)
  mkdirSync(dir, { recursive: true })
  return dir
}

function acceptedFor(identity: ReturnType<typeof makeIdentity>, now = 1000): AcceptedEnrolmentStick {
  return {
    deviceId: identity.deviceId,
    name: identity.name,
    x25519: identity.keys.x25519Public,
    ed25519: identity.keys.ed25519Public,
    fingerprint: 'fingerprint',
    acceptedAt: now,
  }
}

function stickClient(
  s: TestScope,
  identity: ReturnType<typeof makeIdentity>,
  enrolment: StickEnrolment,
  options: { readonly onDone?: () => void; readonly onFailed?: (reason: string) => void } = {},
): StickAccessClient {
  const client = new StickAccessClient({
    identity,
    enrolment,
    pcInfo: { pcName: 'Test PC', system: 'Linux test', user: 'tester', softwareVersion: '1.2.3' },
    machineId: async () => ({ ok: true, machineId: 'machine-enrol' }),
    attachReceiver: () => () => {},
    ...(options.onDone === undefined ? {} : { onEnrolmentDone: options.onDone }),
    ...(options.onFailed === undefined ? {} : { onEnrolmentFailed: options.onFailed }),
    relayClient: { reconnect: { initialMs: 10, maxMs: 50, jitter: 0 }, heartbeatTimeoutMs: 1000, signinTimeoutMs: 500 },
    reaskDelayMs: 20,
  })
  s.onCleanup(() => { client.stop() })
  return client
}

describe('prepareStick', () => {
  it('writes enrol.json with mode 0600 and keeps the secret only on the owner and stick', async () => {
    const s = scope()
    const relay = await startRelay(join(s.dir, 'relay.json'))
    s.onCleanup(() => relay.close())
    const { owner, storeDir } = await startOwner(s, relay)
    const dir = folder(s)
    const result = await owner.prepareStick(dir)
    expect(Object.keys(result).sort()).toEqual(['expiresAt', 'path'])
    expect(result.path).toBe(join(dir, ENROL_FILE_NAME))
    expect(result.expiresAt).toBeGreaterThan(Date.now() + ENROL_TTL_MS - 60_000)
    expect(statSync(result.path).mode & 0o777).toBe(0o600)
    const enrolment = decodeEnrolment(readFileSync(result.path, 'utf8'))
    expect(enrolment.relayUrl).toBe(relay.url)
    expect(enrolment.owner.deviceId).toBe(owner.ownerCard().length > 0 ? decodeStickCard(owner.ownerCard().replace('enpoi-stick-owner:v1:', 'enpoi-stick:v1:')).deviceId : '')
    expect(enrolment.secret).toHaveLength(43)
    const hash = hashEnrolSecret(enrolment.secret)
    const relayState = readFileSync(join(s.dir, 'relay.json'), 'utf8')
    expect(relayState).toContain(hash)
    expect(relayState).not.toContain(enrolment.secret)
    const storePath = join(storeDir, 'enrolments.json')
    expect(statSync(storePath).mode & 0o777).toBe(0o600)
    const storeText = readFileSync(storePath, 'utf8')
    expect(storeText).toContain(enrolment.secret)
    expect(owner.enrolmentCount).toBe(1)
    expect(owner.lastEnrolError).toBeUndefined()
  })

  it('rejects a folder that is not a directory and a missing relay', async () => {
    const s = scope()
    const relay = await startRelay(join(s.dir, 'relay.json'))
    s.onCleanup(() => relay.close())
    const { owner } = await startOwner(s, relay)
    const file = join(s.dir, 'not-a-folder')
    writeFileSync(file, 'x')
    await expect(owner.prepareStick(file)).rejects.toThrow(/not a directory/)
    const stopped = new StickAccessOwner({
      pairStore: new PairStore({
        connectionsDir: join(s.dir, 'stopped', 'connections'),
        identityPath: join(s.dir, 'stopped', 'connections', 'identity.json'),
        pairsDir: join(s.dir, 'stopped', 'connections', 'pairs'),
      }),
      storeDir: join(s.dir, 'stopped', 'stick-access'),
      relayUrl: relay.url,
      remoteEnabled: () => true,
    })
    s.onCleanup(() => { stopped.stop() })
    await expect(stopped.prepareStick(folder(s))).rejects.toThrow(/relay is not connected/)
  })
  it('refuses to prepare a stick when the relay is too old', async () => {
    const s = scope()
    const relay = await startRelay(join(s.dir, 'relay.json'))
    s.onCleanup(() => relay.close())
    const { owner } = await startOwner(s, relay, { protocol: 1 })
    await expect(owner.prepareStick(folder(s))).rejects.toThrow(/relay is too old for enrolment; update the relay first/)
  })
})

describe('enrolment flow', () => {
  it('enrols a stick service, deletes enrol.json, and starts the normal approval', async () => {
    const s = scope()
    const relay = await startRelay(join(s.dir, 'relay.json'))
    s.onCleanup(() => relay.close())
    const { owner, storeDir } = await startOwner(s, relay)
    const dir = folder(s)
    const prepared = await owner.prepareStick(dir)
    const enrolment = decodeEnrolment(readFileSync(prepared.path, 'utf8'))
    const hash = hashEnrolSecret(enrolment.secret)
    const stick = makeStickHost(s, {
      dataDir: dir,
      storeDir: join(dir, 'home', 'stick-access'),
      machineId: async () => ({ ok: true, machineId: 'machine-enrol' }),
      pcInfo: { pcName: 'Stick PC', system: 'Linux', user: 'tester', softwareVersion: '1.0' },
      relayClient: { reconnect: { initialMs: 10, maxMs: 50, jitter: 0 }, heartbeatTimeoutMs: 1000, signinTimeoutMs: 500 },
    })
    const pending = await waitForAsync(async () => owner.listPending()[0], 5000, 'pending request')
    await waitForAsync(async () => existsSync(join(dir, ENROL_FILE_NAME)) ? undefined : true, 5000, 'enrol.json removal')
    const stickCard = decodeStickCard(stick.owner.stickAccessStick.card())
    expect(pending.stickId).toBe(stickCard.deviceId)
    const state = stick.owner.stickAccessStick.state()
    expect(state.hasEnrolment).toBe(true)
    expect(state.enrolment).toBe('done')
    expect(state.hasInvite).toBe(true)
    expect(state.lastError).toBeUndefined()
    expect(existsSync(join(dir, ENROL_FILE_NAME))).toBe(false)
    expect(existsSync(join(dir, 'home', 'stick-access', 'invite.txt'))).toBe(true)
    const store = JSON.parse(readFileSync(join(storeDir, 'enrolments.json'), 'utf8')) as {
      enrolments: Array<{ hash: string; secret?: string; accepted?: { deviceId: string } }>
    }
    const record = store.enrolments.find(entry => entry.hash === hash)
    expect(record?.secret).toBeUndefined()
    expect(record?.accepted?.deviceId).toBe(stickCard.deviceId)
    const relayState = JSON.parse(readFileSync(join(s.dir, 'relay.json'), 'utf8')) as {
      enrolments: unknown[]
      usedEnrolments: Array<{ hash: string; deviceId: string }>
    }
    expect(relayState.enrolments).toEqual([])
    expect(relayState.usedEnrolments.some(entry => entry.hash === hash && entry.deviceId === stickCard.deviceId)).toBe(true)
    await owner.approve(pending.stickId, { linkId: pending.linkId })
    await waitFor(() => stick.owner.stickAccessStick.state().state === 'approved', 5000, 'stick approved')
  })

  it('refuses a second use with another stick key and reports it on the owner', async () => {
    const s = scope()
    const relay = await startRelay(join(s.dir, 'relay.json'))
    s.onCleanup(() => relay.close())
    const { owner, events } = await startOwner(s, relay)
    const dir = folder(s)
    const prepared = await owner.prepareStick(dir)
    const enrolText = readFileSync(prepared.path, 'utf8')
    const first = makeStickHost(s, {
      dataDir: dir,
      storeDir: join(dir, 'home', 'stick-access'),
      machineId: async () => ({ ok: true, machineId: 'machine-enrol' }),
      relayClient: { reconnect: { initialMs: 10, maxMs: 50, jitter: 0 }, heartbeatTimeoutMs: 1000, signinTimeoutMs: 500 },
    })
    await waitForAsync(async () => owner.listPending()[0], 5000, 'first pending')
    const firstCard = decodeStickCard(first.owner.stickAccessStick.card())
    await first.ctx.fiber.dispose()

    const dir2 = folder(s, 'stick-two')
    writeFileSync(join(dir2, ENROL_FILE_NAME), enrolText)
    const second = makeStickHost(s, {
      dataDir: dir2,
      storeDir: join(dir2, 'home', 'stick-access'),
      machineId: async () => ({ ok: true, machineId: 'machine-enrol' }),
      relayClient: { reconnect: { initialMs: 10, maxMs: 50, jitter: 0 }, heartbeatTimeoutMs: 1000, signinTimeoutMs: 500 },
    })
    const secondCard = decodeStickCard(second.owner.stickAccessStick.card())
    expect(secondCard.deviceId).not.toBe(firstCard.deviceId)
    await waitFor(() => second.owner.stickAccessStick.state().enrolment === 'failed', 5000, 'second enrolment failed')
    const state = second.owner.stickAccessStick.state()
    expect(state.lastError).toContain('enrol-used')
    await waitFor(() => events.some(event => event.type === 'enrol-reused'), 3000, 'owner reuse report')
    expect(owner.lastEnrolError).toContain('second use refused')
    expect(owner.listSticks().some(stick => stick.deviceId === secondCard.deviceId)).toBe(false)
  })

  it('retries the same stick key after the owner accepted but the relay did not confirm', async () => {
    const s = scope()
    const relay = await startRelay(join(s.dir, 'relay.json'))
    s.onCleanup(() => relay.close())
    const first = await startOwner(s, relay)
    const dir = folder(s)
    const prepared = await first.owner.prepareStick(dir)
    const enrolment = decodeEnrolment(readFileSync(prepared.path, 'utf8'))
    const hash = hashEnrolSecret(enrolment.secret)
    const stick = makeIdentity('stick')
    first.owner.stop()
    const store = new EnrolmentStore({ path: join(first.storeDir, 'enrolments.json') })
    const record = store.findByHash(hash)
    expect(record?.secret).toBe(enrolment.secret)
    await store.accept(record!.id, acceptedFor(stick))
    const restarted = await startOwner(s, relay, { pairStore: first.pairStore, storeDir: first.storeDir })
    const client = stickClient(s, stick, enrolment)
    client.start()
    await waitForStickState(client, 'waiting', 5000)
    expect(restarted.owner.listSticks().some(entry => entry.deviceId === stick.deviceId)).toBe(true)
    const after = JSON.parse(readFileSync(join(first.storeDir, 'enrolments.json'), 'utf8')) as {
      enrolments: Array<{ hash: string; secret?: string; accepted?: { deviceId: string } }>
    }
    const stored = after.enrolments.find(entry => entry.hash === hash)
    expect(stored?.secret).toBeUndefined()
    expect(stored?.accepted?.deviceId).toBe(stick.deviceId)
  })

  it('refuses a different stick key after the owner accepted but the relay did not confirm', async () => {
    const s = scope()
    const relay = await startRelay(join(s.dir, 'relay.json'))
    s.onCleanup(() => relay.close())
    const first = await startOwner(s, relay)
    const dir = folder(s)
    const prepared = await first.owner.prepareStick(dir)
    const enrolment = decodeEnrolment(readFileSync(prepared.path, 'utf8'))
    const hash = hashEnrolSecret(enrolment.secret)
    const acceptedStick = makeIdentity('stick-a')
    first.owner.stop()
    const store = new EnrolmentStore({ path: join(first.storeDir, 'enrolments.json') })
    const record = store.findByHash(hash)
    await store.accept(record!.id, acceptedFor(acceptedStick))
    const restarted = await startOwner(s, relay, { pairStore: first.pairStore, storeDir: first.storeDir })
    const other = makeIdentity('stick-b')
    const client = stickClient(s, other, enrolment)
    client.start()
    const status = await waitFor(() => {
      const current = client.status()
      return current.state === 'disconnected' && current.reason !== undefined ? current : undefined
    }, 3000, 'other key refused')
    expect(status.reason).toBe('used')
    expect(restarted.owner.lastEnrolError).toContain('already used by another stick key')
    expect(restarted.owner.listSticks().some(entry => entry.deviceId === other.deviceId)).toBe(false)
  })

  it('removes the secret after expiry', async () => {
    const s = scope()
    let clock = 1000
    const relay = await startRelay(join(s.dir, 'relay.json'), { now: () => clock })
    s.onCleanup(() => relay.close())
    const first = await startOwner(s, relay, { now: () => clock })
    const dir = folder(s)
    await first.owner.prepareStick(dir)
    const storePath = join(first.storeDir, 'enrolments.json')
    expect(readFileSync(storePath, 'utf8')).toContain('"secret"')
    first.owner.stop()
    clock += ENROL_TTL_MS + 1
    const restarted = await startOwner(s, relay, { pairStore: first.pairStore, storeDir: first.storeDir, now: () => clock })
    await waitForAsync(async () => {
      const raw = JSON.parse(readFileSync(storePath, 'utf8')) as { enrolments: unknown[] }
      return raw.enrolments.length === 0
    }, 3000, 'expired enrolment pruned')
    expect(restarted.owner.enrolmentCount).toBe(0)
    expect(readFileSync(storePath, 'utf8')).not.toContain('"secret"')
  })

  it('does not block start and retries in the background when the relay is offline', async () => {
    const s = scope()
    const statePath = join(s.dir, 'relay.json')
    const probe = await startRelay(statePath)
    const port = probe.address.port
    const connectionsDir = join(s.dir, 'owner-connections')
    const pairStore = new PairStore({
      connectionsDir,
      identityPath: join(connectionsDir, 'identity.json'),
      pairsDir: join(connectionsDir, 'pairs'),
    })
    const ownerIdentity = pairStore.identity()
    probe.server.addOwner({ deviceId: ownerIdentity.deviceId, name: ownerIdentity.name, ed25519Public: ownerIdentity.keys.ed25519Public })
    const storeDir = join(s.dir, 'owner-store')
    const firstOwner = new StickAccessOwner({
      pairStore,
      storeDir,
      relayUrl: probe.url,
      remoteEnabled: () => true,
      relayClient: { reconnect: { initialMs: 10, maxMs: 50, jitter: 0 }, heartbeatTimeoutMs: 1000, signinTimeoutMs: 500 },
    })
    firstOwner.start()
    await waitForRelayReady(firstOwner)
    const dir = folder(s)
    await firstOwner.prepareStick(dir)
    firstOwner.stop()
    await probe.close()

    const started = performance.now()
    const stick = makeStickHost(s, {
      dataDir: dir,
      storeDir: join(dir, 'home', 'stick-access'),
      machineId: async () => ({ ok: true, machineId: 'machine-enrol' }),
      relayClient: { reconnect: { initialMs: 10, maxMs: 50, jitter: 0 }, heartbeatTimeoutMs: 1000, signinTimeoutMs: 500 },
    })
    expect(performance.now() - started).toBeLessThan(500)
    const offline = stick.owner.stickAccessStick.state()
    expect(offline.hasEnrolment).toBe(true)
    expect(offline.enrolment).toBe('pending')
    expect(offline.state).toBe('disconnected')
    expect(offline.relayState).toBeDefined()

    const relay = await startRelay(statePath, { port })
    s.onCleanup(() => relay.close())
    const owner = new StickAccessOwner({
      pairStore,
      storeDir,
      relayUrl: relay.url,
      remoteEnabled: () => true,
      relayClient: { reconnect: { initialMs: 10, maxMs: 50, jitter: 0 }, heartbeatTimeoutMs: 1000, signinTimeoutMs: 500 },
    })
    s.onCleanup(() => { owner.stop() })
    owner.start()
    await waitForRelayReady(owner)
    const pending = await waitForAsync(async () => owner.listPending()[0], 5000, 'pending after relay returns')
    expect(pending.stickId).toBe(decodeStickCard(stick.owner.stickAccessStick.card()).deviceId)
  })

  it('refuses enrolment for a blocked stick', async () => {
    const s = scope()
    const relay = await startRelay(join(s.dir, 'relay.json'))
    s.onCleanup(() => relay.close())
    const { owner } = await startOwner(s, relay)
    const dir = folder(s)
    const prepared = await owner.prepareStick(dir)
    const enrolment = decodeEnrolment(readFileSync(prepared.path, 'utf8'))
    const stick = makeIdentity('blocked-stick')
    await owner.blockStick(stick.deviceId)
    const client = stickClient(s, stick, enrolment)
    client.start()
    const status = await waitFor(() => {
      const current = client.status()
      return current.state === 'disconnected' && current.reason !== undefined ? current : undefined
    }, 3000, 'blocked refused')
    expect(status.reason).toBe('blocked')
    expect(owner.lastEnrolError).toContain('stick is blocked')
    expect(owner.listSticks().some(entry => entry.deviceId === stick.deviceId)).toBe(false)
  })

  it('marks an expired enrol.json as failed without connecting', async () => {
    const s = scope()
    const dir = folder(s)
    const ownerIdentity = makeIdentity('owner')
    const enrolment: StickEnrolment = {
      version: 1,
      relayUrl: 'ws://127.0.0.1:1',
      owner: {
        version: 1,
        deviceId: ownerIdentity.deviceId,
        name: ownerIdentity.name,
        x25519: ownerIdentity.keys.x25519Public,
        ed25519: ownerIdentity.keys.ed25519Public,
      },
      secret: newEnrolSecret(),
      expiresAt: Date.now() - 1,
    }
    writeFileSync(join(dir, ENROL_FILE_NAME), encodeEnrolment(enrolment))
    const stick = makeStickHost(s, {
      dataDir: dir,
      storeDir: join(dir, 'home', 'stick-access'),
      machineId: async () => ({ ok: true, machineId: 'machine-enrol' }),
    })
    const state = stick.owner.stickAccessStick.state()
    expect(state.enrolment).toBe('failed')
    expect(state.lastError).toBe('enrolment-expired')
    expect(stick.service.client).toBeDefined()
  })
})
