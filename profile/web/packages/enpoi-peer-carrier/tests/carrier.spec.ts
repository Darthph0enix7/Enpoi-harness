import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { apply } from '../src/index.ts'

/**
 * Carrier specs exercise the actual loopback server: only peer unary methods
 * are reachable, the bearer and loopback/no-Origin fences gate every request,
 * and the carrier neither provides `peerRouting` nor vetoes `llm/stream`.
 */

const contexts: Context[] = []

function fakeContext() {
  const ctx = new Context()
  contexts.push(ctx)
  const invocations: Array<{ namespace: string; method: string; args: unknown }> = []
  ctx.provide('peerService', {} as never)
  ctx.provide('typertGateway', {
    invoke: async (request: { namespace: string; method: string; args: unknown }) => {
      invocations.push(request)
      return { echoed: request.method }
    },
    stream: async function* () { /* no frames in this spec */ },
  } as never)
  return { ctx, invocations }
}

async function post(port: number, path: string, body: unknown, headers: Record<string, string> = {}) {
  return fetch(`http://127.0.0.1:${String(port)}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  })
}

afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.fiber.dispose()
  vi.restoreAllMocks()
})

describe('enpoi-peer-carrier', () => {
  it('serves only authenticated peer unary calls and publishes the OS port', async () => {
    const { ctx, invocations } = fakeContext()
    await apply(ctx, { port: 0 })
    const port = ctx.get('peerCarrierPort') as number | undefined
    expect(port).toBeGreaterThan(0)

    const envelope = {
      type: 'client-request',
      rpcId: 'rpc-1',
      method: 'peer/handshake',
      payload: { args: { protocolVersion: 1 } },
    }

    // Missing bearer fails before the gateway.
    expect((await post(port!, '/api/peer/handshake', envelope)).status).toBe(401)
    // Browser Origin and non-loopback Host are refused.
    expect((await post(port!, '/api/peer/handshake', envelope, {
      authorization: 'Bearer token', origin: 'http://evil.example',
    })).status).toBe(403)
    // Unknown HTTP paths and non-peer methods never reach the gateway.
    expect((await post(port!, '/', envelope, { authorization: 'Bearer token' })).status).toBe(404)
    expect((await post(port!, '/api/settings/get', envelope, { authorization: 'Bearer token' })).status).toBe(404)
    expect((await post(port!, '/api/peer/nope', envelope, { authorization: 'Bearer token' })).status).toBe(404)
    expect(invocations).toHaveLength(0)

    const ok = await post(port!, '/api/peer/handshake', envelope, { authorization: 'Bearer token' })
    expect(ok.status).toBe(200)
    await expect(ok.json()).resolves.toMatchObject({
      type: 'server-response',
      rpcId: 'rpc-1',
      result: { ok: true, value: { echoed: 'handshake' } },
    })
    expect(invocations).toEqual([{ namespace: 'peer', method: 'handshake', args: { protocolVersion: 1 }, signal: expect.anything(), peer: expect.anything() }])
  })

  it('surfaces a bounded non-RemoteError cause instead of empty details', async () => {
    const ctx = new Context()
    contexts.push(ctx)
    ctx.provide('peerService', {} as never)
    ctx.provide('typertGateway', {
      invoke: async () => {
        const error = new Error('disk failed while writing token=super-secret-value') as Error & { code?: string }
        error.code = 'EIO'
        throw error
      },
      stream: async function* () { /* no frames */ },
    } as never)
    await apply(ctx, { port: 0 })
    const port = ctx.get('peerCarrierPort') as number
    const response = await post(port, '/api/peer/handshake', {
      type: 'client-request',
      rpcId: 'rpc-cause',
      method: 'peer/handshake',
      payload: { args: {} },
    }, { authorization: 'Bearer token' })
    expect(response.status).toBe(200)
    const body = await response.json() as {
      result: { ok: boolean, error: { code: string, details: { code?: string, message?: string } } }
    }
    expect(body.result.ok).toBe(false)
    expect(body.result.error.code).toBe('gateway/internal')
    expect(body.result.error.details).toMatchObject({ code: 'EIO' })
    expect(body.result.error.details.message).toContain('disk failed')
    expect(body.result.error.details.message).not.toContain('super-secret-value')
  })

  it('does not install the restricted worker route veto or a second routing service', async () => {
    const { ctx } = fakeContext()
    await apply(ctx, { port: 0 })
    expect(ctx.get('peerRouting')).toBeUndefined()

    // A non-pinned route passes the waterfall: the old jarvis-worker listener
    // would throw here for any provider/model other than its pinned pair.
    const next = vi.fn(async () => ({ stream: 'unchanged' }))
    await expect(ctx.waterfall('llm/stream' as never, { provider: 'paid-route', model: 'unpinned' } as never, next as never))
      .resolves.toEqual({ stream: 'unchanged' })
    expect(next).toHaveBeenCalledTimes(1)
  })

  it('rejects malformed envelopes and oversized bodies', async () => {
    const { ctx, invocations } = fakeContext()
    await apply(ctx, { port: 0 })
    const port = ctx.get('peerCarrierPort') as number
    const headers = { authorization: 'Bearer token' }

    const wrongMethod = await post(port, '/api/peer/handshake', {
      type: 'client-request', rpcId: 'r', method: 'peer/ready', payload: { args: {} },
    }, headers)
    expect(wrongMethod.status).toBe(400)

    const oversized = await post(port, '/api/peer/handshake', 'x'.repeat(256 * 1024 + 1), headers)
    expect(oversized.status).toBe(413)
    expect(invocations).toHaveLength(0)
  })
})
