import { afterEach, describe, expect, it } from 'vitest'
import { generateDeviceKeys } from '../src/crypto.ts'
import {
  LinkError,
  LinkManager,
  type LinkLimits,
} from '../src/link.ts'
import {
  decodeLinkHandshake,
  encodeLinkHandshake,
} from '../src/protocol.ts'
import {
  connectClient,
  establishMemoryLink,
  FakeRelayClient,
  FakeRelayNetwork,
  isEncryptedFrame,
  isHandshakeFrame,
  makeIdentity,
  peerOf,
  startMemoryHandshake,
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

describe('round 2 link findings', () => {
  it('keeps concurrent sends within the stream window', async () => {
    const alice = makeIdentity('alice')
    const bob = makeIdentity('bob')
    const limits: Partial<LinkLimits> = { streamWindowBytes: 64 * 1024, maxChunkBytes: 16 * 1024 }
    const { a, b } = await establishMemoryLink(alice, bob, undefined, limits)
    let received = 0
    let finished!: () => void
    const finishedPromise = new Promise<void>((resolve) => { finished = resolve })
    b.onStream('parallel', async (stream) => {
      for await (const chunk of stream) received += chunk.byteLength
      finished()
    })
    const stream = a.open('parallel', {})
    const chunk = new Uint8Array(16 * 1024).fill(3)
    const sends = Array.from({ length: 64 }, () => stream.send(chunk))
    await withTimeout(Promise.all(sends), 3000, 'parallel sends')
    stream.end()
    await withTimeout(finishedPromise, 3000, 'parallel receive')
    expect(received).toBe(64 * 16 * 1024)
    const probe = a.open('probe', {})
    probe.end()
    a.close('done')
    b.close('done')
  })

  it('ignores late frames from an old link', async () => {
    const alice = makeIdentity('alice')
    const bob = makeIdentity('bob')
    const oldFrames: Uint8Array[] = []
    const { a: a1, b: b1 } = await establishMemoryLink(alice, bob, (frame, direction) => {
      if (direction === 'a2b' && isEncryptedFrame(frame)) oldFrames.push(new Uint8Array(frame))
      return [frame]
    })
    const oldStream = a1.open('old', {})
    await oldStream.send(new Uint8Array([1, 2, 3]))
    oldStream.end()
    a1.close('old')
    b1.close('old')
    await Promise.all([a1.closed, b1.closed])
    const { a: a2, b: b2, pair } = await establishMemoryLink(alice, bob)
    for (const frame of oldFrames) pair.b.deliver(frame)
    const received = new Promise<Uint8Array>((resolve) => {
      b2.onStream('new', async (stream) => {
        for await (const chunk of stream) {
          resolve(chunk)
          break
        }
      })
    })
    const stream = a2.open('new', {})
    await stream.send(new Uint8Array([9, 8, 7]))
    stream.end()
    expect(await withTimeout(received, 2000, 'new link data')).toEqual(new Uint8Array([9, 8, 7]))
    a2.close('done')
    b2.close('done')
  })

  it('delivers encrypted frames that arrive in the same tick as confirm', async () => {
    const owner = { ...makeIdentity('owner'), deviceId: '00000000-0000-4000-8000-000000000001' }
    const node = { ...makeIdentity('stick'), deviceId: '00000000-0000-4000-8000-000000000002' }
    const network = new FakeRelayNetwork()
    const ownerClient = new FakeRelayClient(owner.deviceId)
    const nodeClient = new FakeRelayClient(node.deviceId)
    network.add(ownerClient)
    network.add(nodeClient)
    const ownerManager = new LinkManager({
      client: ownerClient,
      local: owner,
      peer: id => id === node.deviceId ? peerOf(node) : undefined,
    })
    const nodeManager = new LinkManager({
      client: nodeClient,
      local: node,
      peer: id => id === owner.deviceId ? peerOf(owner) : undefined,
    })
    const received: Uint8Array[] = []
    let receivedResolve!: () => void
    const receivedPromise = new Promise<void>((resolve) => { receivedResolve = resolve })
    ownerManager.onLink((link) => {
      link.onStream('early', async (stream) => {
        for await (const chunk of stream) {
          received.push(chunk)
          receivedResolve()
        }
      })
    })
    nodeManager.onLink((link) => {
      const stream = link.open('early', {})
      void stream.send(new Uint8Array([1, 2, 3])).catch(() => { /* link may close */ })
      stream.end()
    })
    const [ownerLink, nodeLink] = await Promise.all([
      withTimeout(ownerManager.linkTo(node.deviceId), 2000, 'owner link'),
      withTimeout(nodeManager.linkTo(owner.deviceId), 2000, 'node link'),
    ])
    await withTimeout(receivedPromise, 2000, 'early data')
    expect(received).toEqual([new Uint8Array([1, 2, 3])])
    ownerLink.close('done')
    nodeLink.close('done')
    ownerManager.close()
    nodeManager.close()
  })

  it('replaces a pending responder handshake when a newer hello arrives', async () => {
    const owner = makeIdentity('owner')
    const node = makeIdentity('stick')
    const network = new FakeRelayNetwork()
    const ownerClient = new FakeRelayClient(owner.deviceId)
    const nodeClient = new FakeRelayClient(node.deviceId)
    network.add(ownerClient)
    network.add(nodeClient)
    let helloAckSeen!: () => void
    const helloAckPromise = new Promise<void>((resolve) => { helloAckSeen = resolve })
    let dropFirstAck = true
    network.onRoute = (from, to, payload) => {
      if (from === owner.deviceId && to === node.deviceId && isHandshakeFrame(payload)) {
        const decoded = decodeLinkHandshake(payload)
        if (decoded.t === 'hello-ack') {
          helloAckSeen()
          if (dropFirstAck) {
            dropFirstAck = false
            return false
          }
        }
      }
      return true
    }
    const ownerManager = new LinkManager({
      client: ownerClient,
      local: owner,
      peer: id => id === node.deviceId ? peerOf(node) : undefined,
    })
    const nodeManager = new LinkManager({
      client: nodeClient,
      local: node,
      peer: id => id === owner.deviceId ? peerOf(owner) : undefined,
    })
    const firstAttempt = nodeManager.linkTo(owner.deviceId)
    void firstAttempt.catch(() => { /* replaced by the restarted peer */ })
    await withTimeout(helloAckPromise, 1000, 'first hello-ack')
    const ownerLinkPromise = ownerManager.linkTo(node.deviceId)
    const nodeClient2 = new FakeRelayClient(node.deviceId)
    network.add(nodeClient2)
    const nodeManager2 = new LinkManager({
      client: nodeClient2,
      local: node,
      peer: id => id === owner.deviceId ? peerOf(owner) : undefined,
    })
    const [ownerLink, nodeLink] = await Promise.all([
      withTimeout(ownerLinkPromise, 2000, 'owner link'),
      withTimeout(nodeManager2.linkTo(owner.deviceId), 2000, 'restarted node link'),
    ])
    expect(ownerLink.peer.deviceId).toBe(node.deviceId)
    expect(nodeLink.peer.deviceId).toBe(owner.deviceId)
    ownerLink.close('done')
    nodeLink.close('done')
    ownerManager.close()
    nodeManager.close()
    nodeManager2.close()
  })

  it('limits repeated hello replacements per peer', async () => {
    const owner = makeIdentity('owner')
    const node = makeIdentity('stick')
    const network = new FakeRelayNetwork()
    const ownerClient = new FakeRelayClient(owner.deviceId)
    const nodeClient = new FakeRelayClient(node.deviceId)
    network.add(ownerClient)
    network.add(nodeClient)
    network.onRoute = (from, to, payload) => {
      if (from === owner.deviceId && to === node.deviceId && isHandshakeFrame(payload)) {
        const decoded = decodeLinkHandshake(payload)
        if (decoded.t === 'hello-ack') return false
      }
      return true
    }
    const ownerManager = new LinkManager({
      client: ownerClient,
      local: owner,
      peer: id => id === node.deviceId ? peerOf(node) : undefined,
    })
    const eph = makeIdentity('eph').keys.x25519Public
    for (let index = 0; index < 20; index += 1) {
      nodeClient.send(owner.deviceId, encodeLinkHandshake({ t: 'hello', deviceId: node.deviceId, eph }))
    }
    const acks = ownerClient.sent.filter((entry) => {
      if (!isHandshakeFrame(entry.payload)) return false
      return decodeLinkHandshake(entry.payload).t === 'hello-ack'
    })
    expect(acks.length).toBeGreaterThan(1)
    expect(acks.length).toBeLessThanOrEqual(6)
    ownerManager.close()
  })

  it('enforces the 64-stream limit', async () => {
    const alice = makeIdentity('alice')
    const bob = makeIdentity('bob')
    const { a, b } = await establishMemoryLink(alice, bob)
    b.onStream('many', async (stream) => {
      for await (const _chunk of stream) { /* drain */ }
    })
    const streams = Array.from({ length: 64 }, () => a.open('many', {}))
    expect(() => a.open('many', {})).toThrow(LinkError)
    streams[0]?.cancel('done')
    const extra = a.open('many', {})
    extra.end()
    for (const stream of streams.slice(1)) stream.cancel('done')
    a.close('done')
    b.close('done')
  })
})
