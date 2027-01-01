import { describe, expect, it, onTestFinished } from 'vitest'
import { Context, symbols } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import SessionStore, { type SessionId } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ApprovalService, { type ApprovalOutcome } from '@deepseek-ai/dsh-user-approval'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import TypertGatewayService, {
  type TypertRemoteEventDispatch,
  type TypertRemoteEventInvocation,
  type TypertRemoteEventOutcome,
} from '../../gateway/src/index.ts'
import { ownerPeer } from '../../gateway/tests/peer.ts'
import { PeerAskRegistry } from '../src/registry.ts'
import { PeerPairingsStore } from '../src/pairings.ts'

interface GatewayHarness {
  openRemoteEvents(
    payload: unknown,
    signal: AbortSignal,
    peer: unknown,
  ): AsyncGenerator<Record<string, unknown>>
  dispatchRpc(
    endpoint: string,
    payload: unknown,
    signal: AbortSignal,
    peer: unknown,
  ): Promise<{ readonly ok: boolean; readonly value?: unknown; readonly error?: { readonly message?: string } }>
}

function gatewayHarness(ctx: Context): GatewayHarness {
  const receiver = ctx.get('typertGateway') as unknown as GatewayHarness & {
    [symbols.original]?: GatewayHarness
  }
  return receiver[symbols.original] ?? receiver
}

describe('peer answer cancels the local forwarded ask', () => {
  it('sends a cancel frame to the owner client when a peer answer wins', async () => {
    const root = mkdtempSync(join(tmpdir(), 'peer-cancel-'))
    const pairingsPath = join(root, 'pairings.yaml')
    writeFileSync(pairingsPath, [
      'version: 1', 'device: serverlocal', 'pairings:',
      '  - alias: laptop', '    peer: laptop-device', '    exposure: debug',
      '    localPairId: local-device', '    sessionAccess: all', '    create: {}', '    insecure: true',
    ].join('\n'))
    const ctx = new Context()
    onTestFinished(() => ctx.fiber.dispose())
    await ctx.plugin(SessionStore)
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ApprovalService)
    // The gateway only needs these services to mount; remote events do not use them for owner clients.
    ctx.provide('typert', { local: new Map(), hasSeen: () => false } as never)
    ctx.provide('remoteAccess', { decide: () => ({ kind: 'allow' }) } as never)
    await ctx.plugin(TypertGatewayService, {})
    const session = ctx.sessions.create()
    session.append('turn/start', { turn: 1 })
    session.append('user/message', createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'seed' }] }), { surfaceOp: 'append' })
    const agent = { id: session.id, session, ctx } as unknown as Agent
    const agents = new Map<SessionId, Agent>([[session.id, agent]])
    ctx.provide('agents', { get: (id: SessionId) => agents.get(id), isOwnedBy: () => false } as never)
    ctx.provide('sessionQuery', {
      observeSession: async () => ({ header: session.header, cursor: -1, events: [], [Symbol.dispose]: () => {} }),
    } as never)
    const store = new PeerPairingsStore(pairingsPath, join(root, 'peer-state.json'))
    const registry = new PeerAskRegistry(ctx, store, {
      path: join(root, 'peer-asks.json'), instanceId: 'test',
      maxCount: 16, maxBytes: 16384, maxRecordBytes: 8192, maxRequestIdLength: 256,
    })
    registry.install()

    const queue: TypertRemoteEventDispatch[] = []
    let wake: (() => void) | undefined
    const source = (signal: AbortSignal): AsyncIterable<TypertRemoteEventDispatch> => (async function* () {
      const onAbort = (): void => { wake?.(); wake = undefined }
      signal.addEventListener('abort', onAbort, { once: true })
      try {
        while (!signal.aborted) {
          while (queue.length > 0) yield queue.shift() as TypertRemoteEventDispatch
          if (signal.aborted) return
          await new Promise<void>((resolve) => { wake = resolve })
          wake = undefined
        }
      } finally {
        signal.removeEventListener('abort', onAbort)
      }
    })()
    ctx.on('approval/request', (request, next) => {
      const settled = Promise.withResolvers<ApprovalOutcome>()
      const dispatch: TypertRemoteEventInvocation = {
        event: 'approval/request',
        request,
        context: { value: agent.ctx, subject: agent, agentId: agent.id },
        resolve: (outcome: TypertRemoteEventOutcome) => {
          if (outcome.kind === 'result') { settled.resolve(outcome.value as ApprovalOutcome); return }
          void Promise.resolve().then(next).then(settled.resolve, settled.reject)
        },
        reject: settled.reject,
      }
      queue.push(dispatch)
      wake?.()
      wake = undefined
      return settled.promise
    })
    const unregister = ctx.typertGateway.registerRemoteEvents(source, { home: '/home/fixture' })
    const peer = ownerPeer(ctx)
    const streamAbort = new AbortController()
    const stream = gatewayHarness(ctx).openRemoteEvents({ args: {} }, streamAbort.signal, peer)
    const ready = await stream.next()
    expect(ready.done).toBe(false)
    const readyFrame = ready.value as { type?: string; clientId?: string }
    expect(readyFrame.type).toBe('ready')
    const clientId = readyFrame.clientId as string
    const subscribed = await gatewayHarness(ctx).dispatchRpc(
      '$events/subscribe', { args: { clientId, all: true } }, new AbortController().signal, peer,
    )
    expect(subscribed.ok).toBe(true)

    const pending = ctx.approval.request({ agent, toolName: 'bash', reason: 'test' })
    let frame: { type?: string; event?: string; eventId?: string } | undefined
    for (let index = 0; index < 10 && frame === undefined; index += 1) {
      const delivered = await stream.next()
      expect(delivered.done).toBe(false)
      const value = delivered.value as { type?: string; event?: string; eventId?: string }
      if (value.type === 'waterfall') frame = value
    }
    expect(frame?.type).toBe('waterfall')
    expect(frame?.event).toBe('approval/request')
    const ask = registry.pendingAll()[0]
    expect(ask).toBeDefined()
    registry.answerByOwner(ask!.askId, { kind: 'approval', outcome: 'allowed-once' }, { kind: 'human', name: 'owner' })
    await expect(pending).resolves.toBe('allowed-once')
    let cancelled: { type?: string; eventId?: string } | undefined
    for (let index = 0; index < 10 && cancelled === undefined; index += 1) {
      const next = await Promise.race([
        stream.next(),
        new Promise<'timeout'>((resolve) => { setTimeout(() => { resolve('timeout') }, 1000) }),
      ])
      if (next === 'timeout') break
      const value = (next as IteratorResult<Record<string, unknown>>).value as { type?: string; eventId?: string }
      if (value.type === 'cancel') cancelled = value
    }
    expect(cancelled).toMatchObject({ type: 'cancel', eventId: frame?.eventId })
    streamAbort.abort()
    await unregister()
  })
})
