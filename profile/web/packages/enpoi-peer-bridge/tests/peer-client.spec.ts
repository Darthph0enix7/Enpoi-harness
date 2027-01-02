import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { PEER_METHODS_DIGEST, PEER_SCHEMA_DIGEST, PairStore, open, requestAad, seal } from '@deepseek-ai/dsh-api-peer'
import { PeerBridgeError, PeerClient, type PeerFollowFrame, type PeerWebSocket } from '../src/peer-client.ts'
import { FakeSocket, rpcResponse, SNAPSHOT } from './helpers.ts'
import { buildPeerClient, registerConnectionsStoreResolver, resolveCallerTarget } from '../src/call-target.ts'

describe('PeerClient envelope', () => {
  it('gives up on a frozen device for read-only calls and says so, without limiting calls that change something', async () => {
    const limits: number[] = []
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => {
      limits.push(ms)
      const controller = new AbortController()
      setTimeout(() => { controller.abort(new Error('time limit')) }, 20)
      return controller.signal
    })
    try {
      const hang = ((_input: unknown, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => { reject(init.signal?.reason as Error) }, { once: true })
      })) as typeof fetch
      const client = new PeerClient({ endpoint: 'https://host:8443', device: 'caller', fetch: hang })
      await expect(client.callNamespace('peer', 'sessions', {})).rejects.toMatchObject({ code: 'peer/timeout' })
      await expect(client.handshake()).rejects.toMatchObject({ code: 'peer/target-unreachable' })
      expect(limits).toEqual([60_000, 10_000])
      const settled = await Promise.race([
        client.callNamespace('peer', 'prompt', {}).then(() => 'settled', () => 'settled'),
        new Promise(resolve => setTimeout(() => { resolve('still waiting') }, 60)),
      ])
      expect(settled).toBe('still waiting')
      expect(limits).toHaveLength(2)
    } finally {
      timeout.mockRestore()
    }
  })

  it('reports the harness peer package\'s wire identity, not a hardcoded copy', async () => {
    const requests: Record<string, unknown>[] = []
    const client = new PeerClient({
      endpoint: 'https://host', device: 'caller',
      fetch: async (_input, init) => {
        const body = JSON.parse(String(init?.body)) as { payload: { args: { request: Record<string, unknown> } } }
        requests.push(body.payload.args.request)
        return rpcResponse({ protocolVersion: 1, harnessVersion: 'host', schemaDigest: PEER_SCHEMA_DIGEST,
          methodsDigest: PEER_METHODS_DIGEST, hostDevice: 'h', capabilities: [], pairings: [] })
      },
    })
    await client.handshake()
    expect(requests[0]).toMatchObject({ schemaDigest: PEER_SCHEMA_DIGEST, protocolVersion: 1 })
  })
  it('clamps waitQuiescent to the bridge bound before it reaches the host', async () => {
    const requests: Record<string, unknown>[] = []
    const client = new PeerClient({
      endpoint: 'https://host', device: 'caller',
      fetch: async (_input, init) => {
        const body = JSON.parse(String(init?.body)) as { payload: { args: { request: Record<string, unknown> } } }
        requests.push(body.payload.args.request)
        return rpcResponse({ observation: 'observed', timedOut: true })
      },
    })
    await client.waitQuiescent({ alias: 'scratch', timeoutMs: 30_000 })
    expect(requests[0]).toMatchObject({ alias: 'scratch', timeoutMs: 10_000 })
    await client.waitQuiescent({ alias: 'scratch', timeoutMs: 2_500 })
    expect(requests[1]).toMatchObject({ timeoutMs: 2_500 })
  })

  it('compares both digests without refusing the host and preserves its instance identity', async () => {
    const warnings: string[] = []
    const client = new PeerClient({
      endpoint: 'https://host', device: 'caller', schemaDigest: 'local-shape', harnessVersion: '1.0.0',
      onCompatibilityWarning: (message) => { warnings.push(message) },
      fetch: async (_input, init) => {
        expect(init?.body).toEqual(expect.stringContaining('local-shape'))
        return rpcResponse({ instanceId: 'boot-1', capabilities: ['shape-digest'], schemaDigest: 'remote-shape', methodsDigest: 'remote-methods' })
      },
    })
    expect(await client.handshake()).toMatchObject({ instanceId: 'boot-1' })
    expect(warnings).toEqual([expect.stringContaining('schemaDigest'), expect.stringContaining('methodsDigest')])
  })

  it('sends receipt, ready, job update, and export calls with their exact request fields', async () => {
    const sent: unknown[] = []
    const client = new PeerClient({
      endpoint: 'https://host', device: 'caller',
      fetch: async (_input, init) => {
        if (typeof init?.body !== 'string') throw new Error('missing request body')
        const body = JSON.parse(init.body) as { method: string; payload: { args: { request: Record<string, unknown> } } }
        sent.push([body.method, body.payload.args.request])
        return rpcResponse({})
      },
    })
    const target = { alias: 'scratch' }
    await client.receipt({ ...target, requestId: 'req-1', kind: 'create' })
    await client.ready(target)
    await client.jobUpdate({ ...target, requestId: 'req-2', jobId: 'job-1', fence: 2 })
    await client.exportList(target)
    await client.exportFetch({ ...target, path: 'note', maxBytes: 64 })
    expect(sent).toEqual([
      ['peer/receipt', { alias: 'scratch', requestId: 'req-1', kind: 'create' }],
      ['peer/ready', target],
      ['peer/jobUpdate', { alias: 'scratch', requestId: 'req-2', jobId: 'job-1', fence: 2 }],
      ['peer/exportList', target],
      ['peer/exportFetch', { alias: 'scratch', path: 'note', maxBytes: 64 }],
    ])
  })

  it('wraps unary calls in the SRC request envelope and decodes values', async () => {
    const bodies: Array<{ url: string; body: Record<string, unknown> }> = []
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      bodies.push({ url: String(input), body: JSON.parse(String(init?.body)) as Record<string, unknown> })
      return rpcResponse({ target: { device: 'host', sessionId: 's1', exposure: 'debug' }, state: { latch: 'idle' }, cursor: 3 })
    }) as typeof fetch
    const client = new PeerClient({ endpoint: 'https://host:8443/', device: 'caller', fetch: fetchImpl })
    const value = await client.state({ kind: 'alias', alias: 'co-dev' })
    expect(value.cursor).toBe(3)
    expect(bodies[0]!.url).toBe('https://host:8443/api/peer/state')
    expect(bodies[0]!.body).toMatchObject({
      type: 'client-request',
      method: 'peer/state',
      payload: { args: { request: { target: { kind: 'alias', alias: 'co-dev' } } } },
    })
  })

  it('decodes structured peer failures and HTTP failures as target-unreachable', async () => {
    const failing = (async () => rpcResponse({ code: 'peer/not-paired', message: 'no pairing' }, false)) as typeof fetch
    const client = new PeerClient({ endpoint: 'https://host:8443', device: 'caller', fetch: failing })
    await expect(client.state({ kind: 'alias', alias: 'x' })).rejects.toMatchObject({ code: 'peer/not-paired' })

    const http500 = (async () => new Response('nope', { status: 500 })) as typeof fetch
    const dead = new PeerClient({ endpoint: 'https://host:8443', device: 'caller', fetch: http500 })
    await expect(dead.handshake()).rejects.toMatchObject({ code: 'peer/target-error' })

    const network = (async () => { throw new Error('econnrefused') }) as typeof fetch
    const offline = new PeerClient({ endpoint: 'https://host:8443', device: 'caller', fetch: network })
    await expect(offline.handshake()).rejects.toMatchObject({ code: 'peer/target-unreachable' })
  })

  it('sends models and selectModel in the same envelope', async () => {
    const bodies: Array<{ url: string; body: Record<string, unknown> }> = []
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      bodies.push({ url: String(input), body: JSON.parse(String(init?.body)) as Record<string, unknown> })
      return rpcResponse({ chains: [], models: [], selectableByThisAlias: { chains: [], models: [], requireZeroPrice: false, requireNoTraining: false, requireTools: false, allowSwitch: 'never' } })
    }) as typeof fetch
    const client = new PeerClient({ endpoint: 'https://host:8443', device: 'caller', fetch: fetchImpl })
    await client.models({ alias: 'co-dev', participant: { kind: 'peer', name: 'caller' }, filter: { zeroPrice: true }, cursor: 'c1', limit: 7 })
    await client.selectModel({
      target: { kind: 'alias', alias: 'co-dev' },
      participant: { kind: 'peer', name: 'caller' },
      requestId: 'sw-1',
      provider: 'antigravity',
      model: 'a',
      reasoningEffort: 'high',
    })
    expect(bodies.map(entry => entry.url)).toEqual([
      'https://host:8443/api/peer/models',
      'https://host:8443/api/peer/selectModel',
    ])
    expect(bodies[0]!.body).toMatchObject({
      method: 'peer/models',
      payload: { args: { request: { alias: 'co-dev', filter: { zeroPrice: true }, cursor: 'c1', limit: 7 } } },
    })
    expect(bodies[1]!.body).toMatchObject({
      method: 'peer/selectModel',
      payload: { args: { request: { requestId: 'sw-1', provider: 'antigravity', model: 'a', reasoningEffort: 'high' } } },
    })
  })

  it('reports the configured caller version and never a drifting literal', async () => {
    const requests: Record<string, unknown>[] = []
    const fetchImpl = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { payload: { args: { request: Record<string, unknown> } } }
      requests.push(body.payload.args.request)
      return rpcResponse({ protocolVersion: 1, harnessVersion: 'host', schemaDigest: '', hostDevice: 'h', capabilities: [], pairings: [] })
    }) as typeof fetch
    const explicit = new PeerClient({ endpoint: 'https://host', device: 'caller', fetch: fetchImpl, harnessVersion: '9.9.9-caller' })
    await explicit.handshake()
    expect(requests[0]!.harnessVersion).toBe('9.9.9-caller')
    // The default comes from the installed identity, so it is a real version,
    // not the retired hardcoded '0.1.6-alpha.2' literal.
    const resolved = new PeerClient({ endpoint: 'https://host', device: 'caller', fetch: fetchImpl })
    await resolved.handshake()
    expect(requests[1]!.harnessVersion).not.toBe('0.1.6-alpha.2')
    expect(String(requests[1]!.harnessVersion)).toMatch(/^\d+\.\d+\.\d+/u)
  })

  it('sends Authorization when a token is configured', async () => {
    const headers: Array<Record<string, string>> = []
    const fetchImpl = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      headers.push(init?.headers as Record<string, string>)
      return rpcResponse({ protocolVersion: 1, harnessVersion: 'x', schemaDigest: '', hostDevice: 'h', capabilities: [], pairings: [] })
    }) as typeof fetch
    const client = new PeerClient({ endpoint: 'https://host', device: 'caller', headers: { authorization: 'Bearer t' }, fetch: fetchImpl })
    await client.handshake()
    expect(headers[0]).toMatchObject({ authorization: 'Bearer t' })
  })
})

describe('PeerClient follow', () => {
  it('passes the pairing bearer to the follow socket as connection headers', async () => {
    const seen: Array<{ url: string; headers?: Record<string, string> }> = []
    const client = new PeerClient({
      endpoint: 'https://host:8443',
      device: 'caller',
      headers: { authorization: 'Bearer peer-secret' },
      webSocket: (url, headers) => {
        seen.push({ url, ...headers === undefined ? {} : { headers: { ...headers } } })
        return new FakeSocket((socket, id) => socket.end(id))
      },
    })
    await client.followOnce({ target: { kind: 'alias', alias: 'scratch' } }, AbortSignal.timeout(1000)).next().catch(() => undefined)
    expect(seen[0]).toMatchObject({ url: 'wss://host:8443/api/remote.mux', headers: { authorization: 'Bearer peer-secret' } })
  })

  it('keeps using the address that answered when the reply advertises a blocked home-network address', async () => {
    const lan = 'http://192.168.77.9:3080'
    const tailnet = 'https://order-test.example.ts.net:8443'
    const dialed: string[] = []
    const client = new PeerClient({
      endpoint: tailnet,
      endpoints: [tailnet, lan],
      device: 'caller',
      fetch: (async (input: RequestInfo | URL) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
        dialed.push(new URL(url).origin)
        if (url.startsWith(lan)) throw new TypeError('fetch failed')
        return new Response(JSON.stringify({
          result: { ok: true, value: { cursor: 1 } },
          endpoints: [{ url: lan, kind: 'lan' }, { url: tailnet, kind: 'tailnet' }],
        }), { status: 200, headers: { 'content-type': 'application/json' } })
      }) as typeof fetch,
    })
    for (let call = 0; call < 3; call += 1) await client.state({ kind: 'alias', alias: 'laptop' })
    expect(dialed).toEqual([tailnet, tailnet, tailnet])
  })

  it('rotates to the next endpoint when a live follow connection closes', async () => {
    const seen: string[] = []
    const running = { ...SNAPSHOT.state, latch: 'running' as const }
    const client = new PeerClient({
      endpoint: 'https://first',
      endpoints: ['https://second'],
      device: 'caller',
      backoff: { initialMs: 1, maxMs: 1, factor: 1 },
      maxReconnects: 3,
      webSocket: (url) => {
        seen.push(url)
        return new FakeSocket((socket, id) => {
          if (url.includes('//first')) {
            socket.frame(id, { ...SNAPSHOT, cursor: 0, state: running })
            socket.frame(id, { type: 'gap', fromSeq: 1, toSeq: null, reason: 'upstream-closed', resync: 'refollow-and-page' })
          } else {
            socket.frame(id, { ...SNAPSHOT, cursor: 1, state: running, records: [{ seq: 1, time: 1, type: 'assistant/message', data: {} }] })
          }
        })
      },
    })
    const frames: PeerFollowFrame[] = []
    for await (const frame of client.follow({ target: { kind: 'alias', alias: 'scratch' } }, AbortSignal.timeout(1000))) {
      frames.push(frame)
      if (frame.type === 'snapshot' && frame.cursor === 1) break
    }
    expect(seen.some(url => url.includes('//second'))).toBe(true)
    expect(frames.some(frame => frame.type === 'snapshot' && frame.cursor === 1)).toBe(true)
  })

  it('bounds explicit gap retries when a busy snapshot repeats without forward progress', async () => {
    let generations = 0
    const busy = { ...SNAPSHOT.state, latch: 'running' as const }
    const client = new PeerClient({ endpoint: 'https://host', device: 'caller', backoff: { initialMs: 1, maxMs: 1, factor: 1 },
      webSocket: () => new FakeSocket((socket, id) => {
        generations += 1
        socket.frame(id, { ...SNAPSHOT, cursor: 1, state: busy })
        socket.frame(id, { type: 'gap', fromSeq: 2, toSeq: 2, reason: 'idle-timeout', resync: 'refollow-and-page' })
      }),
    })
    await expect((async () => {
      for await (const frame of client.follow({ target: { kind: 'alias', alias: 'scratch' } }, AbortSignal.timeout(1000))) expect(frame.type).not.toBe('end')
    })()).rejects.toMatchObject({ code: 'peer/gap' })
    expect(generations).toBe(4)
  })

  it('ends a settled target when the generation closes after its complete opening snapshot', async () => {
    let generations = 0
    const frames: string[] = []
    const client = new PeerClient({ endpoint: 'https://host', device: 'caller', backoff: { initialMs: 1, maxMs: 1, factor: 1 },
      webSocket: () => new FakeSocket((socket, id) => {
        generations += 1
        socket.frame(id, { ...SNAPSHOT, cursor: 7 })
        socket.frame(id, { type: 'gap', fromSeq: 8, toSeq: null, reason: 'upstream-closed', resync: 'refollow-and-page' })
      }),
    })
    for await (const frame of client.follow({ target: { kind: 'alias', alias: 'scratch' } }, AbortSignal.timeout(1000))) frames.push(frame.type)
    expect(frames).toEqual(['snapshot', 'end'])
    expect(generations).toBe(1)
  })
  it('acks each consumed item in order, skips the gap, then repairs on a new generation', async () => {
    const acks: unknown[] = []
    const calls: string[] = []
    let generation = 0
    const client = new PeerClient({
      endpoint: 'https://host', device: 'caller', backoff: { initialMs: 1, maxMs: 1, factor: 1 },
      fetch: async () => { calls.push('page'); return rpcResponse({ records: [{ seq: 2, time: 0, type: 'user/message', data: {} }], hasMore: false }) },
      webSocket: () => {
        const current = ++generation
        return new FakeSocket((socket, id) => {
          calls.push(`open-${current}`)
          socket.frame(id, { ...SNAPSHOT, cursor: current === 1 ? 1 : 3 })
        }, (socket, id, ack) => {
          acks.push(ack)
          if (current === 1 && acks.length === 1) socket.frame(id, { type: 'state', state: SNAPSHOT.state, cursor: 1 })
          else if (current === 1) {
            socket.emit('message', { data: JSON.stringify({ type: 'item', streamId: id, value: { type: 'gap', fromSeq: 2, toSeq: 2, reason: 'queue-overflow', resync: 'refollow-and-page' } }) })
            socket.emit('message', { data: JSON.stringify({ type: 'error', streamId: id, error: { code: 'peer/gap' } }) })
          } else socket.frame(id, { type: 'end', reason: 'target-detached' })
        })
      },
    })
    const frames: string[] = []
    for await (const frame of client.follow({ target: { kind: 'alias', alias: 'scratch' } }, AbortSignal.timeout(150))) {
      frames.push(frame.type)
      if (frame.type === 'end') break
    }
    expect(frames).toEqual(['snapshot', 'state', 'gap', 'event', 'snapshot', 'end'])
    expect(acks).toEqual([{ type: 'ack', frame: 1 }, { type: 'ack', frame: 2 }, { type: 'ack', frame: 1 }])
    expect(calls).toEqual(['open-1', 'open-2', 'page'])
  })

  it('names follow-capacity once its reconnect budget is spent', async () => {
    let opens = 0
    const client = new PeerClient({ endpoint: 'https://host', device: 'caller', maxReconnects: 0,
      webSocket: () => new FakeSocket((socket, id) => {
        opens += 1
        socket.emit('message', { data: JSON.stringify({ type: 'error', streamId: id, error: { code: 'peer/unavailable', details: { reason: 'follow-capacity' } } }) })
      }),
    })
    await expect(client.follow({ target: { kind: 'alias', alias: 'scratch' } }, AbortSignal.timeout(150)).next()).rejects.toMatchObject({ message: expect.stringContaining('back off') })
    expect(opens).toBe(1)
  })

  it('waits for a free follow slot instead of failing the running work', async () => {
    let opens = 0
    const client = new PeerClient({ endpoint: 'https://host', device: 'caller', backoff: { initialMs: 1, maxMs: 1, factor: 1 },
      webSocket: () => new FakeSocket((socket, id) => {
        opens += 1
        if (opens < 3) socket.emit('message', { data: JSON.stringify({ type: 'error', streamId: id, error: { code: 'peer/unavailable', details: { reason: 'follow-capacity' } } }) })
        else socket.frame(id, SNAPSHOT)
      }),
    })
    const first = await client.follow({ target: { kind: 'alias', alias: 'scratch' } }, AbortSignal.timeout(2_000)).next()
    expect(first.value).toMatchObject({ type: 'snapshot' })
    expect(opens).toBe(3)
  })

  it('streams frames and surfaces stream error frames', async () => {
    const sockets: FakeSocket[] = []
    const client = new PeerClient({
      endpoint: 'https://host',
      device: 'caller',
      fetch: (async () => rpcResponse({})) as typeof fetch,
      webSocket: (): PeerWebSocket => {
        const socket = new FakeSocket((self, streamId) => {
          self.frame(streamId, SNAPSHOT)
          self.end(streamId)
        })
        sockets.push(socket)
        return socket
      },
      maxReconnects: 0,
    })
    const controller = new AbortController()
    const frames: PeerFollowFrame[] = []
    for await (const frame of client.followOnce({ target: { kind: 'alias', alias: 'x' } }, controller.signal)) frames.push(frame)
    expect(frames.map(frame => frame.type)).toEqual(['snapshot'])
    expect(sockets[0]!.sent[0]).toContain('peer/follow')
  })

  it('reconnects with backoff after a dead generation', async () => {
    let generation = 0
    const client = new PeerClient({
      endpoint: 'https://host',
      device: 'caller',
      fetch: (async () => rpcResponse({})) as typeof fetch,
      backoff: { initialMs: 1, maxMs: 2, factor: 2 },
      webSocket: (): PeerWebSocket => {
        generation += 1
        const current = generation
        return new FakeSocket((self, streamId) => {
          if (current === 1) self.end(streamId)
          else {
            self.frame(streamId, SNAPSHOT)
            self.end(streamId)
          }
        })
      },
    })
    const controller = new AbortController()
    let snapshots = 0
    for await (const frame of client.follow({ target: { kind: 'alias', alias: 'x' } }, controller.signal)) {
      if (frame.type === 'snapshot') snapshots += 1
      if (snapshots === 1) controller.abort()
    }
    expect(generation).toBe(2)
    expect(snapshots).toBe(1)
  })

  it('repairs a durable hole through peer.page before the new snapshot', async () => {
    let generation = 0
    const pages: unknown[] = []
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { method: string; payload: { args: { request: unknown } } }
      expect(body.method).toBe('peer/page')
      pages.push(body.payload.args.request)
      return rpcResponse({ records: [{ seq: 6, time: 1, type: 'assistant/message', data: {} }], hasMore: false })
    }) as typeof fetch
    const client = new PeerClient({
      endpoint: 'https://host',
      device: 'caller',
      fetch: fetchImpl,
      backoff: { initialMs: 1, maxMs: 2, factor: 2 },
      webSocket: (): PeerWebSocket => {
        generation += 1
        const current = generation
        return new FakeSocket((self, streamId) => {
          if (current === 1) {
            self.frame(streamId, { ...SNAPSHOT, cursor: 5 })
            self.end(streamId)
          } else {
            self.frame(streamId, {
              ...SNAPSHOT,
              cursor: 8,
              records: [{ seq: 8, time: 2, type: 'assistant/message', data: {} }],
            })
            self.end(streamId)
          }
        })
      },
    })
    const controller = new AbortController()
    const seen: string[] = []
    for await (const frame of client.follow({ target: { kind: 'alias', alias: 'x' } }, controller.signal)) {
      if (frame.type === 'event') seen.push(`event:${String(frame.record.seq)}`)
      if (frame.type === 'snapshot') seen.push(`snapshot:${String(frame.cursor)}`)
      if (seen.includes('snapshot:8')) controller.abort()
    }
    expect(seen).toEqual(['snapshot:5', 'event:6', 'snapshot:8'])
    expect(pages).toHaveLength(1)
  })

  it('gives up with target-unreachable after maxReconnects', async () => {
    const client = new PeerClient({
      endpoint: 'https://host:9',
      device: 'caller',
      fetch: (async () => rpcResponse({})) as typeof fetch,
      backoff: { initialMs: 1, maxMs: 2, factor: 2 },
      maxReconnects: 1,
      webSocket: (): PeerWebSocket => new FakeSocket((self, streamId) => { self.end(streamId) }),
    })
    const controller = new AbortController()
    await expect(async () => {
      for await (const _frame of client.follow({ target: { kind: 'alias', alias: 'x' } }, controller.signal)) {
        // drain
      }
    }).rejects.toMatchObject({ code: 'peer/target-unreachable', endpoint: 'https://host:9' })
  })

  it('rethrows version skew instead of retrying', async () => {
    let generation = 0
    const client = new PeerClient({
      endpoint: 'https://host',
      device: 'caller',
      fetch: (async () => rpcResponse({})) as typeof fetch,
      backoff: { initialMs: 1, maxMs: 2, factor: 2 },
      webSocket: (): PeerWebSocket => {
        generation += 1
        return new FakeSocket((self, streamId) => {
          self.fail(streamId, { code: 'peer/version-skew', message: 'skew' })
        })
      },
    })
    const controller = new AbortController()
    await expect(async () => {
      for await (const _frame of client.follow({ target: { kind: 'alias', alias: 'x' } }, controller.signal)) {
        // drain
      }
    }).rejects.toThrowError(PeerBridgeError)
    expect(generation).toBe(1)
  })

  it('rethrows caller-terminal peer errors instead of retrying at backoff cadence', async () => {
    for (const code of ['peer/not-paired', 'peer/not-found', 'peer/forbidden']) {
      let generation = 0
      const client = new PeerClient({
        endpoint: 'https://host',
        device: 'caller',
        fetch: (async () => rpcResponse({})) as typeof fetch,
        backoff: { initialMs: 1, maxMs: 2, factor: 2 },
        webSocket: (): PeerWebSocket => {
          generation += 1
          return new FakeSocket((self, streamId) => {
            self.fail(streamId, { code, message: 'terminal' })
          })
        },
      })
      const controller = new AbortController()
      await expect(async () => {
        for await (const _frame of client.follow({ target: { kind: 'alias', alias: 'x' } }, controller.signal)) {
          // drain
        }
      }).rejects.toMatchObject({ code })
      expect(generation).toBe(1)
    }
  })

  it('warns with the missing range when a repair cannot prove contiguity', async () => {
    const warnings: Array<{ from: number; to: number }> = []
    let generation = 0
    const fetchImpl = (async () => rpcResponse({
      records: [{ seq: 7, time: 1, type: 'assistant/message', data: {} }],
      hasMore: false,
    })) as typeof fetch
    const client = new PeerClient({
      endpoint: 'https://host',
      device: 'caller',
      fetch: fetchImpl,
      backoff: { initialMs: 1, maxMs: 2, factor: 2 },
      onWarning: hole => { warnings.push(hole) },
      webSocket: (): PeerWebSocket => {
        generation += 1
        const current = generation
        return new FakeSocket((self, streamId) => {
          if (current === 1) {
            self.frame(streamId, { ...SNAPSHOT, cursor: 5 })
            self.end(streamId)
          } else {
            self.frame(streamId, {
              ...SNAPSHOT,
              cursor: 8,
              records: [{ seq: 8, time: 2, type: 'assistant/message', data: {} }],
            })
            self.end(streamId)
          }
        })
      },
    })
    const controller = new AbortController()
    const seen: string[] = []
    for await (const frame of client.follow({ target: { kind: 'alias', alias: 'x' } }, controller.signal)) {
      if (frame.type === 'event') seen.push(`event:${String(frame.record.seq)}`)
      if (frame.type === 'snapshot') seen.push(`snapshot:${String(frame.cursor)}`)
      if (seen.includes('snapshot:8')) controller.abort()
    }
    expect(seen).toEqual(['snapshot:5', 'event:7', 'snapshot:8'])
    expect(warnings).toEqual([{ from: 6, to: 7 }])
  })
})

describe('finding 2: bridge follow against 2.80', () => {
  const SEAL_KEY = 'A'.repeat(43)
  const PAIR_ID = 'pair-1'
  function sealedHandshake(capabilities: readonly string[]): Response {
    const value = {
      protocolVersion: 1, harnessVersion: '2.80', schemaDigest: 'd', hostDevice: 'host-a',
      instanceId: 'i', capabilities, pairings: [],
    }
    const envelope = seal(SEAL_KEY, JSON.stringify({ result: { ok: true, value } }), `POST /api/peer/handshake ${PAIR_ID} res`)
    return new Response(JSON.stringify(envelope), { status: 200, headers: { 'content-type': 'application/json' } })
  }
  it('uses the bearer header on loopback plain HTTP for a 2.80 peer', async () => {
    const seen: Array<Readonly<Record<string, string>> | undefined> = []
    const client = new PeerClient({
      endpoint: 'http://127.0.0.1:3080',
      device: 'caller',
      peerName: 'host-a',
      headers: { authorization: 'Bearer old-bearer' },
      seal: { pairId: PAIR_ID, sealKey: SEAL_KEY },
      fetch: (async () => sealedHandshake([])) as typeof fetch,
      webSocket: (_url, headers) => {
        seen.push(headers)
        return new FakeSocket((socket, id) => socket.end(id))
      },
    })
    await client.followOnce({ target: { kind: 'alias', alias: 'scratch' } }, AbortSignal.timeout(1000)).next().catch(() => undefined)
    expect(seen[0]).toEqual({ authorization: 'Bearer old-bearer' })
  })
  it('refuses plain LAN follow for a 2.80 peer without sending the bearer', async () => {
    const seen: Array<Readonly<Record<string, string>> | undefined> = []
    const client = new PeerClient({
      endpoint: 'http://192.168.1.5:3080',
      device: 'caller',
      peerName: 'host-a',
      headers: { authorization: 'Bearer old-bearer' },
      seal: { pairId: PAIR_ID, sealKey: SEAL_KEY },
      fetch: (async () => sealedHandshake([])) as typeof fetch,
      webSocket: (_url, headers) => {
        seen.push(headers)
        return new FakeSocket((socket, id) => socket.end(id))
      },
    })
    await expect(client.followOnce({ target: { kind: 'alias', alias: 'scratch' } }, AbortSignal.timeout(1000)).next())
      .rejects.toMatchObject({ code: 'peer/follow-needs-update', message: 'Update host-a' })
    expect(seen).toEqual([])
  })
})

describe('finding 4: bridge caller sends its own addresses and persists learned ones', () => {
  it('uses the real PairStore as the source of local endpoints and port, and persists learned endpoints', async () => {
    const root = mkdtempSync(join(tmpdir(), 'bridge-local-endpoints-'))
    const pairingsPath = join(root, 'pairings.yaml')
    writeFileSync(pairingsPath, 'version: 1\ndevice: this-host\npairings: []\n')
    const store = new PairStore({
      connectionsDir: join(root, 'connections'),
      identityPath: join(root, 'connections', 'identity.json'),
      pairsDir: join(root, 'connections', 'pairs'),
      endpoints: () => [{ url: 'http://192.168.1.9:3080', kind: 'lan' }],
      port: () => 3080,
    })
    const peerStore = new PairStore({
      connectionsDir: join(root, 'peer', 'connections'),
      identityPath: join(root, 'peer', 'connections', 'identity.json'),
      pairsDir: join(root, 'peer', 'connections', 'pairs'),
    })
    const peerIdentity = peerStore.identity()
    await store.commitPair({
      deviceId: peerIdentity.deviceId,
      name: 'laptop',
      peerPublicKeys: { x25519: peerIdentity.keys.x25519Public, ed25519: peerIdentity.keys.ed25519Public },
      nonce: 'nonce-bridge',
      endpoints: [{ url: 'http://192.168.1.5:3080', kind: 'lan' }],
      fingerprint: 'aaaa-bbbb-cccc-dddd',
    })
    const ctx = { get: (key: string) => key === 'connectionsService' ? { store } : undefined }
    registerConnectionsStoreResolver(pairingsPath, ctx as never)
    const localId = store.identity().deviceId
    const secret = store.secretFor(peerIdentity.deviceId)!
    const seen: Array<{ endpoints?: unknown; port?: number }> = []
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      if (url.endsWith('/api/peer/state')) {
        const envelope = JSON.parse(String(init?.body)) as Parameters<typeof open>[1]
        const inner = JSON.parse(open(secret.sealKey, envelope, requestAad('POST', '/api/peer/state', localId)).toString('utf8')) as {
          endpoints?: unknown
          port?: number
        }
        seen.push(inner)
        const reply = seal(secret.sealKey, JSON.stringify({
          result: { ok: true, value: { cursor: 1 } },
          endpoints: [{ url: 'http://192.168.1.77:3080', kind: 'lan' }],
        }), `POST /api/peer/state ${localId} res`)
        return new Response(JSON.stringify(reply), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      return new Response('{}', { status: 404 })
    }) as typeof fetch
    const first = resolveCallerTarget(pairingsPath, 'laptop')
    const client = buildPeerClient(first.pairing, { pairingsPath, fetch: fetchImpl })
    await expect(client.state({ kind: 'alias', alias: 'laptop' })).resolves.toMatchObject({ cursor: 1 })
    expect(seen[0]?.endpoints).toEqual([{ url: 'http://192.168.1.9:3080', kind: 'lan' }])
    expect(seen[0]?.port).toBe(3080)
    // The learned address is persisted through the store and a newly built client uses it.
    expect(store.listPairs().find(pair => pair.deviceId === peerIdentity.deviceId)?.endpoints.map(e => e.url))
      .toEqual(['http://192.168.1.77:3080'])
    const second = resolveCallerTarget(pairingsPath, 'laptop')
    const secondClient = buildPeerClient(second.pairing, { pairingsPath })
    const secondOptions = (secondClient as unknown as { options: { endpoint: string; endpoints?: readonly string[] } }).options
    expect(secondOptions.endpoint).toBe('http://192.168.1.77:3080')
    expect(secondOptions.endpoints).toEqual(['http://192.168.1.77:3080'])
  })

  it('starts at the address that answered last and seals a plain-HTTP fallback', () => {
    const pairingsPath = '/nonexistent/confirmed/pairings.yaml'
    const lan = 'http://192.168.1.9:3080'
    const tailnet = 'https://laptop.example.ts.net:8443'
    const store = {
      listPairs: () => [{ deviceId: 'device-b', endpoints: [{ url: lan }, { url: tailnet }], activeTransport: { url: tailnet } }],
      currentEndpoints: async () => [],
      localPort: () => 3080,
      updateEndpoints: () => {},
    }
    registerConnectionsStoreResolver(pairingsPath, { get: () => ({ store }) } as never)
    const client = buildPeerClient({
      alias: 'laptop', peer: 'device-b', endpoint: lan, localPairId: 'device-a', sealKey: 'a'.repeat(43),
    } as never, { pairingsPath })
    const options = (client as unknown as { options: { endpoint: string; endpoints?: readonly string[]; seal?: unknown } }).options
    expect(options.endpoint).toBe(tailnet)
    expect(options.endpoints).toEqual([tailnet, lan])
    expect(options.seal).toMatchObject({ pairId: 'device-a' })
  })
})
