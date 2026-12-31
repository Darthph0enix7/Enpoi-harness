/**
 * Caller-side remote device administration tools: self/local updater, remote
 * info/update/restart over `peer.admin`, too-old detection, offline and
 * credential-mismatch guidance, and the reconnect wait after apply.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it } from 'vitest'
process.env.DSH_PEER_HARNESS_VERSION = '0.2.3-enpoi.2.60'
import { registerPeerAdminTools, waitForReconnect } from '../src/admin-tools.ts'
import { PeerClient } from '../src/peer-client.ts'
import { rpcResponse } from './helpers.ts'
import { exerciseToolOutput } from '../../../tests/tool-output-schema.ts'
import { withLosslessOutput } from './lossless-output.ts'

interface RegisteredTool {
  name: string
  execute: (args: unknown, exec: unknown) => Promise<Record<string, unknown>>
  output: {
    schema: unknown
    render: (args: unknown, value: unknown) => unknown
  }
}

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

const HANDSHAKE = {
  protocolVersion: 1,
  harnessVersion: '0.2.3-enpoi.2.60',
  schemaDigest: 'schema',
  methodsDigest: 'methods',
  instanceId: 'instance-1',
  hostDevice: 'hostb',
  capabilities: ['state-latch', 'device-admin'],
  pairings: [],
}

const INFO = {
  ok: true,
  device: 'hostb',
  alias: 'hostb',
  version: '0.2.3-enpoi.2.60',
  channel: 'stable',
  commit: 'abcdef1234567',
  os: { platform: 'linux', type: 'Linux', release: '6.8', version: '#1', arch: 'x64', hostname: 'pc' },
  uptimeSec: 3600,
  lastRestartAt: 1700000000000,
  sleepMode: 'awake',
  update: { service: 'ready', state: 'available', currentVersion: '0.2.3-enpoi.2.60', channel: 'stable', latestVersion: '0.2.3-enpoi.2.61', prepared: false },
}

function setup(handler: (path: string, body: { method?: string }, call: number) => Promise<Response> | Response, options: {
  exposure?: string
  update?: {
    checkNow: () => Promise<unknown>
    start: () => Promise<unknown>
    apply: () => unknown
    status: () => unknown
    run: () => unknown
  }
  home?: string
} = {}) {
  const root = options.home ?? mkdtempSync(join(tmpdir(), 'w112-admin-tools-'))
  if (options.home === undefined) roots.push(root)
  const pairingsPath = join(root, 'pairings.yaml')
  writeFileSync(pairingsPath, [
    'version: 1',
    'device: callera',
    'pairings:',
    '  - alias: hostb',
    '    peer: hostb',
    `    exposure: ${options.exposure ?? 'debug'}`,
    '    endpoint: https://hostb.example:8443',
    '    outboundToken: tok',
    '',
  ].join('\n'))
  const tools = new Map<string, RegisteredTool>()
  const calls: Array<{ path: string; body: { method?: string } }> = []
  let count = 0
  const ctx = {
    tools: { register: (definition: RegisteredTool) => { tools.set(definition.name, withLosslessOutput(definition)); return () => {} } },
    logger: { error: () => {}, warn: () => {}, info: () => {}, debug: () => {} },
    get: (key: string) => key === 'updateCheck' ? options.update : undefined,
  } as unknown as Context
  registerPeerAdminTools(ctx, { pairingsPath }, {
    home: root,
    now: () => 1_700_000_000_000,
    sleep: async () => {},
    pollIntervalMs: 1,
    fetch: (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      const body = JSON.parse(String(init?.body ?? '{}')) as { method?: string }
      calls.push({ path: new URL(url).pathname, body })
      count += 1
      return await handler(new URL(url).pathname, body, count)
    }) as typeof fetch,
  })
  return { tools, calls, root }
}

const infoHandler = (path: string): Response => {
  if (path === '/api/peer/handshake') return rpcResponse(HANDSHAKE)
  if (path === '/api/peer.admin/info') return rpcResponse(INFO)
  return rpcResponse({})
}

describe('peer_device_info', () => {
  it('reads a paired device through the admin namespace', async () => {
    const { tools, calls } = setup(infoHandler)
    const result = await tools.get('peer_device_info')!.execute({ device: 'hostb' }, {})
    expect(result).toMatchObject({
      ok: true,
      device: 'hostb',
      self: false,
      version: '0.2.3-enpoi.2.60',
      channel: 'stable',
      updateState: 'available',
      latestVersion: '0.2.3-enpoi.2.61',
      prepared: false,
      sleepMode: 'awake',
    })
    expect(calls.map(call => call.path)).toEqual([
      '/api/peer/handshake', '/api/peer.admin/info', '/api/peer.exec/sysinfo', '/api/peer.exec/handshake',
    ])
    expect(calls[1]?.body.method).toBe('peer.admin/info')
    expect(result.identity).toMatchObject({
      role: 'worker', workerHost: 'callera', targetAlias: 'hostb', targetDevice: 'hostb', targetIsSelf: false,
      source: 'peer.admin', hubOwner: 'hub', operatorOwner: 'hub',
    })
    expect(result.snapshot).toMatchObject({
      identity: { workerHost: 'callera', targetAlias: 'hostb', targetIsSelf: false },
      stable: { os: 'Linux', arch: 'x64', harnessVersion: '0.2.3-enpoi.2.60' },
      dynamic: { online: true },
      redaction: { homeAlias: '~', secretsIncluded: false, envIncluded: false },
    })
    expect(result.snapshot).toMatchObject({ freshness: { stale: false } })
  })

  it('reads this device from the local updater when device is self or omitted', async () => {
    const root = mkdtempSync(join(tmpdir(), 'w112-admin-self-'))
    roots.push(root)
    const { mkdirSync } = await import('node:fs')
    mkdirSync(join(root, 'harness'), { recursive: true })
    writeFileSync(join(root, 'harness', 'install-state.json'), JSON.stringify({ version: '0.2.3-enpoi.2.59', channel: 'stable', commit: 'abc' }))
    const { tools, calls } = setup(() => { throw new Error('should not dial') }, {
      home: root,
      update: {
        status: () => ({ state: 'available', current: { version: '0.2.3-enpoi.2.59', channel: 'stable' }, latest: { version: '0.2.3-enpoi.2.60' } }),
        run: () => null,
        checkNow: async () => ({}),
        start: async () => ({}),
        apply: () => ({}),
      },
    })
    const result = await tools.get('peer_device_info')!.execute({ device: 'self' }, {})
    expect(result).toMatchObject({ ok: true, device: 'self', self: true, version: '0.2.3-enpoi.2.59', channel: 'stable', updateState: 'available' })
    expect(result.identity).toMatchObject({
      role: 'worker', workerHost: 'callera', targetAlias: 'self', targetDevice: 'callera', targetIsSelf: true,
      source: 'local', hubOwner: 'hub', operatorOwner: 'hub',
    })
    expect(result.snapshot).toMatchObject({
      identity: { targetAlias: 'self', targetIsSelf: true },
      stable: { harnessVersion: '0.2.3-enpoi.2.59', harnessChannel: 'stable', workspaces: ['~'] },
      dynamic: { online: true },
      freshness: { stale: false },
      redaction: { homeAlias: '~', secretsIncluded: false, envIncluded: false },
    })
    expect(calls).toHaveLength(0)
  })

  it('builds a redacted remote snapshot from admin info, sysinfo, and exec workspace roots', async () => {
    const { tools } = setup((path) => {
      if (path === '/api/peer/handshake') return rpcResponse(HANDSHAKE)
      if (path === '/api/peer.admin/info') return rpcResponse(INFO)
      if (path === '/api/peer.exec/sysinfo') {
        return rpcResponse({
          os: 'Linux', platform: 'linux', release: '6.8', arch: 'x64', cpus: 12, memoryBytes: 68719476736,
          harnessVersion: '0.2.3-enpoi.2.60', nodeVersion: 'v24.22.3', home: '/home/alice',
          user: 'alice', path: '/home/alice/.local/bin:/usr/bin', hostname: 'private-host',
          pathTools: { git: '/usr/bin/git', node: '/usr/bin/node' },
          packageManagers: { pnpm: '/usr/bin/pnpm', npm: false },
        })
      }
      if (path === '/api/peer.exec/handshake') {
        return rpcResponse({ workspaceRoots: ['/home/alice/work', '/srv/shared'], mode: 'ask' })
      }
      return rpcResponse({})
    })
    const result = await tools.get('peer_device_info')!.execute({ device: 'hostb' }, {})
    expect(result).toMatchObject({
      ok: true,
      identity: { workerHost: 'callera', targetAlias: 'hostb', targetDevice: 'hostb', targetIsSelf: false, source: 'peer.admin' },
      snapshot: {
        stable: {
          os: 'Linux', arch: 'x64', cpuCount: 12, memoryBytes: 68719476736,
          runtimes: ['node v24.22.3', 'harness 0.2.3-enpoi.2.60', 'pnpm'],
          harnessVersion: '0.2.3-enpoi.2.60', workspaces: ['~/work', '/srv/shared'],
        },
        dynamic: { online: true, uptimeSec: 3600, sleepMode: 'awake' },
        redaction: { homeAlias: '~', secretsIncluded: false, envIncluded: false },
      },
    })
    const text = JSON.stringify(result)
    expect(text).not.toContain('/home/alice')
    expect(text).not.toContain('alice')
    expect(text).not.toContain('/usr/bin')
    expect(text).not.toContain('private-host')
  })

  it('tells the operator to update once locally when the target is too old', async () => {
    const { tools } = setup((path) => {
      if (path === '/api/peer/handshake') return rpcResponse({ ...HANDSHAKE, capabilities: ['state-latch'] })
      return rpcResponse({})
    })
    const result = await tools.get('peer_device_info')!.execute({ device: 'hostb' }, {})
    expect(result).toMatchObject({ ok: false, error: { code: 'peer/device-too-old' } })
    expect(String((result.error as { hint?: string }).hint).toLowerCase()).toContain('update it once locally')
  })

  it('maps an unauthorized credential refusal to a re-pair hint', async () => {
    const { tools } = setup((path) => {
      if (path === '/api/peer/handshake') return rpcResponse(HANDSHAKE)
      return rpcResponse({ code: 'peer/forbidden', message: 'peer credentials are not authorized', details: { reason: 'unauthorized' } }, false)
    })
    const result = await tools.get('peer_device_info')!.execute({ device: 'hostb' }, {})
    expect(result).toMatchObject({ ok: false, error: { code: 'peer/forbidden' } })
    expect(String((result.error as { hint?: string }).hint)).toContain('Re-pair')
  })

  it('maps an unreachable device to a connectivity hint rather than a pairing failure', async () => {
    const { tools } = setup(() => { throw new Error('connect ECONNREFUSED') })
    const result = await tools.get('peer_device_info')!.execute({ device: 'hostb' }, {})
    expect(result).toMatchObject({ ok: false, error: { code: 'peer/target-unreachable' } })
  })
})

describe('device admin tool output schemas', () => {
  it('validates real execute results of the device tools against their shipped output schemas', async () => {
    const { tools } = setup((path, body) => {
      if (path === '/api/peer/handshake') return rpcResponse(HANDSHAKE)
      if (path === '/api/peer.admin/info') return rpcResponse(INFO)
      if (path === '/api/peer.admin/update') {
        return rpcResponse({
          ok: true,
          action: (body as { args?: { request?: { action?: string } } }).args?.request?.action ?? 'check',
          accepted: true,
          note: 'ok',
          state: { service: 'ready', state: 'available', currentVersion: '0.2.3-enpoi.2.60', channel: 'stable', latestVersion: '0.2.3-enpoi.2.61', prepared: false },
          run: { runId: 'r1', target: '0.2.3-enpoi.2.61', channel: 'stable', mode: 'check', phase: 'checking', step: 1, steps: 3, staged: false, result: null },
        })
      }
      if (path === '/api/peer.admin/restart') {
        return rpcResponse({ ok: true, scheduled: true, mode: 'after-turn', waitAll: true, note: 'restart scheduled', deadlineAt: 1700000060000 })
      }
      return rpcResponse({})
    })
    for (const [name, args] of [
      ['peer_device_info', { device: 'hostb' }],
      ['peer_update', { device: 'hostb', action: 'check' }],
      ['peer_restart', { device: 'hostb', maxWaitSec: 60 }],
    ] as const) {
      await exerciseToolOutput(tools.get(name)! as never, args, {}, name)
    }
    const failing = setup(() => { throw new Error('connect ECONNREFUSED') })
    for (const [name, args] of [
      ['peer_device_info', { device: 'hostb' }],
      ['peer_update', { device: 'hostb', action: 'check' }],
      ['peer_restart', { device: 'hostb', maxWaitSec: 60 }],
    ] as const) {
      await exerciseToolOutput(failing.tools.get(name)! as never, args, {}, `${name} offline`)
    }
  })
})

describe('peer_update', () => {
  it('runs check/prepare/apply remotely and awaits reconnection after apply', async () => {
    let handshakeCount = 0
    const { tools } = setup((path) => {
      if (path === '/api/peer/handshake') {
        handshakeCount += 1
        return rpcResponse({ ...HANDSHAKE, instanceId: handshakeCount === 1 ? 'instance-1' : 'instance-2', harnessVersion: handshakeCount === 1 ? '0.2.3-enpoi.2.60' : '0.2.3-enpoi.2.61' })
      }
      if (path === '/api/peer.admin/update') {
        return rpcResponse({
          ok: true, action: 'apply', accepted: true, note: 'applying',
          state: { service: 'ready', state: 'current', currentVersion: '0.2.3-enpoi.2.60', channel: 'stable', prepared: false },
          run: { runId: 'r2', target: '0.2.3-enpoi.2.61', channel: 'stable', mode: 'apply', phase: 'applying', step: 8, steps: 9, staged: false, result: null },
        })
      }
      return rpcResponse({})
    })
    const result = await tools.get('peer_update')!.execute({ device: 'hostb', action: 'apply', waitSec: 30 }, {})
    expect(result).toMatchObject({ ok: true, action: 'apply', accepted: true, reconnected: true, version: '0.2.3-enpoi.2.61' })
    expect(handshakeCount).toBe(2)
  })

  it('rejects an old target with the clear device-too-old error', async () => {
    const { tools, calls } = setup((path) => {
      if (path === '/api/peer/handshake') return rpcResponse({ ...HANDSHAKE, capabilities: [] })
      return rpcResponse({})
    })
    const result = await tools.get('peer_update')!.execute({ device: 'hostb', action: 'check' }, {})
    expect(result).toMatchObject({ ok: false, error: { code: 'peer/device-too-old' } })
    expect(calls).toHaveLength(1)
  })

  it('uses the local update service for self', async () => {
    const calls: string[] = []
    const root = mkdtempSync(join(tmpdir(), 'w112-admin-self-update-'))
    roots.push(root)
    const { mkdirSync } = await import('node:fs')
    mkdirSync(join(root, 'harness'), { recursive: true })
    writeFileSync(join(root, 'harness', 'install-state.json'), JSON.stringify({ version: '0.2.3-enpoi.2.59', channel: 'stable' }))
    const { tools } = setup(() => { throw new Error('should not dial') }, {
      home: root,
      update: {
        status: () => ({ state: 'available', current: { version: '0.2.3-enpoi.2.59', channel: 'stable' }, latest: { version: '0.2.3-enpoi.2.60' } }),
        run: () => null,
        checkNow: async () => { calls.push('check'); return {} },
        start: async () => { calls.push('prepare'); return { runId: 'r1', target: '0.2.3-enpoi.2.60', channel: 'stable', mode: 'prepare', phase: 'preparing', step: 1, steps: 9, staged: false, result: null } },
        apply: () => { calls.push('apply'); return { runId: 'r2', target: '0.2.3-enpoi.2.60', channel: 'stable', mode: 'apply', phase: 'applying', step: 8, steps: 9, staged: false, result: null } },
      },
    })
    const check = await tools.get('peer_update')!.execute({ device: 'self', action: 'check' }, {})
    expect(check).toMatchObject({ ok: true, device: 'self', self: true, action: 'check' })
    const prepare = await tools.get('peer_update')!.execute({ device: 'self', action: 'prepare' }, {})
    expect(prepare).toMatchObject({ ok: true, accepted: true, runPhase: 'preparing' })
    expect(calls).toEqual(['check', 'prepare'])
  })

  it('fails clearly when self has no update service', async () => {
    const { tools } = setup(() => rpcResponse({}))
    const result = await tools.get('peer_update')!.execute({ device: 'self', action: 'check' }, {})
    expect(result).toMatchObject({ ok: false, error: { code: 'peer/unavailable' } })
  })
})

describe('peer_restart', () => {
  it('schedules a graceful remote restart and reports the schedule', async () => {
    const { tools, calls } = setup((path) => {
      if (path === '/api/peer/handshake') return rpcResponse(HANDSHAKE)
      if (path === '/api/peer.admin/restart') {
        return rpcResponse({ ok: true, scheduled: true, mode: 'after-turn', waitAll: true, note: 'restart scheduled', deadlineAt: 1700000060000 })
      }
      return rpcResponse({})
    })
    const result = await tools.get('peer_restart')!.execute({ device: 'hostb', maxWaitSec: 60, reason: 'upgrade' }, {})
    expect(result).toMatchObject({ ok: true, scheduled: true, mode: 'after-turn' })
    const restartCall = calls.find(call => call.path === '/api/peer.admin/restart')
    expect(restartCall?.body.method).toBe('peer.admin/restart')
  })

  it('writes the local restart marker for self', async () => {
    const root = mkdtempSync(join(tmpdir(), 'w112-admin-self-restart-'))
    roots.push(root)
    const { tools, calls } = setup(() => { throw new Error('should not dial') }, { home: root })
    const result = await tools.get('peer_restart')!.execute({ device: 'self', maxWaitSec: 15 }, {})
    expect(result).toMatchObject({ ok: true, self: true, scheduled: true })
    expect(calls).toHaveLength(0)
    const markerPath = join(root, 'state', 'restart-after-turn.json')
    expect(existsSync(markerPath)).toBe(true)
    const marker = JSON.parse(readFileSync(markerPath, 'utf8')) as Record<string, unknown>
    expect(marker.waitAll).toBe(true)
    expect(marker.deadline).toBe(1_700_000_000_000 + 15_000)
  })
})

describe('waitForReconnect', () => {
  it('returns not-reconnected when the deadline passes without a new instance', async () => {
    const client = new PeerClient({
      endpoint: 'https://hostb.example:8443',
      device: 'callera',
      fetch: (async () => rpcResponse(HANDSHAKE)) as typeof fetch,
    })
    let now = 0
    const result = await waitForReconnect(client, 'https://hostb.example:8443', { instanceId: 'instance-1' }, 0, {
      sleep: async () => {},
      pollIntervalMs: 1,
    })
    void now
    expect(result.reconnected).toBe(false)
  })
})
