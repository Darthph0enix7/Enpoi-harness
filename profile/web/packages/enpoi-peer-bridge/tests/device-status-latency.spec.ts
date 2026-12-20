/**
 * peer_status device list latency: every paired device is probed in parallel
 * under a short per-device budget, the underlying fetch is aborted on timeout
 * (no dangling sockets), and recent offline results are cached so a repeated
 * call with unreachable devices is instant.
 */
import { mkdtempSync, writeFileSync } from 'node:fs'
import { createServer, type AddressInfo, type Server, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it } from 'vitest'
import { registerTools } from '../src/index.ts'
import type { PeerWebSocket } from '../src/peer-client.ts'

interface RegisteredTool {
  name: string
  execute: (args: unknown, exec?: unknown) => Promise<Record<string, unknown>>
}

interface Blackhole {
  readonly endpoint: string
  readonly sockets: Set<Socket>
  readonly connections: () => number
  readonly close: () => Promise<void>
}

async function startBlackhole(): Promise<Blackhole> {
  const sockets = new Set<Socket>()
  let connections = 0
  const server: Server = createServer((socket) => {
    connections += 1
    sockets.add(socket)
    socket.on('data', () => {})
    socket.on('close', () => { sockets.delete(socket) })
    socket.on('error', () => {})
    // Accept and never answer: the peer is a black hole.
  })
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve) })
  const address = server.address() as AddressInfo
  return {
    endpoint: `http://127.0.0.1:${String(address.port)}`,
    sockets,
    connections: () => connections,
    close: async () => {
      for (const socket of sockets) socket.destroy()
      await new Promise<void>((resolve) => { server.close(() => { resolve() }) })
    },
  }
}

function makeHarness(pairingsPath: string, options: {
  readonly statusProbeTimeoutMs?: number
  readonly fetch?: typeof fetch
}) {
  const tools = new Map<string, RegisteredTool>()
  const ctx = {
    tools: { register: (definition: RegisteredTool) => { tools.set(definition.name, definition); return () => {} } },
    get: () => undefined,
    emit: () => {},
    logger: { error: () => {}, warn: () => {}, info: () => {}, debug: () => {} },
  } as unknown as Context
  registerTools(ctx, {
    pairingsPath,
    settleMs: 10,
    probeIntervalMs: 0,
    ...(options.statusProbeTimeoutMs === undefined ? {} : { statusProbeTimeoutMs: options.statusProbeTimeoutMs }),
    statusOfflineCacheMs: 30_000,
  }, {
    ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
    webSocket: () => ({} as PeerWebSocket),
  })
  const exec = { signal: new AbortController().signal, agent: {} }
  return { tools, exec }
}

const cleanup: (() => Promise<void>)[] = []
afterEach(async () => {
  while (cleanup.length > 0) await cleanup.pop()!()
})

describe('peer_status device list latency', () => {
  it('bounds total latency with blackhole and non-routable endpoints, aborts sockets, and caches offline rows', async () => {
    const blackholeA = await startBlackhole()
    const blackholeB = await startBlackhole()
    cleanup.push(blackholeA.close, blackholeB.close)
    const dir = mkdtempSync(join(tmpdir(), 'peer-status-latency-'))
    const pairingsPath = join(dir, 'pairings.yaml')
    writeFileSync(pairingsPath, [
      'version: 1',
      'device: serverlocal',
      'pairings:',
      '  - alias: pc',
      '    peer: pc',
      '    exposure: debug',
      `    endpoint: ${blackholeA.endpoint}`,
      '  - alias: macbook',
      '    peer: macbook',
      '    exposure: debug',
      `    endpoint: ${blackholeB.endpoint}`,
      '  - alias: nowhere',
      '    peer: nowhere',
      '    exposure: debug',
      '    endpoint: http://192.0.2.1:9',
      '',
    ].join('\n'))
    const h = makeHarness(pairingsPath, { statusProbeTimeoutMs: 300 })
    const started = Date.now()
    const list = await h.tools.get('peer_status')!.execute({}, h.exec)
    const elapsed = Date.now() - started
    expect(list.ok).toBe(true)
    expect(elapsed).toBeLessThan(1_500)
    const devices = list.devices as Record<string, unknown>[]
    for (const id of ['pc', 'macbook', 'nowhere']) {
      const row = devices.find(device => device.id === id)
      expect(row, id).toMatchObject({ online: false })
      expect((row?.error as Record<string, unknown>).code, id).toBe('device_offline')
    }
    // Aborted fetches close their sockets instead of leaving them dangling.
    await expect.poll(() => blackholeA.sockets.size + blackholeB.sockets.size, { timeout: 2_000 }).toBe(0)
    const connectionsAfterFirst = blackholeA.connections() + blackholeB.connections()
    expect(connectionsAfterFirst).toBeGreaterThan(0)

    const secondStarted = Date.now()
    const repeat = await h.tools.get('peer_status')!.execute({}, h.exec)
    const secondElapsed = Date.now() - secondStarted
    expect(secondElapsed).toBeLessThan(250)
    expect(repeat.ok).toBe(true)
    expect(blackholeA.connections() + blackholeB.connections()).toBe(connectionsAfterFirst)
  })

  it('passes an aborted signal to a hung fetch and reuses the cached offline result', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'peer-status-fetch-'))
    const pairingsPath = join(dir, 'pairings.yaml')
    writeFileSync(pairingsPath, [
      'version: 1',
      'device: serverlocal',
      'pairings:',
      '  - alias: pc',
      '    peer: pc',
      '    exposure: debug',
      '    endpoint: https://pc.example:8443',
      '',
    ].join('\n'))
    const signals: AbortSignal[] = []
    let calls = 0
    const fetchMock: typeof fetch = ((_input: unknown, init?: RequestInit) => {
      calls += 1
      const signal = init?.signal ?? undefined
      if (signal !== undefined && signal !== null) signals.push(signal)
      return new Promise<Response>((_resolve, reject) => {
        if (signal !== undefined && signal !== null) {
          signal.addEventListener('abort', () => { reject(signal.reason ?? new Error('aborted')) }, { once: true })
        }
      })
    }) as typeof fetch
    const h = makeHarness(pairingsPath, { statusProbeTimeoutMs: 120, fetch: fetchMock })
    const started = Date.now()
    const list = await h.tools.get('peer_status')!.execute({}, h.exec)
    const elapsed = Date.now() - started
    expect(elapsed).toBeLessThan(600)
    expect(list.ok).toBe(true)
    const pc = (list.devices as Record<string, unknown>[]).find(device => device.id === 'pc')
    expect(pc).toMatchObject({ online: false })
    expect((pc?.error as Record<string, unknown>).code).toBe('device_offline')
    expect(calls).toBe(1)
    expect(signals[0]?.aborted).toBe(true)

    const secondStarted = Date.now()
    const repeat = await h.tools.get('peer_status')!.execute({}, h.exec)
    expect(Date.now() - secondStarted).toBeLessThan(100)
    expect(repeat.ok).toBe(true)
    expect(calls).toBe(1)
  })
})
