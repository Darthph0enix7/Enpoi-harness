/**
 * Unit coverage for remote device administration (`peer.admin.*`) and the
 * owner-facing `peerAdmin` dashboard namespace: exposure gate, audited calls,
 * update delegation, restart marker, offline rows, and the self row.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type AddressInfo, type Server, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { withPeerAuth } from '../src/host.ts'
import { PeerPairingsStore } from '../src/pairings.ts'
import { PeerAdminService } from '../src/admin/service.ts'
import { PeerDashboardService } from '../src/admin/dashboard.ts'
import { ExecAuditLog } from '../src/remote-exec/audit.ts'
import type { PeerAdminUpdateService } from '../src/admin/types.ts'

const roots: string[] = []
const contexts: Context[] = []

afterEach(() => {
  for (const ctx of contexts.splice(0)) void ctx.fiber.dispose()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function tempRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'w112-admin-'))
  roots.push(root)
  return root
}

function writePairing(root: string, exposure: 'debug' | 'answer-only', extra: readonly string[] = []): PeerPairingsStore {
  const pairingsPath = join(root, 'pairings.yaml')
  writeFileSync(pairingsPath, [
    'version: 1',
    'device: host-b',
    'pairings:',
    '  - alias: caller',
    '    peer: host-a',
    `    exposure: ${exposure}`,
    '    insecure: true',
    '    create:',
    '      freshOnly: true',
    ...extra,
  ].join('\n'))
  return new PeerPairingsStore(pairingsPath, join(root, 'peer-state.json'), { pairsDir: join(root, 'pairs') })
}

function fakeUpdate(): PeerAdminUpdateService & { calls: string[] } {
  const calls: string[] = []
  const status = { state: 'available', current: { version: '0.2.3-enpoi.2.59', commit: 'abc', channel: 'stable' }, latest: { version: '0.2.3-enpoi.2.60', commit: 'def', releasedAt: '', notes: [] } }
  let run: unknown = null
  return {
    calls,
    status: () => status,
    run: () => run,
    checkNow: async () => { calls.push('check'); return status },
    start: async () => {
      calls.push('prepare')
      run = { runId: 'r1', target: '0.2.3-enpoi.2.60', channel: 'stable', mode: 'prepare', phase: 'prepared', step: 7, steps: 9, staged: true, result: null, lastLine: 'staged' }
      return run
    },
    apply: () => {
      calls.push('apply')
      run = { runId: 'r2', target: '0.2.3-enpoi.2.60', channel: 'stable', mode: 'apply', phase: 'applying', step: 8, steps: 9, staged: false, result: null }
      return run
    },
  }
}

function mountAdmin(root: string, options: {
  exposure?: 'debug' | 'answer-only'
  update?: PeerAdminUpdateService | undefined
  restart?: (request: {
    readonly maxWaitSec?: number
    readonly reason?: string
    readonly caller: string
  }) => { readonly deadlineAt: number; readonly unit: string; readonly profile: string }
} = {}): { service: PeerAdminService; auditPath: string } {
  const pairings = writePairing(root, options.exposure ?? 'debug')
  const ctx = new Context()
  contexts.push(ctx)
  const auditPath = join(root, 'audit.jsonl')
  const service = new PeerAdminService(ctx, {
    pairings,
    home: root,
    audit: new ExecAuditLog(auditPath, 64 * 1024),
    now: () => 1_700_000_000_000,
    uptimeSec: () => 125,
    sleepMode: () => 'awake',
    ...(options.update === undefined ? { update: () => undefined } : { update: () => options.update }),
    ...(options.restart === undefined ? {} : { restart: options.restart }),
  })
  return { service, auditPath }
}

describe('peer.admin service', () => {
  it('reports build, OS, uptime, sleep mode, and update state on a debug pair', async () => {
    const root = tempRoot()
    const update = fakeUpdate()
    const { service, auditPath } = mountAdmin(root, { update })
    const info = await withPeerAuth(undefined, async () => service.info({}))
    expect(info.ok).toBe(true)
    expect(info.device).toBe('host-a')
    expect(info.alias).toBe('caller')
    expect(info.version.length).toBeGreaterThan(0)
    expect(info.channel).toBe('stable')
    expect(info.uptimeSec).toBe(125)
    expect(info.lastRestartAt).toBe(1_700_000_000_000 - 125_000)
    expect(info.sleepMode).toBe('awake')
    expect(info.update.state).toBe('available')
    expect(info.update.latestVersion).toBe('0.2.3-enpoi.2.60')
    expect(info.update.prepared).toBe(false)
    expect(readFileSync(auditPath, 'utf8')).toContain('"kind":"admin"')
  })

  it('refuses a pair without full-control (debug) exposure', async () => {
    const root = tempRoot()
    const { service } = mountAdmin(root, { exposure: 'answer-only', update: fakeUpdate() })
    await expect(withPeerAuth(undefined, async () => service.info({}))).rejects.toMatchObject({
      code: 'peer/forbidden',
      details: { reason: 'exposure' },
    })
  })

  it('delegates check, prepare, and apply to the update service', async () => {
    const root = tempRoot()
    const update = fakeUpdate()
    const { service } = mountAdmin(root, { update })
    const check = await withPeerAuth(undefined, async () => service.update({ action: 'check' }))
    expect(check.accepted).toBe(true)
    expect(check.state.state).toBe('available')
    const prepare = await withPeerAuth(undefined, async () => service.update({ action: 'prepare' }))
    expect(prepare.accepted).toBe(true)
    expect(prepare.state.prepared).toBe(true)
    expect(prepare.state.preparedVersion).toBe('0.2.3-enpoi.2.60')
    expect(prepare.run?.phase).toBe('prepared')
    const apply = await withPeerAuth(undefined, async () => service.update({ action: 'apply' }))
    expect(apply.accepted).toBe(true)
    expect(apply.run?.phase).toBe('applying')
    expect(update.calls).toEqual(['check', 'prepare', 'apply'])
  })

  it('refuses when the target has no update service mounted', async () => {
    const root = tempRoot()
    const { service } = mountAdmin(root, { update: undefined })
    await expect(withPeerAuth(undefined, async () => service.update({ action: 'check' }))).rejects.toMatchObject({
      code: 'peer/unavailable',
      details: { reason: 'update-service-unavailable' },
    })
  })

  it('rejects an unknown update action without calling the service', async () => {
    const root = tempRoot()
    const update = fakeUpdate()
    const { service } = mountAdmin(root, { update })
    await expect(withPeerAuth(undefined, async () => service.update({ action: 'nope' as never }))).rejects.toMatchObject({
      code: 'gateway/bad-request',
    })
    expect(update.calls).toEqual([])
  })

  it('writes the existing after-turn restart marker for a graceful restart', async () => {
    const root = tempRoot()
    const fs = await import('node:fs')
    fs.mkdirSync(join(root, 'harness'), { recursive: true })
    writeFileSync(join(root, 'harness', 'install-state.json'), JSON.stringify({ serviceUnit: 'dsh-test.service' }))
    const { service } = mountAdmin(root)
    const result = await withPeerAuth(undefined, async () => service.restart({ maxWaitSec: 30, reason: 'upgrade' }))
    expect(result.scheduled).toBe(true)
    expect(result.mode).toBe('after-turn')
    const markerPath = join(root, 'state', 'restart-after-turn.json')
    expect(existsSync(markerPath)).toBe(true)
    const marker = JSON.parse(readFileSync(markerPath, 'utf8')) as Record<string, unknown>
    expect(marker.version).toBe(1)
    expect(marker.waitAll).toBe(true)
    expect(marker.sessionId).toBe('service')
    expect(marker.deadline).toBe(1_700_000_000_000 + 30_000)
  })

  it('records userConfirmed in the update and restart audit entries', async () => {
    const root = tempRoot()
    const update = fakeUpdate()
    const { service, auditPath } = mountAdmin(root, { update })
    await withPeerAuth(undefined, async () => service.update({ action: 'check', userConfirmed: true }))
    await withPeerAuth(undefined, async () => service.restart({ userConfirmed: true }))
    const entries = readFileSync(auditPath, 'utf8').trim().split('\n').map(line => JSON.parse(line) as Record<string, unknown>)
    expect(entries.find(entry => entry.action === 'update:check')).toMatchObject({ userConfirmed: true })
    expect(entries.find(entry => entry.action === 'restart')).toMatchObject({ userConfirmed: true })
  })

  it('uses an injected restart scheduler and audits the action', async () => {
    const root = tempRoot()
    const restart = vi.fn(() => ({ deadlineAt: 123, unit: 'u.service', profile: 'web' }))
    const { service, auditPath } = mountAdmin(root, { restart })
    const result = await withPeerAuth(undefined, async () => service.restart({}))
    expect(result.deadlineAt).toBe(123)
    expect(restart).toHaveBeenCalledTimes(1)
    expect(readFileSync(auditPath, 'utf8')).toContain('restart')
  })
})

const rpcResponse = (value: unknown): Response => new Response(JSON.stringify({
  type: 'server-response', rpcId: 'x', result: { ok: true, value },
}), { status: 200, headers: { 'content-type': 'application/json' } })

describe('peerAdmin dashboard service', () => {
  function mountDashboard(root: string, options: {
    fetch: typeof fetch
    update?: PeerAdminUpdateService | undefined
    dialable?: boolean
    pairingYaml?: string
    probeTimeoutMs?: number
    offlineCacheMs?: number
  }): PeerDashboardService {
    const pairings = options.pairingYaml === undefined
      ? writePairing(root, 'debug', options.dialable === false ? [] : [
        '  - alias: peerb',
        '    peer: host-c',
        '    exposure: debug',
        '    endpoint: https://host-c.example:8443',
        '    create:',
        '      freshOnly: true',
      ])
      : (() => {
        const pairingsPath = join(root, 'pairings.yaml')
        writeFileSync(pairingsPath, options.pairingYaml)
        return new PeerPairingsStore(pairingsPath, join(root, 'peer-state.json'), { pairsDir: join(root, 'pairs') })
      })()
    mkdirSync(join(root, 'harness'), { recursive: true })
    writeFileSync(join(root, 'harness', 'install-state.json'), JSON.stringify({ version: '0.2.3-enpoi.2.59', channel: 'stable', commit: 'abc' }), { flag: 'w' })
    const ctx = new Context()
    contexts.push(ctx)
    return new PeerDashboardService(ctx, {
      pairings,
      home: root,
      fetch: options.fetch,
      now: () => 42,
      ...(options.probeTimeoutMs === undefined ? {} : { probeTimeoutMs: options.probeTimeoutMs }),
      ...(options.offlineCacheMs === undefined ? {} : { offlineCacheMs: options.offlineCacheMs }),
      ...(options.update === undefined ? { update: () => undefined } : { update: () => options.update }),
    })
  }

  it('lists self plus every dialable paired device with live info', async () => {
    const root = tempRoot()
    const fs = await import('node:fs')
    fs.mkdirSync(join(root, 'harness'), { recursive: true })
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      expect(url).toContain('/api/peer.admin/info')
      return rpcResponse({
        ok: true, device: 'host-c', alias: 'peerb', version: '0.2.3-enpoi.2.60', channel: 'stable', commit: 'def',
        os: { platform: 'linux', type: 'Linux', release: '6.8', version: '#1', arch: 'x64', hostname: 'pc' },
        uptimeSec: 10, lastRestartAt: 5, sleepMode: 'sleeping',
        update: { service: 'ready', state: 'current', currentVersion: '0.2.3-enpoi.2.60', channel: 'stable', prepared: false },
      })
    }) as unknown as typeof fetch
    const dashboard = mountDashboard(root, { fetch: fetchMock, update: fakeUpdate() })
    const value = await dashboard.status()
    expect(value.self.self).toBe(true)
    expect(value.self.info?.version).toBe('0.2.3-enpoi.2.59')
    expect(value.devices).toHaveLength(1)
    expect(value.devices[0]).toMatchObject({ key: 'peerb', alias: 'peerb', device: 'host-c', online: true })
    expect(value.devices[0]!.info?.version).toBe('0.2.3-enpoi.2.60')
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('lists a paired device whose address is only in the state file, last working address first', async () => {
    const root = tempRoot()
    writeFileSync(join(root, 'invites.json'), JSON.stringify({
      meta: { 'host-c': { endpoints: [{ url: 'http://192.168.1.9:3080' }, { url: 'https://host-c.example:8443' }], activeTransport: { url: 'https://host-c.example:8443' } } },
    }))
    const seen: string[] = []
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      seen.push(input instanceof Request ? input.url : input.toString())
      return rpcResponse({ ok: true, device: 'host-c', alias: 'peerb', version: '0.2.3-enpoi.2.82' })
    }) as unknown as typeof fetch
    const dashboard = mountDashboard(root, {
      fetch: fetchMock,
      pairingYaml: ['version: 1', 'device: host-b', 'pairings:', '  - alias: peerb', '    peer: host-c', '    exposure: debug', '    insecure: true', '    create:', '      freshOnly: true', ''].join('\n'),
    })
    const value = await dashboard.status()
    expect(value.devices[0]).toMatchObject({ alias: 'peerb', online: true, endpoint: 'https://host-c.example:8443' })
    expect(seen[0]).toMatch(/^https:\/\/host-c\.example:8443\//u)
  })

  it('reports an offline device with guidance instead of throwing', async () => {
    const root = tempRoot()
    const fs = await import('node:fs')
    fs.mkdirSync(join(root, 'harness'), { recursive: true })
    const fetchMock = vi.fn(async () => { throw new Error('connect ECONNREFUSED') }) as unknown as typeof fetch
    const dashboard = mountDashboard(root, { fetch: fetchMock })
    const value = await dashboard.status()
    expect(value.devices[0]!.online).toBe(false)
    expect(value.devices[0]!.lastError).toMatch(/offline|not reachable/u)
    expect(value.devices[0]!.error?.code).toBe('peer/target-unreachable')
    expect(value.devices[0]!.error?.hint).toContain('connectivity')
  })

  it('drives the local updater for self and the remote admin surface for a device', async () => {
    const root = tempRoot()
    const fs = await import('node:fs')
    fs.mkdirSync(join(root, 'harness'), { recursive: true })
    const update = fakeUpdate()
    const fetchMock = vi.fn(async () => rpcResponse({
      ok: true, action: 'check', accepted: true, note: 'checked on target',
      state: { service: 'ready', state: 'available', currentVersion: '0.2.3-enpoi.2.59', channel: 'stable', latestVersion: '0.2.3-enpoi.2.60', prepared: false },
    })) as unknown as typeof fetch
    const dashboard = mountDashboard(root, { fetch: fetchMock, update })
    const local = await dashboard.update({ device: 'self', action: 'check' })
    expect(local.ok).toBe(true)
    expect(update.calls).toEqual(['check'])
    const remote = await dashboard.update({ device: 'peerb', action: 'check' })
    expect(remote.ok).toBe(true)
    expect(remote.self).toBe(false)
    expect(remote.state?.latestVersion).toBe('0.2.3-enpoi.2.60')
  })

  it('writes the local restart marker and rejects an unknown device name', async () => {
    const root = tempRoot()
    const fs = await import('node:fs')
    fs.mkdirSync(join(root, 'harness'), { recursive: true })
    const fetchMock = vi.fn(async () => rpcResponse({})) as unknown as typeof fetch
    const dashboard = mountDashboard(root, { fetch: fetchMock })
    const restart = await dashboard.restart({ device: 'self', maxWaitSec: 5 })
    expect(restart.ok).toBe(true)
    expect(restart.scheduled).toBe(true)
    expect(existsSync(join(root, 'state', 'restart-after-turn.json'))).toBe(true)
    await expect(dashboard.info({ device: 'missing' })).rejects.toMatchObject({ code: 'peer/not-found' })
  })

  it('bounds peerAdmin.status latency with blackhole and non-routable endpoints, aborts sockets, and caches offline rows', async () => {
    const blackholes = await Promise.all([0, 1].map(async () => {
      const sockets = new Set<Socket>()
      let connections = 0
      const server: Server = createServer((socket) => {
        connections += 1
        sockets.add(socket)
        socket.on('data', () => {})
        socket.on('close', () => { sockets.delete(socket) })
        socket.on('error', () => {})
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
    }))
    try {
      const root = tempRoot()
      const pairingYaml = [
        'version: 1',
        'device: host-b',
        'pairings:',
        '  - alias: pc',
        '    peer: pc',
        '    exposure: debug',
        '    insecure: true',
        `    endpoint: ${blackholes[0]!.endpoint}`,
        '    create:',
        '      freshOnly: true',
        '  - alias: macbook',
        '    peer: macbook',
        '    exposure: debug',
        '    insecure: true',
        `    endpoint: ${blackholes[1]!.endpoint}`,
        '    create:',
        '      freshOnly: true',
        '  - alias: nowhere',
        '    peer: nowhere',
        '    exposure: debug',
        '    insecure: true',
        '    endpoint: http://192.0.2.1:9',
        '    create:',
        '      freshOnly: true',
        '',
      ].join('\n')
      const dashboard = mountDashboard(root, {
        fetch: globalThis.fetch,
        pairingYaml,
        probeTimeoutMs: 300,
        offlineCacheMs: 30_000,
      })
      const started = Date.now()
      const value = await dashboard.status()
      const elapsed = Date.now() - started
      expect(elapsed).toBeLessThan(1_500)
      expect(value.devices).toHaveLength(3)
      for (const row of value.devices) {
        expect(row.online).toBe(false)
        expect(row.error?.code).toBe('peer/target-unreachable')
      }
      await expect.poll(() => blackholes[0]!.sockets.size + blackholes[1]!.sockets.size, { timeout: 2_000 }).toBe(0)
      const connectionsAfterFirst = blackholes[0]!.connections() + blackholes[1]!.connections()
      expect(connectionsAfterFirst).toBeGreaterThan(0)

      const secondStarted = Date.now()
      const repeat = await dashboard.status()
      expect(Date.now() - secondStarted).toBeLessThan(250)
      expect(repeat.devices.every(row => !row.online)).toBe(true)
      expect(blackholes[0]!.connections() + blackholes[1]!.connections()).toBe(connectionsAfterFirst)
    } finally {
      await Promise.all(blackholes.map(async blackhole => await blackhole.close()))
    }
  })

  it('aborts a hung dashboard status fetch on timeout and reuses the cached offline row', async () => {
    const root = tempRoot()
    const signals: AbortSignal[] = []
    let calls = 0
    const fetchMock = ((_input: unknown, init?: RequestInit) => {
      calls += 1
      const signal = init?.signal ?? undefined
      if (signal !== undefined && signal !== null) signals.push(signal)
      return new Promise<Response>((_resolve, reject) => {
        if (signal !== undefined && signal !== null) {
          signal.addEventListener('abort', () => { reject(signal.reason ?? new Error('aborted')) }, { once: true })
        }
      })
    }) as typeof fetch
    const dashboard = mountDashboard(root, {
      fetch: fetchMock,
      probeTimeoutMs: 120,
      offlineCacheMs: 30_000,
    })
    const started = Date.now()
    const value = await dashboard.status()
    expect(Date.now() - started).toBeLessThan(600)
    expect(value.devices[0]).toMatchObject({ online: false })
    expect(calls).toBe(1)
    expect(signals[0]?.aborted).toBe(true)

    const secondStarted = Date.now()
    const repeat = await dashboard.status()
    expect(Date.now() - secondStarted).toBeLessThan(100)
    expect(repeat.devices[0]).toMatchObject({ online: false })
    expect(calls).toBe(1)
  })
})

describe('Windows restart-marker rename retry', () => {
  it('retries transient EPERM/EBUSY rename failures on win32 only', async () => {
    const { renameAtomicWithWindowsRetry } = await import('../src/admin/service.ts')
    const codes = ['EPERM', 'EBUSY'] as const
    let calls = 0
    const waits: number[] = []
    renameAtomicWithWindowsRetry('a', 'b', {
      platform: 'win32',
      rename: () => {
        calls += 1
        if (calls <= codes.length) {
          const error = new Error('busy') as NodeJS.ErrnoException
          error.code = codes[calls - 1]
          throw error
        }
      },
      sleep: (ms) => { waits.push(ms) },
    })
    expect(calls).toBe(3)
    expect(waits).toEqual([20, 40])
    // POSIX never retries a transient-looking code.
    let posixCalls = 0
    expect(() => renameAtomicWithWindowsRetry('a', 'b', {
      platform: 'linux',
      rename: () => {
        posixCalls += 1
        const error = new Error('perm') as NodeJS.ErrnoException
        error.code = 'EPERM'
        throw error
      },
      sleep: () => {},
    })).toThrow(/perm/u)
    expect(posixCalls).toBe(1)
  })
})
