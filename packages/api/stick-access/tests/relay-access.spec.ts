/**
 * The relay connection is a non-owner principal: the real gateway admits only
 * the peer and peer.exec endpoints the bridge needs, and refuses terminal,
 * session, and stickAccessStick calls (unary and stream).
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { apply as applyConnection, inject as connectionInject } from '@deepseek-ai/dsh-client-connection'
import TypertRegistry from '@deepseek-ai/dsh-typert-registry'
import RemoteAccessService from '@deepseek-ai/dsh-api-remote-access'
import TypertGatewayService from '@deepseek-ai/dsh-api-gateway'
import { PeerPairingsStore } from '@deepseek-ai/dsh-api-peer'
import { Remote, TypertRemoteService, type PeerScope } from '@deepseek-ai/dsh-typert-protocol'
import { StickAccessStickService } from '../src/stick-service.ts'

const roots: string[] = []
const contexts: Context[] = []
afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.fiber.dispose()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

class PeerFixture extends TypertRemoteService {
  constructor(ctx: Context) { super(ctx, 'peerService', { namespace: 'peer' }) }
  @Remote('handshake') handshake(): string { return 'peer-ok' }
  @Remote({ mode: 'stream' }) async *follow(): AsyncIterable<string> { yield 'follow-ok' }
}

class PeerExecFixture extends TypertRemoteService {
  constructor(ctx: Context) { super(ctx, 'peerExecFixture', { namespace: 'peer.exec' }) }
  @Remote('exec') exec(): string { return 'exec-ok' }
}

class TerminalFixture extends TypertRemoteService {
  constructor(ctx: Context) { super(ctx, 'terminalFixture', { namespace: 'terminal' }) }
  @Remote('attach') attach(): string { return 'terminal-ok' }
  @Remote({ mode: 'stream' }) async *stream(): AsyncIterable<string> { yield 'terminal-stream' }
}

class SessionFixture extends TypertRemoteService {
  constructor(ctx: Context) { super(ctx, 'sessionFixture', { namespace: 'session' }) }
  @Remote('state') state(): string { return 'session-ok' }
  @Remote({ mode: 'stream' }) async *follow(): AsyncIterable<string> { yield 'session-stream' }
}

class SideChatFixture extends TypertRemoteService {
  constructor(ctx: Context) { super(ctx, 'sideChatFixture', { namespace: 'sideChat' }) }
  @Remote('ask') ask(): string { return 'side-chat-ask' }
  @Remote('threads') threads(): string { return 'side-chat-threads' }
  @Remote('stop') stop(): string { return 'side-chat-stop' }
  @Remote('close') close(): string { return 'side-chat-close' }
}

async function setup() {
  const root = mkdtempSync(join(tmpdir(), 'stick-relay-access-'))
  roots.push(root)
  const ctx = new Context()
  contexts.push(ctx)
  await ctx.plugin(TypertRegistry)
  await ctx.plugin(RemoteAccessService)
  await ctx.plugin(TypertGatewayService)
  await ctx.plugin({ inject: [...connectionInject], apply: applyConnection })
  await ctx.plugin(PeerFixture)
  await ctx.plugin(PeerExecFixture)
  await ctx.plugin(TerminalFixture)
  await ctx.plugin(SessionFixture)
  await ctx.plugin(SideChatFixture)
  const pairings = new PeerPairingsStore(join(root, 'pairings.yaml'), join(root, 'peer-state.json'), {})
  const stick = new StickAccessStickService(ctx, {
    storeDir: join(root, 'stick-access'),
    pairings,
    machineId: async () => ({ ok: true, machineId: 'machine-1' }),
  })
  const internals = stick as unknown as {
    invite: unknown
    handleGrant(context: { readonly grant: { readonly devices: readonly string[] }; readonly token: string; readonly proof: string }): void
  }
  internals.invite = {
    version: 1,
    relayUrl: 'ws://127.0.0.1:1',
    owner: {
      version: 1,
      deviceId: 'owner-id',
      name: 'owner',
      x25519: 'A'.repeat(43),
      ed25519: 'B'.repeat(43),
    },
  }
  internals.handleGrant({ grant: { devices: ['owner-id'] }, token: 'token', proof: 'proof' })
  for (let i = 0; i < 100; i += 1) {
    if (ctx.get('connection') !== undefined && ctx.get('connection.authentication') !== undefined) break
    await new Promise((resolve) => { setTimeout(resolve, 10) })
  }
  await new Promise((resolve) => { setTimeout(resolve, 10) })
  const admission = ctx['connection.authentication'].authenticate({
    headers: { 'x-enpoi-relay-proof': 'proof' },
    socket: { destroyed: false },
  })
  if (!('peer' in admission)) throw new Error('proof provider did not admit the relay connection')
  return { ctx, peer: admission.peer as PeerScope }
}

describe('relay connection access policy', () => {
  it('admits peer and peer.exec endpoints and refuses terminal, session, and stickAccessStick', async () => {
    const { ctx, peer } = await setup()
    expect(peer.principal.kind).toBe('stick-owner')
    await expect(ctx.typertGateway.invoke({ peer, namespace: 'peer', method: 'handshake', args: {} })).resolves.toBe('peer-ok')
    const follow = await ctx.typertGateway.stream({ peer, namespace: 'peer', method: 'follow', args: {} })
    const iterator = follow[Symbol.asyncIterator]()
    expect((await iterator.next()).value).toBe('follow-ok')
    await iterator.return?.()
    await expect(ctx.typertGateway.invoke({ peer, namespace: 'peer.exec', method: 'exec', args: {} })).resolves.toBe('exec-ok')
    await expect(ctx.typertGateway.invoke({ peer, namespace: 'terminal', method: 'attach', args: {} }))
      .rejects.toMatchObject({ code: 'remote-access/denied' })
    await expect(ctx.typertGateway.stream({ peer, namespace: 'terminal', method: 'stream', args: {} }))
      .rejects.toMatchObject({ code: 'remote-access/denied' })
    await expect(ctx.typertGateway.invoke({ peer, namespace: 'session', method: 'state', args: {} }))
      .rejects.toMatchObject({ code: 'remote-access/denied' })
    await expect(ctx.typertGateway.stream({ peer, namespace: 'session', method: 'follow', args: {} }))
      .rejects.toMatchObject({ code: 'remote-access/denied' })
    await expect(ctx.typertGateway.invoke({ peer, namespace: 'stickAccessStick', method: 'state', args: {} }))
      .rejects.toMatchObject({ code: 'remote-access/denied' })
    for (const method of ['ask', 'threads', 'stop', 'close'] as const) {
      await expect(ctx.typertGateway.invoke({ peer, namespace: 'sideChat', method, args: {} }))
        .rejects.toMatchObject({ code: 'remote-access/denied' })
    }
  })

  it('refuses forwarded stick-access events for the relay connection', async () => {
    const { ctx, peer } = await setup()
    expect(peer.principal.kind).toBe('stick-owner')
    expect(ctx.remoteAccess.decide({
      principal: peer.principal,
      action: 'event:stick-access/approval-changed',
      resources: [{ kind: 'global' }],
    }).kind).toBe('deny')
  })
})
