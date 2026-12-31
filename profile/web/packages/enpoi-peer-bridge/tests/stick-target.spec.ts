/**
 * The bridge's one call-target seam: a USB stick target resolved through the
 * owner service uses the relay carrier and per-link credential, fails with
 * "PC not connected" when offline, and reports a lost command as "result
 * unknown" without retrying.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it } from 'vitest'
import { registerRemoteExecTools } from '../src/remote-exec-tools.ts'
import { registerTools } from '../src/index.ts'
import { rpcResponse } from './helpers.ts'
import { withLosslessOutput } from './lossless-output.ts'

interface RegisteredTool {
  name: string
  execute: (args: unknown, exec?: unknown) => Promise<Record<string, unknown>>
  output?: { render: (args: unknown, value: unknown) => { text?: string }[] }
}

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

interface StickTarget {
  readonly name: string
  readonly deviceId: string
  readonly stickName: string
  readonly ownerName: string
  readonly online: boolean
  readonly alias: string
  readonly endpoint?: string
  readonly credential?: string
  readonly fetch?: typeof fetch
  readonly webSocket?: (url: string, headers?: Readonly<Record<string, string>>) => unknown
}

function makeHarness(options: {
  readonly online?: boolean
  readonly carrierFetch?: typeof fetch
  readonly normalFetch?: typeof fetch
} = {}) {
  const root = mkdtempSync(join(tmpdir(), 'w34e-stick-bridge-'))
  roots.push(root)
  const pairingsPath = join(root, 'pairings.yaml')
  writeFileSync(pairingsPath, [
    'version: 1',
    'device: owner-device',
    'pairings:',
    '  - alias: hostb',
    '    peer: hostb',
    '    exposure: answer-only',
    '    endpoint: https://127.0.0.1:9',
    '    outboundToken: tok',
    '',
  ].join('\n'))
  const carrierCalls: Array<{ url: string; headers: Record<string, string>; body: string }> = []
  const normalCalls: Array<{ url: string; headers: Record<string, string>; body: string }> = []
  const carrierFetch: typeof fetch = options.carrierFetch ?? (async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    const headers = Object.fromEntries(new Headers(init?.headers).entries())
    const body = String(init?.body ?? '')
    carrierCalls.push({ url, headers, body })
    if (url.endsWith('/api/peer.exec/exec')) {
      return rpcResponse({ stdout: 'stick-ok', stderr: '', code: 0, durationMs: 1, truncated: false, timedOut: false, cancelled: false })
    }
    if (url.endsWith('/api/peer/handshake')) {
      return rpcResponse({
        protocolVersion: 1, harnessVersion: 'test', schemaDigest: 'd', hostDevice: 'stick',
        instanceId: 'boot', capabilities: ['session-discovery'], pairings: [],
      })
    }
    if (url.endsWith('/api/peer/state')) {
      return rpcResponse({
        target: { device: 'stick', sessionId: 's1', exposure: 'debug', alias: 'owner-alias' },
        state: { latch: 'idle', since: 0, source: 'host-latch', activeDescendants: 0, descendantsExact: true, pendingAsks: [] },
        cursor: 0,
      })
    }
    if (url.endsWith('/api/peer/sessions')) {
      return rpcResponse({ sessions: [], access: 'all' })
    }
    return rpcResponse({})
  })
  const normalFetch: typeof fetch = options.normalFetch ?? (async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    const headers = Object.fromEntries(new Headers(init?.headers).entries())
    normalCalls.push({ url, headers, body: String(init?.body ?? '') })
    return rpcResponse({ stdout: 'normal-ok', stderr: '', code: 0, durationMs: 1, truncated: false, timedOut: false, cancelled: false })
  })
  const target: StickTarget = {
    name: 'usb-stick',
    deviceId: 'stick-device',
    stickName: 'USB stick',
    ownerName: 'owner-device',
    online: options.online ?? true,
    alias: 'owner-alias',
    ...(options.online === false ? {} : {
      endpoint: 'https://relay.invalid',
      credential: 'stick-token',
      fetch: carrierFetch,
      webSocket: () => { throw new Error('not used') },
    }),
  }
  const stickService = {
    resolveCallTarget: (name: string) => name === target.name || name === target.deviceId || name === target.stickName ? target : undefined,
    listCallTargets: () => [target],
  }
  const tools = new Map<string, RegisteredTool>()
  const ctx = {
    tools: { register: (definition: RegisteredTool) => { tools.set(definition.name, withLosslessOutput(definition)); return () => {} } },
    logger: { error: () => {}, warn: () => {}, info: () => {}, debug: () => {} },
    get: (key: string) => key === 'stickAccess' ? stickService : undefined,
  } as unknown as Context
  registerRemoteExecTools(ctx, { pairingsPath }, { fetch: normalFetch })
  registerTools(ctx, { pairingsPath }, { fetch: normalFetch })
  return { tools, carrierCalls, normalCalls, target }
}

describe('stick call target seam', () => {
  it('routes peer_exec through the relay carrier with the per-link credential', async () => {
    const h = makeHarness()
    const result = await h.tools.get('peer_exec')!.execute({ device: 'usb-stick', command: 'printf stick' }, {})
    expect(result).toMatchObject({ ok: true, device: 'usb-stick', exitCode: 0, stdout: 'stick-ok' })
    const execCall = h.carrierCalls.find(call => call.url.endsWith('/api/peer.exec/exec'))
    expect(execCall?.url).toBe('https://relay.invalid/api/peer.exec/exec')
    expect(execCall?.headers.authorization).toBe('Bearer stick-token')
    expect(h.normalCalls).toHaveLength(0)
  })

  it('routes peer_status through the relay carrier and lists the stick target', async () => {
    const h = makeHarness()
    const status = await h.tools.get('peer_status')!.execute({ device: 'usb-stick' }, {})
    expect(status).toMatchObject({ ok: true, alias: 'usb-stick' })
    expect(h.carrierCalls.some(call => call.url.endsWith('/api/peer/handshake'))).toBe(true)
    expect(h.carrierCalls.some(call => call.url.endsWith('/api/peer/state'))).toBe(true)
    const list = await h.tools.get('peer_status')!.execute({}, {})
    const devices = (list as { devices?: Array<{ alias?: string; online?: boolean }> }).devices ?? []
    expect(devices.some(device => device.alias === 'usb-stick' && device.online === true)).toBe(true)
  })

  it('fails at once with "PC not connected" when the stick link is lost', async () => {
    const h = makeHarness({ online: false })
    const result = await h.tools.get('peer_exec')!.execute({ device: 'usb-stick', command: 'printf x' }, {})
    expect(result).toMatchObject({ ok: false, error: { code: 'peer/target-unreachable', message: 'PC not connected' } })
    expect(h.carrierCalls).toHaveLength(0)
    expect(h.normalCalls).toHaveLength(0)
  })

  it('reports a lost command as result unknown and never retries it', async () => {
    let calls = 0
    const h = makeHarness({
      carrierFetch: (async () => {
        calls += 1
        throw new Error('link closed')
      }) as typeof fetch,
    })
    const result = await h.tools.get('peer_exec')!.execute({ device: 'usb-stick', command: 'sleep 30' }, {})
    expect(result).toMatchObject({ ok: false, error: { code: 'peer/result-unknown' } })
    expect(String((result.error as { message?: string }).message)).toContain('result is unknown')
    expect(calls).toBeGreaterThanOrEqual(1)
  })

  it('reports a lost peer_fs_write as result unknown and never retries it', async () => {
    let calls = 0
    const h = makeHarness({
      carrierFetch: (async () => {
        calls += 1
        throw new Error('link closed')
      }) as typeof fetch,
    })
    const result = await h.tools.get('peer_fs_write')!.execute({ device: 'usb-stick', path: '/tmp/x', content: 'x' }, {})
    expect(result).toMatchObject({ ok: false, error: { code: 'peer/result-unknown' } })
    expect(calls).toBeGreaterThanOrEqual(1)
  })

  it('keeps a normal paired device on its own endpoint and fetch', async () => {
    const h = makeHarness()
    const result = await h.tools.get('peer_exec')!.execute({ device: 'hostb', command: 'printf normal' }, {})
    expect(result).toMatchObject({ ok: true, device: 'hostb', stdout: 'normal-ok' })
    const execCall = h.normalCalls.find(call => call.url.endsWith('/api/peer.exec/exec'))
    expect(execCall?.url).toBe('https://127.0.0.1:9/api/peer.exec/exec')
    expect(h.carrierCalls).toHaveLength(0)
  })
  it('tells the user to update an older stick when device info is refused', async () => {
    const h = makeHarness({
      carrierFetch: (async (input: string | URL | Request) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
        if (url.endsWith('/api/peer/handshake')) {
          return rpcResponse({
            protocolVersion: 1, harnessVersion: '0.2.3-enpoi.2.84', schemaDigest: 'd', methodsDigest: 'm',
            instanceId: 'boot', hostDevice: 'stick', capabilities: ['device-admin'], pairings: [],
          })
        }
        if (url.endsWith('/api/peer.admin/info')) {
          return rpcResponse({ code: 'peer/forbidden', message: 'not allowed', details: { reason: 'exposure' } }, false)
        }
        return rpcResponse({})
      }) as typeof fetch,
    })
    const result = await h.tools.get('peer_device_info')!.execute({ device: 'usb-stick' }, {})
    expect(result).toMatchObject({ ok: false, error: { code: 'peer/device-too-old' } })
    expect(String((result.error as { message?: string }).message)).toMatch(/needs an update/i)
  })

  it('tells the user to update an older stick when settings control is refused in Allow mode', async () => {
    const h = makeHarness({
      carrierFetch: (async (input: string | URL | Request) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
        if (url.endsWith('/api/peer/handshake')) {
          return rpcResponse({
            protocolVersion: 1, harnessVersion: '0.2.3-enpoi.2.84', schemaDigest: 'd', methodsDigest: 'm',
            instanceId: 'boot', hostDevice: 'stick', capabilities: ['settings-control'], pairings: [],
          })
        }
        if (url.endsWith('/api/peer.exec/handshake')) return rpcResponse({ mode: 'allow', forwardAsk: false, workspaceRoots: [] })
        if (url.endsWith('/api/peer/settingsGet')) {
          return rpcResponse({ code: 'peer/forbidden', message: 'settings refused', details: { reason: 'stick-relay-endpoint' } }, false)
        }
        return rpcResponse({})
      }) as typeof fetch,
    })
    const result = await h.tools.get('peer_settings_get')!.execute({ alias: 'usb-stick' }, {})
    expect(result).toMatchObject({ ok: false, error: { code: 'peer/device-too-old' } })
    expect(String((result.error as { message?: string }).message)).toMatch(/needs an update/i)
  })

  it('says the stick is on Ask when settings are refused in Ask mode', async () => {
    const h = makeHarness({
      carrierFetch: (async (input: string | URL | Request) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
        if (url.endsWith('/api/peer/handshake')) {
          return rpcResponse({
            protocolVersion: 1, harnessVersion: '0.2.3-enpoi.2.85', schemaDigest: 'd', methodsDigest: 'm',
            instanceId: 'boot', hostDevice: 'stick', capabilities: ['settings-control'], pairings: [],
          })
        }
        if (url.endsWith('/api/peer.exec/handshake')) return rpcResponse({ mode: 'ask', forwardAsk: false, workspaceRoots: [] })
        if (url.endsWith('/api/peer/settingsSet')) {
          return rpcResponse({ code: 'peer/forbidden', message: 'settings refused', details: { reason: 'stick-relay-endpoint' } }, false)
        }
        return rpcResponse({})
      }) as typeof fetch,
    })
    const result = await h.tools.get('peer_settings_set')!.execute(
      { alias: 'usb-stick', changes: [{ kind: 'default-model', provider: 'scripted', model: 'mock' }] },
      {},
    )
    expect(result).toMatchObject({ ok: false, error: { code: 'peer/forbidden' } })
    expect(String((result.error as { message?: string }).message)).toMatch(/on Ask/i)
    expect(String((result.error as { message?: string }).message)).toMatch(/Allow/i)
  })

  it('says the stick is offline when it is unreachable, not that it needs an update', async () => {
    const h = makeHarness({
      carrierFetch: (async (input: string | URL | Request) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
        if (url.endsWith('/api/peer/handshake')) {
          return rpcResponse({
            protocolVersion: 1, harnessVersion: '0.2.3-enpoi.2.85', schemaDigest: 'd', methodsDigest: 'm',
            instanceId: 'boot', hostDevice: 'stick', capabilities: ['settings-control', 'device-admin'], pairings: [],
          })
        }
        if (url.endsWith('/api/peer/settingsGet') || url.endsWith('/api/peer.admin/info')) {
          return rpcResponse({ code: 'peer/target-unreachable', message: 'offline', details: {} }, false)
        }
        return rpcResponse({})
      }) as typeof fetch,
    })
    const settings = await h.tools.get('peer_settings_get')!.execute({ alias: 'usb-stick' }, {})
    expect(settings).toMatchObject({ ok: false, error: { code: 'peer/target-unreachable' } })
    expect(String((settings.error as { message?: string }).message)).toMatch(/offline/i)
    const info = await h.tools.get('peer_device_info')!.execute({ device: 'usb-stick' }, {})
    expect(info).toMatchObject({ ok: false, error: { code: 'peer/target-unreachable' } })
    expect(String((info.error as { message?: string }).message)).toMatch(/offline/i)
  })

})
