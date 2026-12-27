import { afterEach, describe, expect, it } from 'vitest'
import { generateDeviceKeys } from '../src/crypto.ts'
import {
  acceptSecureLink,
  initiateSecureLink,
  LinkError,
  LinkManager,
  type LinkIdentity,
  type LinkLimits,
  type SecureLink,
} from '../src/link.ts'
import {
  decodeLinkHandshake,
  encodeLinkHandshake,
  type LinkHandshakeFrame,
} from '../src/protocol.ts'
import {
  connectClient,
  createMemoryPair,
  isEncryptedFrame,
  isHandshakeFrame,
  makeIdentity,
  peerOf,
  startRelay,
  TestScope,
  withTimeout,
  type Intercept,
  type MemoryTransport,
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

type Hello = Extract<LinkHandshakeFrame, { readonly t: 'hello' }>

async function startMemoryHandshake(
  alice: LinkIdentity,
  bob: LinkIdentity,
  intercept?: Intercept,
  limits?: Partial<LinkLimits>,
  initiatorPeer = peerOf(bob),
): Promise<{
  readonly initiator: Promise<SecureLink>
  readonly responder: Promise<SecureLink>
  readonly pair: { readonly a: MemoryTransport; readonly b: MemoryTransport }
}> {
  let resolveHello!: (hello: Hello) => void
  const helloPromise = new Promise<Hello>((resolve) => { resolveHello = resolve })
  let captured = false
  const pair = createMemoryPair((frame, direction) => {
    if (direction === 'a2b' && isHandshakeFrame(frame)) {
      const decoded = decodeLinkHandshake(frame)
      if (decoded.t === 'hello' && !captured) {
        captured = true
        resolveHello(decoded)
        return []
      }
    }
    return intercept === undefined ? [frame] : intercept(frame, direction)
  })
  const initiator = initiateSecureLink({
    local: alice,
    peer: initiatorPeer,
    transport: pair.a,
    ...(limits === undefined ? {} : { limits }),
  })
  const hello = await helloPromise
  const responder = acceptSecureLink({
    local: bob,
    peer: peerOf(alice),
    transport: pair.b,
    hello,
    ...(limits === undefined ? {} : { limits }),
  })
  return { initiator, responder, pair }
}

async function establishMemoryLink(
  alice: LinkIdentity,
  bob: LinkIdentity,
  intercept?: Intercept,
  limits?: Partial<LinkLimits>,
): Promise<{
  readonly a: SecureLink
  readonly b: SecureLink
  readonly pair: { readonly a: MemoryTransport; readonly b: MemoryTransport }
}> {
  const { initiator, responder, pair } = await startMemoryHandshake(alice, bob, intercept, limits)
  const [a, b] = await Promise.all([initiator, responder])
  return { a, b, pair }
}

describe('encrypted link handshake', () => {
  it('establishes a link and round-trips a stream', async () => {
    const alice = makeIdentity('alice')
    const bob = makeIdentity('bob')
    const { a, b } = await establishMemoryLink(alice, bob)
    expect(a.peer).toEqual({ deviceId: bob.deviceId, name: bob.name })
    expect(b.peer).toEqual({ deviceId: alice.deviceId, name: alice.name })
    const received = new Promise<Uint8Array>((resolve) => {
      b.onStream('echo', async (stream) => {
        for await (const chunk of stream) {
          resolve(chunk)
          break
        }
      })
    })
    const stream = a.open('echo', { hello: 'world' })
    expect(stream.header).toEqual({ hello: 'world' })
    await stream.send(new Uint8Array([1, 2, 3, 4]))
    stream.end()
    expect(await withTimeout(received, 2000, 'echo data')).toEqual(new Uint8Array([1, 2, 3, 4]))
    a.close('done')
    b.close('done')
    await Promise.all([a.closed, b.closed])
  })

  it('refuses a wrong peer key', async () => {
    const alice = makeIdentity('alice')
    const bob = makeIdentity('bob')
    const attacker = makeIdentity('attacker')
    const { initiator, responder, pair } = await startMemoryHandshake(
      alice,
      bob,
      undefined,
      undefined,
      { ...peerOf(bob), ed25519Public: attacker.keys.ed25519Public },
    )
    await expect(withTimeout(initiator, 2000, 'initiator')).rejects.toThrow(LinkError)
    pair.b.close('test')
    await responder.catch(() => { /* responder waits for a confirm that never arrives */ })
  })

  it('refuses a hostile relay that swaps the peer ephemeral key', async () => {
    const alice = makeIdentity('alice')
    const bob = makeIdentity('bob')
    const attackerKey = generateDeviceKeys().x25519Public
    const { initiator, responder, pair } = await startMemoryHandshake(alice, bob, (frame, direction) => {
      if (direction === 'b2a' && isHandshakeFrame(frame)) {
        const decoded = decodeLinkHandshake(frame)
        if (decoded.t === 'hello-ack') {
          return [encodeLinkHandshake({ ...decoded, eph: attackerKey })]
        }
      }
      return [frame]
    })
    await expect(withTimeout(initiator, 2000, 'initiator')).rejects.toThrow(LinkError)
    pair.b.close('test')
    await responder.catch(() => { /* responder waits for a confirm that never arrives */ })
  })
})

describe('hostile relay frame mutations', () => {
  it('ends the link on an altered frame', async () => {
    const alice = makeIdentity('alice')
    const bob = makeIdentity('bob')
    let mutated = false
    const { a, b } = await establishMemoryLink(alice, bob, (frame, direction) => {
      if (direction === 'a2b' && isEncryptedFrame(frame) && !mutated) {
        mutated = true
        const copy = new Uint8Array(frame)
        copy[copy.byteLength - 1] = (copy[copy.byteLength - 1] ?? 0) ^ 0xff
        return [copy]
      }
      return [frame]
    })
    const stream = a.open('test', {})
    await stream.send(new Uint8Array([1, 2, 3])).catch(() => { /* link closes */ })
    expect(await withTimeout(b.closed, 2000, 'b closed')).toContain('protocol')
    await withTimeout(a.closed, 2000, 'a closed')
  })

  it('ends the link on a repeated frame', async () => {
    const alice = makeIdentity('alice')
    const bob = makeIdentity('bob')
    let repeated = false
    const { a, b } = await establishMemoryLink(alice, bob, (frame, direction) => {
      if (direction === 'a2b' && isEncryptedFrame(frame) && !repeated) {
        repeated = true
        return [frame, frame]
      }
      return [frame]
    })
    const stream = a.open('test', {})
    await stream.send(new Uint8Array([1, 2, 3])).catch(() => { /* link closes */ })
    expect(await withTimeout(b.closed, 2000, 'b closed')).toContain('protocol')
    await withTimeout(a.closed, 2000, 'a closed')
  })

  it('ends the link on a dropped frame', async () => {
    const alice = makeIdentity('alice')
    const bob = makeIdentity('bob')
    let dropped = false
    const { a, b } = await establishMemoryLink(alice, bob, (frame, direction) => {
      if (direction === 'a2b' && isEncryptedFrame(frame) && !dropped) {
        dropped = true
        return []
      }
      return [frame]
    })
    const stream = a.open('test', {})
    await stream.send(new Uint8Array([1, 2, 3])).catch(() => { /* link closes */ })
    expect(await withTimeout(b.closed, 2000, 'b closed')).toContain('protocol')
    await withTimeout(a.closed, 2000, 'a closed')
  })

  it('ends the link on reordered frames', async () => {
    const alice = makeIdentity('alice')
    const bob = makeIdentity('bob')
    let held: Uint8Array | undefined
    const { a, b } = await establishMemoryLink(alice, bob, (frame, direction) => {
      if (direction === 'a2b' && isEncryptedFrame(frame)) {
        if (held === undefined) {
          held = frame
          return []
        }
        const first = held
        held = undefined
        return [frame, first]
      }
      return [frame]
    })
    const stream = a.open('test', {})
    await stream.send(new Uint8Array([1, 2, 3])).catch(() => { /* link closes */ })
    expect(await withTimeout(b.closed, 2000, 'b closed')).toContain('protocol')
    await withTimeout(a.closed, 2000, 'a closed')
  })
})

describe('link lifecycle', () => {
  it('handles both sides closing at once', async () => {
    const alice = makeIdentity('alice')
    const bob = makeIdentity('bob')
    const { a, b } = await establishMemoryLink(alice, bob)
    const stream = a.open('test', {})
    a.close('alice-bye')
    b.close('bob-bye')
    const [reasonA, reasonB] = await Promise.all([
      withTimeout(a.closed, 2000, 'a closed'),
      withTimeout(b.closed, 2000, 'b closed'),
    ])
    expect(reasonA.length).toBeGreaterThan(0)
    expect(reasonB.length).toBeGreaterThan(0)
    await expect(stream.send(new Uint8Array([1]))).rejects.toThrow(LinkError)
  })

  it('handles both sides connecting at once', async () => {
    const s = scope()
    const relay = await startRelay(s.temp.statePath)
    s.onCleanup(() => relay.close())
    const owner = makeIdentity('owner')
    relay.server.addOwner({ deviceId: owner.deviceId, name: owner.name, ed25519Public: owner.keys.ed25519Public })
    const ownerClient = await connectClient(owner, relay.url)
    s.onCleanup(() => { ownerClient.stop() })
    const node = makeIdentity('stick')
    await ownerClient.addDevice({ deviceId: node.deviceId, name: node.name, ed25519Public: node.keys.ed25519Public })
    const nodeClient = await connectClient(node, relay.url)
    s.onCleanup(() => { nodeClient.stop() })
    const ownerManager = new LinkManager({
      client: ownerClient,
      local: owner,
      peer: id => id === node.deviceId ? peerOf(node) : undefined,
    })
    s.onCleanup(() => { ownerManager.close() })
    const nodeManager = new LinkManager({
      client: nodeClient,
      local: node,
      peer: id => id === owner.deviceId ? peerOf(owner) : undefined,
    })
    s.onCleanup(() => { nodeManager.close() })
    const [ownerLink, nodeLink] = await Promise.all([
      withTimeout(ownerManager.linkTo(node.deviceId), 3000, 'owner link'),
      withTimeout(nodeManager.linkTo(owner.deviceId), 3000, 'node link'),
    ])
    expect(ownerLink.peer.deviceId).toBe(node.deviceId)
    expect(nodeLink.peer.deviceId).toBe(owner.deviceId)
    const received = new Promise<Uint8Array>((resolve) => {
      nodeLink.onStream('probe', async (stream) => {
        for await (const chunk of stream) {
          resolve(chunk)
          break
        }
      })
    })
    const stream = ownerLink.open('probe', {})
    await stream.send(new Uint8Array([9, 8, 7]))
    stream.end()
    expect(await withTimeout(received, 2000, 'probe data')).toEqual(new Uint8Array([9, 8, 7]))
  })

  it('keeps a slow receiver within the stream window', async () => {
    const alice = makeIdentity('alice')
    const bob = makeIdentity('bob')
    const limits: Partial<LinkLimits> = { streamWindowBytes: 64 * 1024, maxChunkBytes: 16 * 1024 }
    const { a, b } = await establishMemoryLink(alice, bob, undefined, limits)
    let release!: () => void
    const releasePromise = new Promise<void>((resolve) => { release = resolve })
    let firstWindowRead!: () => void
    const firstWindowPromise = new Promise<void>((resolve) => { firstWindowRead = resolve })
    let finished!: () => void
    const finishedPromise = new Promise<void>((resolve) => { finished = resolve })
    let readBytes = 0
    b.onStream('slow', async (stream) => {
      const iterator = stream[Symbol.asyncIterator]()
      while (readBytes < 64 * 1024) {
        const next = await iterator.next()
        if (next.done === true) break
        readBytes += next.value.byteLength
      }
      firstWindowRead()
      await releasePromise
      for (;;) {
        const next = await iterator.next()
        if (next.done === true) break
        readBytes += next.value.byteLength
      }
      finished()
    })
    const stream = a.open('slow', {})
    const total = 1024 * 1024
    let sendResolved = false
    const sendPromise = stream.send(new Uint8Array(total).fill(5)).then(() => { sendResolved = true })
    await withTimeout(firstWindowPromise, 2000, 'first window read')
    expect(sendResolved).toBe(false)
    release()
    await withTimeout(sendPromise, 2000, 'send completes')
    stream.end()
    await withTimeout(finishedPromise, 2000, 'receiver finished')
    expect(readBytes).toBe(total)
  })
})
