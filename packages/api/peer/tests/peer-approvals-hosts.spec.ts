import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { ConnectionsService } from '../src/connections/service.ts'
import { generateDeviceKeys } from '../src/index.ts'

const roots: string[] = []

afterEach(() => {
  vi.useRealTimers()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

async function serviceWithPair(): Promise<{
  ctx: Context
  service: ConnectionsService
  deviceId: string
}> {
  const root = mkdtempSync(join(tmpdir(), 'peer-approvals-hosts-'))
  roots.push(root)
  const ctx = new Context()
  const service = new ConnectionsService(ctx, {
    connectionsDir: join(root, 'connections'),
    identityPath: join(root, 'connections', 'identity.json'),
    pairsDir: join(root, 'connections', 'pairs'),
  })
  const deviceId = randomUUID()
  const keys = generateDeviceKeys()
  await service.store.commitPair({
    deviceId,
    name: 'alpha',
    peerPublicKeys: { x25519: keys.x25519Public, ed25519: keys.ed25519Public },
    nonce: 'nonce-approvals',
    endpoints: [{ url: 'http://127.0.0.1:3199', kind: 'loopback' }],
    fingerprint: 'f',
  })
  return { ctx, service, deviceId }
}

function spyConnect(service: ConnectionsService, impl: () => Promise<unknown>): void {
  vi.spyOn(service as unknown as { connectPeer: (id: string) => Promise<unknown> }, 'connectPeer')
    .mockImplementation(impl)
}

describe('ConnectionsService.listPeerApprovals per-host outcomes', () => {
  it('reports a host offline when connectPeer fails', async () => {
    const { ctx, service, deviceId } = await serviceWithPair()
    try {
      spyConnect(service, async () => { throw new Error('offline') })
      await expect(service.listPeerApprovals()).resolves.toEqual([
        { deviceId, host: 'alpha', outcome: 'offline' },
      ])
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('reports an authoritative answer, a refusal, and an unsupported host', async () => {
    const { ctx, service, deviceId } = await serviceWithPair()
    try {
      const view = {
        askId: 'ask-1', kind: 'approval' as const, caller: 'alpha', createdAt: 1,
        sessionId: 'chat-1', device: 'alpha', source: 'remote' as const,
      }
      spyConnect(service, async () => ({
        client: { invokeNamespace: vi.fn(async () => ({ approvals: [view] })) },
      }))
      await expect(service.listPeerApprovals()).resolves.toEqual([
        { deviceId, host: 'alpha', outcome: 'answered', approvals: [{ ...view, host: 'alpha', deviceId }] },
      ])

      spyConnect(service, async () => ({
        client: { invokeNamespace: vi.fn(async () => { throw Object.assign(new Error('no'), { code: 'peer/forbidden' }) }) },
      }))
      await expect(service.listPeerApprovals()).resolves.toEqual([
        { deviceId, host: 'alpha', outcome: 'refused' },
      ])

      spyConnect(service, async () => ({
        client: { invokeNamespace: vi.fn(async () => { throw Object.assign(new Error('old'), { code: 'gateway/service-unavailable' }) }) },
      }))
      await expect(service.listPeerApprovals()).resolves.toEqual([
        { deviceId, host: 'alpha', outcome: 'unsupported' },
      ])
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('relays an answer with a deadline and distinguishes unreachable from already settled', async () => {
    const { ctx, service, deviceId } = await serviceWithPair()
    try {
      vi.useFakeTimers()
      spyConnect(service, async () => ({
        client: {
          invokeNamespace: vi.fn((_ns: string, _method: string, _args: unknown, signal: AbortSignal) =>
            new Promise((_resolve, reject) => {
              signal.addEventListener('abort', () => {
                reject(Object.assign(new Error('aborted'), { code: 'peer/target-unreachable' }))
              })
            })),
        },
      }))
      const slow = service.answerPeerApproval({ askId: 'ask-1', outcome: 'allowed-once', sessionId: 'chat-1', deviceId })
      await Promise.resolve()
      await vi.advanceTimersByTimeAsync(3_000)
      await expect(slow).resolves.toEqual({ accepted: false, askId: 'ask-1', reason: 'unreachable' })

      vi.useRealTimers()
      spyConnect(service, async () => ({
        client: {
          invokeNamespace: vi.fn(async () => { throw Object.assign(new Error('settled'), { code: 'peer/conflict' }) }),
        },
      }))
      await expect(service.answerPeerApproval({ askId: 'ask-1', outcome: 'allowed-once', sessionId: 'chat-1', deviceId }))
        .resolves.toEqual({ accepted: false, askId: 'ask-1', reason: 'already-settled' })

      spyConnect(service, async () => ({
        client: { invokeNamespace: vi.fn(async () => ({ accepted: true })) },
      }))
      await expect(service.answerPeerApproval({ askId: 'ask-1', outcome: 'allowed-once', sessionId: 'chat-1', deviceId }))
        .resolves.toEqual({ accepted: true, askId: 'ask-1' })
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('gives a slow host a deadline and never overlaps dials to it', async () => {
    const { ctx, service, deviceId } = await serviceWithPair()
    try {
      vi.useFakeTimers()
      const invoke = vi.fn((_ns: string, _method: string, _args: unknown, signal: AbortSignal) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => {
            reject(Object.assign(new Error('aborted'), { code: 'peer/target-unreachable' }))
          })
        }))
      spyConnect(service, async () => ({ client: { invokeNamespace: invoke } }))
      const first = service.listPeerApprovals()
      const second = service.listPeerApprovals()
      await Promise.resolve()
      await vi.advanceTimersByTimeAsync(3_000)
      await expect(first).resolves.toEqual([{ deviceId, host: 'alpha', outcome: 'offline' }])
      await expect(second).resolves.toEqual([{ deviceId, host: 'alpha', outcome: 'offline' }])
      expect(invoke).toHaveBeenCalledTimes(1)
    } finally {
      await ctx.fiber.dispose()
    }
  })
})
