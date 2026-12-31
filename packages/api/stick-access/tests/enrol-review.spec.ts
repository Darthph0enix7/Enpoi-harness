/** Faults found in review: what the relay learns, and preparing a used stick again. */
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { PairStore } from '@deepseek-ai/dsh-api-peer'
import { StickAccessOwner } from '../src/owner.ts'
import { decodeEnrolment, encodeEnrolment } from '../src/enrol.ts'
import { TestScope, startRelay, waitFor, waitForRelayReady, type TestRelay } from './helpers.ts'
import { makeStickHost } from './host-helpers.ts'

const scopes: TestScope[] = []
afterEach(async () => {
  vi.restoreAllMocks()
  for (const scope of scopes.splice(0)) await scope.close()
})

const relayClient = { reconnect: { initialMs: 10, maxMs: 50, jitter: 0 }, heartbeatTimeoutMs: 1000, signinTimeoutMs: 500 }

async function setup(): Promise<{ s: TestScope; relay: TestRelay; dir: string }> {
  const s = new TestScope()
  scopes.push(s)
  const relay = await startRelay(join(s.dir, 'relay.json'))
  s.onCleanup(() => relay.close())
  const dir = join(s.dir, 'stick')
  mkdirSync(dir)
  return { s, relay, dir }
}

async function startOwner(s: TestScope, relay: TestRelay): Promise<StickAccessOwner> {
  const root = join(s.dir, `owner-${randomUUID()}`)
  const connectionsDir = join(root, 'connections')
  const pairStore = new PairStore({
    connectionsDir, identityPath: join(connectionsDir, 'identity.json'), pairsDir: join(connectionsDir, 'pairs'),
  })
  const identity = pairStore.identity()
  relay.server.addOwner({ deviceId: identity.deviceId, name: identity.name, ed25519Public: identity.keys.ed25519Public })
  const owner = new StickAccessOwner({
    pairStore, storeDir: join(root, 'stick-access'), relayUrl: relay.url, remoteEnabled: () => true, emit: () => {}, relayClient,
  })
  s.onCleanup(() => { owner.stop() })
  owner.start()
  await waitForRelayReady(owner)
  return owner
}

function startStick(s: TestScope, dir: string) {
  return makeStickHost(s, {
    dataDir: dir,
    storeDir: join(dir, 'home', 'stick-access'),
    machineId: async () => ({ ok: true, machineId: 'machine-enrol' }),
    relayClient,
  })
}

describe('enrolment review', () => {
  it('never shows the relay the secret that keys the card proof', async () => {
    const { s, relay, dir } = await setup()
    const owner = await startOwner(s, relay)
    const { secret } = decodeEnrolment(readFileSync((await owner.prepareStick(dir)).path, 'utf8'))
    const signin = vi.spyOn(relay.server as unknown as { handleSignin(conn: unknown, frame: unknown): void }, 'handleSignin')
    startStick(s, dir)
    await waitFor(() => owner.listPending()[0], 5000, 'pending request')
    const frames = signin.mock.calls.map(call => JSON.stringify(call[1]))
    expect(frames.length).toBeGreaterThan(0)
    expect(frames.some(frame => frame.includes(secret))).toBe(false)
  })

  it('enrols a used stick again with a new server, although the relay still knows it', async () => {
    const { s, relay, dir } = await setup()
    const first = await startOwner(s, relay)
    await first.prepareStick(dir)
    const before = startStick(s, dir)
    await waitFor(() => first.listPending()[0], 5000, 'first pending')
    await before.ctx.fiber.dispose()
    const second = await startOwner(s, relay)
    await second.prepareStick(dir)
    startStick(s, dir)
    await waitFor(() => second.listPending()[0], 5000, 'pending on the new server')
    expect(second.listSticks()).toHaveLength(1)
  })

  it('keeps the old server when the new enrolment is refused', async () => {
    const { s, relay, dir } = await setup()
    const first = await startOwner(s, relay)
    await first.prepareStick(dir)
    const before = startStick(s, dir)
    await waitFor(() => first.listPending()[0], 5000, 'first pending')
    await before.ctx.fiber.dispose()
    await waitFor(() => first.listPending().length === 0, 5000, 'first request gone')
    const second = await startOwner(s, relay)
    const path = (await second.prepareStick(dir)).path
    writeFileSync(path, encodeEnrolment({ ...decodeEnrolment(readFileSync(path, 'utf8')), expiresAt: 1 }))
    startStick(s, dir)
    await waitFor(() => first.listPending()[0], 5000, 'back on the first server')
    expect(existsSync(path)).toBe(false)
    expect(second.listSticks()).toHaveLength(0)
  })
})
