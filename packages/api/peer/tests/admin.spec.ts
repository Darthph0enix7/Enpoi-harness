/**
 * Unit coverage for remote device administration (`peer.admin.*`) and the
 * owner-facing `peerAdmin` dashboard namespace: exposure gate, audited calls,
 * update delegation, restart marker, offline rows, and the self row.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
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
  }): PeerDashboardService {
    const pairings = writePairing(root, 'debug', options.dialable === false ? [] : [
      '  - alias: peerb',
      '    peer: host-c',
      '    exposure: debug',
      '    endpoint: https://host-c.example:8443',
      '    create:',
      '      freshOnly: true',
    ])
    writeFileSync(join(root, 'harness', 'install-state.json'), JSON.stringify({ version: '0.2.3-enpoi.2.59', channel: 'stable', commit: 'abc' }), { flag: 'w' })
    const ctx = new Context()
    contexts.push(ctx)
    return new PeerDashboardService(ctx, {
      pairings,
      home: root,
      fetch: options.fetch,
      now: () => 42,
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

  it('reports an offline device with guidance instead of throwing', async () => {
    const root = tempRoot()
    const fs = await import('node:fs')
    fs.mkdirSync(join(root, 'harness'), { recursive: true })
    const fetchMock = vi.fn(async () => { throw new Error('connect ECONNREFUSED') }) as unknown as typeof fetch
    const dashboard = mountDashboard(root, { fetch: fetchMock })
    const value = await dashboard.status()
    expect(value.devices[0]!.online).toBe(false)
    expect(value.devices[0]!.lastError).toContain('unreachable')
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
})
