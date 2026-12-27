import { readFileSync } from 'node:fs'
import { createServer as createNetServer, connect as netConnect, type AddressInfo } from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import { LinkError, LinkManager, RelayClient, type SecureLink } from '../src/link.ts'
import { MAX_FRAME_BYTES } from '../src/protocol.ts'
import {
  connectClient,
  makeIdentity,
  peerOf,
  RawRelayClient,
  rawSignin,
  signinFrame,
  startRelay,
  TestScope,
  waitForState,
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

async function expectSigninFailure(
  identity: ReturnType<typeof makeIdentity>,
  url: string,
  relayHost?: string,
): Promise<string> {
  const client = new RelayClient({
    url,
    identity,
    reconnect: { initialMs: 10, maxMs: 20, jitter: 0 },
    signinTimeoutMs: 500,
    ...(relayHost === undefined ? {} : { relayHost }),
  })
  client.start()
  return await withTimeout(client.closed, 2000, 'client closed')
}

describe('relay server sign-in and roles', () => {
  it('accepts a known owner and refuses a wrong key or another relay host', async () => {
    const s = scope()
    const relay = await startRelay(s.temp.statePath)
    s.onCleanup(() => relay.close())
    const owner = makeIdentity('owner')
    relay.server.addOwner({ deviceId: owner.deviceId, name: owner.name, ed25519Public: owner.keys.ed25519Public })
    const client = await connectClient(owner, relay.url)
    s.onCleanup(() => { client.stop() })
    expect(client.role).toBe('owner')

    const wrongKey = { ...owner, keys: makeIdentity('other').keys }
    expect(await expectSigninFailure(wrongKey, relay.url)).toBe('unauthorized')
    expect(await expectSigninFailure(owner, relay.url, 'other.example')).toBe('unauthorized')
  })

  it('redeems a ticket once, refuses an old ticket, and binds the node to its inviter', async () => {
    const s = scope()
    let clock = 1000
    const relay = await startRelay(s.temp.statePath, {
      now: () => clock,
      ticketTtlMs: 1000,
      idleTimeoutMs: 60_000,
    })
    s.onCleanup(() => relay.close())
    const owner = makeIdentity('owner')
    const otherOwner = makeIdentity('other-owner')
    relay.server.addOwner({ deviceId: owner.deviceId, name: owner.name, ed25519Public: owner.keys.ed25519Public })
    relay.server.addOwner({ deviceId: otherOwner.deviceId, name: otherOwner.name, ed25519Public: otherOwner.keys.ed25519Public })
    const ownerClient = await connectClient(owner, relay.url)
    s.onCleanup(() => { ownerClient.stop() })
    const otherOwnerClient = await connectClient(otherOwner, relay.url)
    s.onCleanup(() => { otherOwnerClient.stop() })

    const node = makeIdentity('stick')
    const ticket = await ownerClient.requestTicket({
      deviceId: node.deviceId,
      name: node.name,
      ed25519Public: node.keys.ed25519Public,
    })
    const nodeClient = await connectClient(node, relay.url, { ticket: ticket.ticket })
    s.onCleanup(() => { nodeClient.stop() })
    expect(nodeClient.role).toBe('node')

    // Wrong inviter: the node may contact only the owner that invited it.
    const nodeManager = new LinkManager({
      client: nodeClient,
      local: node,
      peer: id => id === otherOwner.deviceId ? peerOf(otherOwner) : undefined,
    })
    s.onCleanup(() => { nodeManager.close() })
    await expect(withTimeout(nodeManager.linkTo(otherOwner.deviceId), 2000, 'wrong inviter')).rejects.toThrow(LinkError)
    await relay.waitForLog(entry => entry.event === 'forbidden' && entry.deviceId === node.deviceId)

    // Used ticket: remove the node, then the consumed ticket cannot register it again.
    await ownerClient.removeDevice(node.deviceId)
    expect(await withTimeout(nodeClient.closed, 2000, 'node closed')).toBe('removed')
    expect(await expectSigninFailure(node, relay.url, undefined)).toBe('ticket-invalid')
    const reused = await rawSignin(relay.url, node, relay.address.relayHost, ticket.ticket)
    expect(reused.frame.type).toBe('error')
    if (reused.frame.type === 'error') expect(reused.frame.code).toBe('ticket-invalid')
    reused.client.close()

    // Old ticket: advance the relay clock past the ticket lifetime.
    const oldNode = makeIdentity('old-stick')
    const oldTicket = await ownerClient.requestTicket({
      deviceId: oldNode.deviceId,
      name: oldNode.name,
      ed25519Public: oldNode.keys.ed25519Public,
    })
    clock = oldTicket.expiresAt + 1
    expect(await expectSigninFailure(oldNode, relay.url, undefined)).toBe('ticket-invalid')
    const oldAttempt = await rawSignin(relay.url, oldNode, relay.address.relayHost, oldTicket.ticket)
    expect(oldAttempt.frame.type).toBe('error')
    if (oldAttempt.frame.type === 'error') expect(oldAttempt.frame.code).toBe('ticket-invalid')
    oldAttempt.client.close()
  })

  it('refuses node-to-node contact', async () => {
    const s = scope()
    const relay = await startRelay(s.temp.statePath)
    s.onCleanup(() => relay.close())
    const owner = makeIdentity('owner')
    relay.server.addOwner({ deviceId: owner.deviceId, name: owner.name, ed25519Public: owner.keys.ed25519Public })
    const ownerClient = await connectClient(owner, relay.url)
    s.onCleanup(() => { ownerClient.stop() })
    const nodeA = makeIdentity('node-a')
    const nodeB = makeIdentity('node-b')
    await ownerClient.addDevice({ deviceId: nodeA.deviceId, name: nodeA.name, ed25519Public: nodeA.keys.ed25519Public })
    await ownerClient.addDevice({ deviceId: nodeB.deviceId, name: nodeB.name, ed25519Public: nodeB.keys.ed25519Public })
    const clientA = await connectClient(nodeA, relay.url)
    s.onCleanup(() => { clientA.stop() })
    const clientB = await connectClient(nodeB, relay.url)
    s.onCleanup(() => { clientB.stop() })
    const managerA = new LinkManager({
      client: clientA,
      local: nodeA,
      peer: id => id === nodeB.deviceId ? peerOf(nodeB) : undefined,
    })
    s.onCleanup(() => { managerA.close() })
    await expect(withTimeout(managerA.linkTo(nodeB.deviceId), 2000, 'node to node')).rejects.toThrow(LinkError)
    await relay.waitForLog(entry => entry.event === 'forbidden' && entry.deviceId === nodeA.deviceId)
  })

  it('drops the removed device connection and fails its open stream at once', async () => {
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
    const nodeLinkPromise = new Promise<SecureLink>((resolve) => { nodeManager.onLink(resolve) })
    const ownerLink = await ownerManager.linkTo(node.deviceId)
    const nodeLink = await withTimeout(nodeLinkPromise, 2000, 'node link')
    let ownerStream: Awaited<ReturnType<SecureLink['open']>> | undefined
    const ownerStreamReady = new Promise<void>((resolve) => {
      ownerLink.onStream('down', async (stream) => {
        ownerStream = stream
        resolve()
        try {
          for await (const _chunk of stream) { /* drain until the link fails */ }
        } catch {
          // The link failure is asserted through the stream send below.
        }
      })
    })
    const down = nodeLink.open('down', {})
    await ownerStreamReady
    await down.send(new Uint8Array([1, 2, 3]))
    await ownerClient.removeDevice(node.deviceId)
    expect(await withTimeout(nodeClient.closed, 2000, 'node closed')).toBe('removed')
    await withTimeout(nodeLink.closed, 2000, 'node link closed')
    await expect(down.send(new Uint8Array([4]))).rejects.toThrow(LinkError)
    expect(ownerStream).toBeDefined()
    void ownerStream?.send(new Uint8Array([9])).catch(() => { /* link closes on peer-offline */ })
    await withTimeout(ownerLink.closed, 2000, 'owner link closed')
  })

  it('replaces an existing connection with the same device key', async () => {
    const s = scope()
    const relay = await startRelay(s.temp.statePath)
    s.onCleanup(() => relay.close())
    const owner = makeIdentity('owner')
    relay.server.addOwner({ deviceId: owner.deviceId, name: owner.name, ed25519Public: owner.keys.ed25519Public })
    const first = await connectClient(owner, relay.url)
    s.onCleanup(() => { first.stop() })
    const second = await connectClient(owner, relay.url)
    s.onCleanup(() => { second.stop() })
    expect(await withTimeout(first.closed, 2000, 'first closed')).toBe('replaced')
    expect(second.state).toBe('ready')
    await relay.waitForLog(entry => entry.event === 'disconnect' && entry.code === 'replaced')
  })

  it('limits failed sign-ins per address', async () => {
    const s = scope()
    const relay = await startRelay(s.temp.statePath, { maxFailedSignins: 5, failedSigninWindowMs: 60_000 })
    s.onCleanup(() => relay.close())
    const owner = makeIdentity('owner')
    relay.server.addOwner({ deviceId: owner.deviceId, name: owner.name, ed25519Public: owner.keys.ed25519Public })
    const wrong = { ...owner, keys: makeIdentity('wrong').keys }
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const result = await rawSignin(relay.url, wrong, relay.address.relayHost)
      expect(result.frame.type).toBe('error')
      if (result.frame.type === 'error') expect(result.frame.code).toBe('unauthorized')
      result.client.close()
    }
    const limited = await rawSignin(relay.url, owner, relay.address.relayHost)
    expect(limited.frame.type).toBe('error')
    if (limited.frame.type === 'error') expect(limited.frame.code).toBe('rate-limited')
    limited.client.close()
  })

  it('closes a connection that sends an oversized frame', async () => {
    const s = scope()
    const relay = await startRelay(s.temp.statePath)
    s.onCleanup(() => relay.close())
    const owner = makeIdentity('owner')
    relay.server.addOwner({ deviceId: owner.deviceId, name: owner.name, ed25519Public: owner.keys.ed25519Public })
    const raw = await RawRelayClient.connect(relay.url)
    s.onCleanup(() => { raw.close() })
    const challenge = await raw.nextFrame()
    if (challenge.type !== 'challenge') throw new Error('expected challenge')
    raw.send(signinFrame(owner, challenge.challenge, relay.address.relayHost))
    const welcome = await raw.nextFrame()
    expect(welcome.type).toBe('welcome')
    raw.sendRaw(JSON.stringify({ type: 'ping', pad: 'x'.repeat(MAX_FRAME_BYTES + 100) }))
    await withTimeout(raw.waitClose(), 2000, 'oversized close')
  })

  it('closes a slow receiver when its waiting buffer exceeds the limit', async () => {
    const s = scope()
    const relay = await startRelay(s.temp.statePath, { maxPendingBytes: 64 * 1024 })
    s.onCleanup(() => relay.close())
    const owner = makeIdentity('owner')
    relay.server.addOwner({ deviceId: owner.deviceId, name: owner.name, ed25519Public: owner.keys.ed25519Public })
    const ownerClient = await connectClient(owner, relay.url)
    s.onCleanup(() => { ownerClient.stop() })
    const node = makeIdentity('slow-node')
    await ownerClient.addDevice({ deviceId: node.deviceId, name: node.name, ed25519Public: node.keys.ed25519Public })
    const slow = await RawRelayClient.connect(relay.url)
    s.onCleanup(() => { slow.close() })
    const challenge = await slow.nextFrame()
    if (challenge.type !== 'challenge') throw new Error('expected challenge')
    slow.send(signinFrame(node, challenge.challenge, relay.address.relayHost))
    const welcome = await slow.nextFrame()
    expect(welcome.type).toBe('welcome')
    slow.pause()
    const payload = Buffer.alloc(500 * 1024, 7).toString('base64url')
    for (let index = 0; index < 4; index += 1) {
      ownerClient.send(node.deviceId, new Uint8Array(Buffer.from(payload, 'base64url')))
    }
    await relay.waitForLog(entry => entry.event === 'disconnect' && entry.code === 'buffer-limit', 5000)
    slow.resume()
    await withTimeout(slow.waitClose(5000), 5000, 'slow receiver close')
  })

  it('reconnects after a relay restart and establishes a fresh link', async () => {
    const s = scope()
    const first = await startRelay(s.temp.statePath)
    const port = first.address.port
    const owner = makeIdentity('owner')
    first.server.addOwner({ deviceId: owner.deviceId, name: owner.name, ed25519Public: owner.keys.ed25519Public })
    const ownerClient = await connectClient(owner, first.url)
    s.onCleanup(() => { ownerClient.stop() })
    const node = makeIdentity('stick')
    await ownerClient.addDevice({ deviceId: node.deviceId, name: node.name, ed25519Public: node.keys.ed25519Public })
    const nodeClient = await connectClient(node, first.url)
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
    const nodeLinkPromise = new Promise<SecureLink>((resolve) => { nodeManager.onLink(resolve) })
    const oldLink = await ownerManager.linkTo(node.deviceId)
    const oldNodeLink = await withTimeout(nodeLinkPromise, 2000, 'old node link')
    const oldStream = oldLink.open('probe', {})
    await first.close()
    await withTimeout(oldLink.closed, 2000, 'old link closed')
    await withTimeout(oldNodeLink.closed, 2000, 'old node link closed')
    await expect(oldStream.send(new Uint8Array([1]))).rejects.toThrow(LinkError)
    const second = await startRelay(s.temp.statePath, { port })
    s.onCleanup(() => second.close())
    await waitForState(ownerClient, 'ready', 3000)
    await waitForState(nodeClient, 'ready', 3000)
    const newNodeLinkPromise = new Promise<SecureLink>((resolve) => { nodeManager.onLink(resolve) })
    const newLink = await ownerManager.linkTo(node.deviceId)
    const newNodeLink = await withTimeout(newNodeLinkPromise, 2000, 'new node link')
    const received = new Promise<Uint8Array>((resolve) => {
      newNodeLink.onStream('probe', async (stream) => {
        for await (const chunk of stream) {
          resolve(chunk)
          break
        }
      })
    })
    const stream = newLink.open('probe', {})
    await stream.send(new Uint8Array([5, 6, 7]))
    stream.end()
    expect(await withTimeout(received, 2000, 'new stream data')).toEqual(new Uint8Array([5, 6, 7]))
  })

  it('keeps a plaintext marker out of relay frames, logs, and state', async () => {
    const s = scope()
    const relay = await startRelay(s.temp.statePath)
    s.onCleanup(() => relay.close())
    const recorded: Buffer[] = []
    const proxy = createNetServer((client) => {
      const upstream = netConnect(relay.address.port, '127.0.0.1')
      client.on('data', (chunk: Buffer) => { recorded.push(Buffer.from(chunk)); upstream.write(chunk) })
      upstream.on('data', (chunk: Buffer) => { recorded.push(Buffer.from(chunk)); client.write(chunk) })
      client.on('close', () => { upstream.destroy() })
      upstream.on('close', () => { client.destroy() })
      client.on('error', () => { upstream.destroy() })
      upstream.on('error', () => { client.destroy() })
    })
    await new Promise<void>((resolve) => { proxy.listen(0, '127.0.0.1', resolve) })
    s.onCleanup(() => new Promise<void>((resolve) => { proxy.close(() => { resolve() }) }))
    const proxyPort = (proxy.address() as AddressInfo).port
    const proxyUrl = `ws://127.0.0.1:${String(proxyPort)}`
    const owner = makeIdentity('owner')
    relay.server.addOwner({ deviceId: owner.deviceId, name: owner.name, ed25519Public: owner.keys.ed25519Public })
    const ownerClient = await connectClient(owner, proxyUrl, { relayHost: relay.address.relayHost })
    s.onCleanup(() => { ownerClient.stop() })
    const node = makeIdentity('stick')
    await ownerClient.addDevice({ deviceId: node.deviceId, name: node.name, ed25519Public: node.keys.ed25519Public })
    const nodeClient = await connectClient(node, proxyUrl, { relayHost: relay.address.relayHost })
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
    const marker = 'KNOWN-PLAINTEXT-MARKER-7f3a9c'
    const nodeLinkPromise = new Promise<SecureLink>((resolve) => { nodeManager.onLink(resolve) })
    const ownerLink = await ownerManager.linkTo(node.deviceId)
    const nodeLink = await withTimeout(nodeLinkPromise, 2000, 'node link')
    const received = new Promise<string>((resolve) => {
      nodeLink.onStream('marker', async (stream) => {
        const chunks: Uint8Array[] = []
        for await (const chunk of stream) chunks.push(chunk)
        resolve(Buffer.concat(chunks).toString('utf8'))
      })
    })
    const stream = ownerLink.open('marker', {})
    await stream.send(new Uint8Array(Buffer.from(marker, 'utf8')))
    stream.end()
    expect(await withTimeout(received, 2000, 'marker received')).toBe(marker)
    const traffic = Buffer.concat(recorded)
    expect(traffic.indexOf(Buffer.from(marker, 'utf8'))).toBe(-1)
    expect(JSON.stringify(relay.logs).includes(marker)).toBe(false)
    const stateText = readFileSync(s.temp.statePath, 'utf8')
    expect(stateText.includes(marker)).toBe(false)
    for (const secret of [owner.keys.ed25519Private, owner.keys.x25519Private, node.keys.ed25519Private, node.keys.x25519Private]) {
      expect(traffic.indexOf(Buffer.from(secret, 'utf8'))).toBe(-1)
      expect(JSON.stringify(relay.logs).includes(secret)).toBe(false)
      expect(stateText.includes(secret)).toBe(false)
    }
  })
})
