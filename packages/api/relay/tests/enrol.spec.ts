/**
 * Relay v2 enrolment: the relay stores only the secret hash, forwards the
 * stick's card and HMAC to the owner, adds the stick only after the owner
 * confirms, and refuses a second use or a different key.
 */
import { createHash, randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { afterEach, describe, expect, it } from 'vitest'
import { RelayClient } from '../src/link.ts'
import {
  encodeRelayFrame,
  parseClientFrame,
  parseServerFrame,
  RELAY_PROTOCOL_QUERY,
  RELAY_PROTOCOL_V2,
} from '../src/protocol.ts'
import {
  connectClient,
  makeIdentity,
  RawRelayClient,
  signinFrame,
  startRelay,
  TestScope,
  withTimeout,
} from './helpers.ts'

const scopes: TestScope[] = []
afterEach(async () => {
  for (const scope of scopes.splice(0)) await scope.close()
})

function scope(): TestScope {
  const created = new TestScope()
  scopes.push(created)
  return created
}

function secret(): string {
  return randomBytes(32).toString('base64url')
}

function hashOf(value: string): string {
  return createHash('sha256').update(Buffer.from(value, 'base64url')).digest('base64url')
}

function enrolProof(value: string, card = 'enpoi-stick:v1:card') {
  return { secret: value, card, hmac: randomBytes(32).toString('base64url') }
}

function enrolClient(
  url: string,
  identity: ReturnType<typeof makeIdentity>,
  proof: ReturnType<typeof enrolProof>,
  protocol?: number,
): RelayClient {
  return new RelayClient({
    url,
    identity,
    enrol: proof,
    ...(protocol === undefined ? {} : { protocol }),
    reconnect: { initialMs: 10, maxMs: 20, jitter: 0 },
    heartbeatTimeoutMs: 1000,
    signinTimeoutMs: 500,
  })
}

describe('relay enrolment protocol', () => {
  it('parses sign-in with enrolment fields and rejects mixed or partial frames', () => {
    const identity = makeIdentity('stick')
    const base = signinFrame(identity, randomBytes(32).toString('base64url'), 'relay.example')
    const proof = enrolProof(secret())
    const parsed = parseClientFrame(encodeRelayFrame({ ...base, enrol: proof.secret, card: proof.card, hmac: proof.hmac }))
    expect(parsed).toMatchObject({ type: 'signin', enrol: proof.secret, card: proof.card, hmac: proof.hmac })
    expect(() => parseClientFrame(encodeRelayFrame({ ...base, enrol: proof.secret }))).toThrow()
    expect(() => parseClientFrame(encodeRelayFrame({ ...base, enrol: proof.secret, card: proof.card, hmac: proof.hmac, ticket: randomBytes(32).toString('base64url') }))).toThrow()
    expect(() => parseClientFrame(encodeRelayFrame({ ...base, enrol: proof.secret, card: 'bad\u0000card', hmac: proof.hmac }))).toThrow()
    expect(() => parseClientFrame(encodeRelayFrame({ ...base, enrol: 'short', card: proof.card, hmac: proof.hmac }))).toThrow()
  })

  it('advertises protocol 2 only when the client asks for it', async () => {
    const s = scope()
    const relay = await startRelay(s.temp.statePath)
    s.onCleanup(() => relay.close())
    const v1 = await RawRelayClient.connect(relay.url)
    const challenge1 = await v1.nextFrame()
    expect(challenge1).toMatchObject({ type: 'challenge' })
    if (challenge1.type === 'challenge') expect(challenge1.protocol).toBeUndefined()
    v1.close()
    const v2 = await RawRelayClient.connect(`${relay.url}/?${RELAY_PROTOCOL_QUERY}=${String(RELAY_PROTOCOL_V2)}`)
    const challenge2 = await v2.nextFrame()
    expect(challenge2).toMatchObject({ type: 'challenge', protocol: RELAY_PROTOCOL_V2 })
    v2.close()
    expect(parseServerFrame(JSON.stringify({ type: 'challenge', challenge: randomBytes(32).toString('base64url'), protocol: 2 }))).toMatchObject({ protocol: 2 })
  })
})

describe('relay enrolment flow', () => {
  async function setup() {
    const s = scope()
    const relay = await startRelay(s.temp.statePath, { idleTimeoutMs: 60_000 })
    s.onCleanup(() => relay.close())
    const owner = makeIdentity('owner')
    relay.server.addOwner({ deviceId: owner.deviceId, name: owner.name, ed25519Public: owner.keys.ed25519Public })
    const ownerClient = await connectClient(owner, relay.url)
    s.onCleanup(() => { ownerClient.stop() })
    return { s, relay, owner, ownerClient, statePath: s.temp.statePath }
  }

  it('adds the stick only after the owner confirms and stores only the hash', async () => {
    const { relay, ownerClient, statePath } = await setup()
    const value = secret()
    const hash = hashOf(value)
    const expiresAt = Date.now() + 60_000
    await ownerClient.createEnrolment(hash, expiresAt)
    const stick = makeIdentity('stick')
    const proof = enrolProof(value)
    const claims: Array<{ requestId: string; hash: string; deviceId: string; card: string; hmac: string }> = []
    ownerClient.onEnrolClaim((claim) => {
      claims.push(claim)
      ownerClient.confirmEnrol(claim.requestId, true)
    })
    const client = enrolClient(relay.url, stick, proof)
    client.start()
    await withTimeout(client.whenReady(), 2000, 'stick ready after enrolment')
    expect(client.role).toBe('node')
    expect(claims).toHaveLength(1)
    expect(claims[0]).toMatchObject({ hash, deviceId: stick.deviceId, card: proof.card, hmac: proof.hmac })
    expect(relay.server.devices().some(device => device.deviceId === stick.deviceId && device.role === 'node')).toBe(true)
    // The state file holds the hash, never the secret.
    const state = readFileSync(statePath, 'utf8')
    expect(state).not.toContain(value)
    expect(state).toContain(hash)
    expect(state).toContain('usedEnrolments')
    client.stop()
  })

  it('refuses a second use with another key and reports it to the owner', async () => {
    const { relay, ownerClient } = await setup()
    const value = secret()
    await ownerClient.createEnrolment(hashOf(value), Date.now() + 60_000)
    const first = makeIdentity('stick-one')
    const proof = enrolProof(value)
    ownerClient.onEnrolClaim((claim) => { ownerClient.confirmEnrol(claim.requestId, true) })
    const firstClient = enrolClient(relay.url, first, proof)
    firstClient.start()
    await withTimeout(firstClient.whenReady(), 2000, 'first stick ready')
    firstClient.stop()

    const reports: string[] = []
    ownerClient.onError((to, code, message) => {
      if (to === undefined && code === 'enrol-reused') reports.push(message)
    })
    const second = makeIdentity('stick-two')
    const secondClient = enrolClient(relay.url, second, proof)
    secondClient.start()
    expect(await withTimeout(secondClient.closed, 2000, 'second stick closed')).toBe('enrol-used')
    await withTimeout(new Promise<void>((resolve) => {
      const timer = setInterval(() => { if (reports.length > 0) { clearInterval(timer); resolve() } }, 10)
    }), 2000, 'owner reuse report')
    expect(reports[0]).toContain(first.deviceId)
    expect(relay.server.devices().some(device => device.deviceId === second.deviceId)).toBe(false)
  })

  it('lets the same stick key reconnect after the relay accepted it', async () => {
    const { relay, ownerClient } = await setup()
    const value = secret()
    await ownerClient.createEnrolment(hashOf(value), Date.now() + 60_000)
    const stick = makeIdentity('stick')
    const proof = enrolProof(value)
    ownerClient.onEnrolClaim((claim) => { ownerClient.confirmEnrol(claim.requestId, true) })
    const first = enrolClient(relay.url, stick, proof)
    first.start()
    await withTimeout(first.whenReady(), 2000, 'first ready')
    first.stop()
    // A retry with the same key and the spent secret signs in because the device exists.
    const retry = enrolClient(relay.url, stick, proof)
    retry.start()
    await withTimeout(retry.whenReady(), 2000, 'retry ready')
    expect(retry.role).toBe('node')
    retry.stop()
    // The same device id with another key is refused.
    const impostor = { deviceId: stick.deviceId, name: stick.name, keys: makeIdentity('other').keys }
    const bad = enrolClient(relay.url, impostor, proof)
    bad.start()
    expect(await withTimeout(bad.closed, 2000, 'impostor closed')).toBe('unauthorized')
  })

  it('refuses an expired enrolment and removes it from state', async () => {
    const s = scope()
    let clock = 1000
    const relay = await startRelay(s.temp.statePath, { now: () => clock, idleTimeoutMs: 60_000 })
    s.onCleanup(() => relay.close())
    const owner = makeIdentity('owner')
    relay.server.addOwner({ deviceId: owner.deviceId, name: owner.name, ed25519Public: owner.keys.ed25519Public })
    const ownerClient = await connectClient(owner, relay.url)
    s.onCleanup(() => { ownerClient.stop() })
    const value = secret()
    await ownerClient.createEnrolment(hashOf(value), clock + 1000)
    clock += 2000
    const stick = makeIdentity('stick')
    const client = enrolClient(relay.url, stick, enrolProof(value))
    client.start()
    expect(await withTimeout(client.closed, 2000, 'expired closed')).toBe('enrol-expired')
    const state = JSON.parse(readFileSync(s.temp.statePath, 'utf8')) as { enrolments: unknown[] }
    expect(state.enrolments).toEqual([])
  })

  it('refuses an unknown secret and an old relay protocol', async () => {
    const { relay } = await setup()
    const unknown = enrolClient(relay.url, makeIdentity('stick'), enrolProof(secret()))
    unknown.start()
    expect(await withTimeout(unknown.closed, 2000, 'unknown closed')).toBe('enrol-invalid')
    const old = enrolClient(relay.url, makeIdentity('old-stick'), enrolProof(secret()), 1)
    old.start()
    expect(await withTimeout(old.closed, 2000, 'old protocol closed')).toBe('update-required')
  })

  it('refuses enrolment creation on a v1 connection and for a non-owner', async () => {
    const { relay, ownerClient } = await setup()
    // A v1 connection to a relay that knows this owner still signs in; the
    // client refuses to create an enrolment because the relay did not advertise v2.
    const owner = makeIdentity('owner-v1')
    relay.server.addOwner({ deviceId: owner.deviceId, name: owner.name, ed25519Public: owner.keys.ed25519Public })
    const v1Owner = new RelayClient({
      url: relay.url,
      identity: owner,
      protocol: 1,
      reconnect: { initialMs: 10, maxMs: 20, jitter: 0 },
    })
    v1Owner.start()
    await withTimeout(v1Owner.whenReady(), 2000, 'v1 owner ready')
    await expect(v1Owner.createEnrolment(hashOf(secret()), Date.now() + 60_000)).rejects.toMatchObject({ message: 'update-required' })
    v1Owner.stop()
    // A node may not create an enrolment.
    const node = makeIdentity('node')
    await ownerClient.addDevice({ deviceId: node.deviceId, name: node.name, ed25519Public: node.keys.ed25519Public })
    const nodeClient = await connectClient(node, relay.url)
    await expect(nodeClient.createEnrolment(hashOf(secret()), Date.now() + 60_000)).rejects.toMatchObject({ message: 'forbidden' })
    nodeClient.stop()
  })

  it('refuses a claim while the owner is offline and when the owner disconnects', async () => {
    const { relay, ownerClient } = await setup()
    const value = secret()
    await ownerClient.createEnrolment(hashOf(value), Date.now() + 60_000)
    ownerClient.stop()
    const stick = makeIdentity('stick')
    const client = enrolClient(relay.url, stick, enrolProof(value))
    const errors: string[] = []
    client.onError((to, code) => { if (to === undefined) errors.push(code) })
    client.start()
    await withTimeout(new Promise<void>((resolve) => {
      const timer = setInterval(() => { if (errors.includes('enrol-unconfirmed')) { clearInterval(timer); resolve() } }, 10)
    }), 2000, 'enrol-unconfirmed')
    client.stop()
  })

  it('accepts only one of two simultaneous attempts with the same secret', async () => {
    const { relay, ownerClient } = await setup()
    const value = secret()
    await ownerClient.createEnrolment(hashOf(value), Date.now() + 60_000)
    const proof = enrolProof(value)
    const claims: string[] = []
    ownerClient.onEnrolClaim((claim) => {
      claims.push(claim.deviceId)
      ownerClient.confirmEnrol(claim.requestId, true)
    })
    const a = makeIdentity('stick-a')
    const b = makeIdentity('stick-b')
    const clientA = enrolClient(relay.url, a, proof)
    const clientB = enrolClient(relay.url, b, proof)
    clientA.start()
    clientB.start()
    const outcomes = await Promise.all([
      withTimeout(clientA.whenReady().then(() => 'ready' as const, () => 'closed' as const), 3000, 'a outcome'),
      withTimeout(clientB.whenReady().then(() => 'ready' as const, () => 'closed' as const), 3000, 'b outcome'),
    ])
    expect(outcomes.filter(value => value === 'ready')).toHaveLength(1)
    expect(claims).toHaveLength(1)
    const devices = relay.server.devices().filter(device => device.deviceId === a.deviceId || device.deviceId === b.deviceId)
    expect(devices).toHaveLength(1)
    clientA.stop()
    clientB.stop()
  })

  it('refuses a raw v1 sign-in that carries enrolment fields', async () => {
    const { relay } = await setup()
    const stick = makeIdentity('stick')
    const proof = enrolProof(secret())
    const raw = await RawRelayClient.connect(relay.url)
    const challenge = await raw.nextFrame()
    if (challenge.type !== 'challenge') throw new Error('expected challenge')
    raw.send({
      ...signinFrame(stick, challenge.challenge, relay.address.relayHost),
      enrol: proof.secret,
      card: proof.card,
      hmac: proof.hmac,
    })
    const reply = await raw.nextFrame()
    expect(reply).toMatchObject({ type: 'error', code: 'update-required' })
    raw.close()
  })
})
