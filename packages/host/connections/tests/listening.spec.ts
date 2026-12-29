/**
 * Rule 8 (Listening): the Connections service follows LAN address changes on
 * its existing timer, reconciles the Web server's extra listeners without a
 * restart, keeps trusted authorities in step, and sets up its own Tailscale
 * serve entry when Tailscale appears later.
 */
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { NetworkInterfaceInfo } from 'node:os'
import { Context } from '@deepseek-ai/cordis'
import type { TailscaleProbeRecord } from '@deepseek-ai/dsh-tailscale-probe'
import { ConnectionsService, type ConnectionsInternals } from '../src/index.ts'

const contexts: Context[] = []
afterEach(async () => {
  await Promise.all(contexts.splice(0).map(ctx => ctx.fiber.dispose()))
})

function entry(address: string, family: 'IPv4' | 'IPv6' = 'IPv4', internal = false): NetworkInterfaceInfo {
  return { address, netmask: family === 'IPv4' ? '255.255.255.0' : 'ffff:ffff:ffff:ffff::', family, mac: '00:00:00:00:00:00', internal, cidr: null } as NetworkInterfaceInfo
}

function interfacesWith(...addresses: string[]): Record<string, NetworkInterfaceInfo[]> {
  return {
    lo: [entry('127.0.0.1', 'IPv4', true), entry('::1', 'IPv6', true)],
    eth0: addresses.map(address => entry(address, address.includes(':') ? 'IPv6' : 'IPv4')),
  }
}

function fakeWebServer(initial: string[] = ['127.0.0.1']) {
  const state = {
    hosts: [...initial],
    errors: [] as { host: string; error: string }[],
    calls: [] as string[][],
  }
  const server = {
    host: '127.0.0.1',
    port: 3080,
    protocol: 'http:' as const,
    get listenerAddresses() { return [...state.hosts] },
    get listenerErrors() { return [...state.errors] },
    async setExtraListeners(hosts: readonly string[]) {
      state.calls.push([...hosts])
      state.hosts = ['127.0.0.1', ...hosts.filter(host => host !== '127.0.0.1')]
    },
  }
  return { server, state }
}

function fakeSettings(initial: boolean) {
  let enabled = initial
  const settings = {
    describeNamespace: () => ({ value: { remote: { enabled } }, revision: 1 }),
    mutate: async (_ns: string, ops: { value: boolean }[]) => {
      enabled = ops[0]?.value ?? enabled
      return { revision: 2 }
    },
  }
  return { settings, get enabled() { return enabled } }
}

const NOT_INSTALLED: TailscaleProbeRecord = { installed: false, running: false, loggedIn: false, ips: [], served: false }

function makeService(options: {
  remote?: boolean
  webServer?: ReturnType<typeof fakeWebServer>['server']
  settings?: ReturnType<typeof fakeSettings>['settings']
  internals?: ConnectionsInternals
} = {}) {
  const ctx = new Context()
  contexts.push(ctx)
  if (options.webServer !== undefined) ctx.provide('webServer', options.webServer as never)
  if (options.settings !== undefined) ctx.provide('settings', options.settings as never)
  const service = new ConnectionsService(ctx, { remote: { enabled: options.remote ?? true } }, options.internals ?? {})
  return { ctx, service }
}

describe('connections listening', () => {
  it('follows LAN address changes on the existing timer and tells the web server', async () => {
    const web = fakeWebServer()
    let current = interfacesWith('192.168.1.50')
    let clock = 1_000_000
    const { service } = makeService({
      webServer: web.server,
      internals: {
        lan: { platform: 'linux', interfaces: () => current, linuxDefaultInterface: () => 'eth0' },
        probe: async () => NOT_INSTALLED,
        now: () => clock,
        listenerGraceMs: 60_000,
      },
    })
    await service.refresh()
    expect(web.state.calls.at(-1)).toEqual(['192.168.1.50'])
    expect(service.trustedAuthorities(3080)).toContain('192.168.1.50:3080')

    // A new address binds immediately; the old one stays during the grace window.
    current = interfacesWith('192.168.1.60')
    await service.refresh()
    expect(web.state.calls.at(-1)).toEqual(['192.168.1.50', '192.168.1.60'])

    clock += 60_000
    await service.refresh()
    expect(web.state.calls.at(-1)).toEqual(['192.168.1.60'])
    expect(service.trustedAuthorities(3080)).toContain('192.168.1.60:3080')
    expect(service.trustedAuthorities(3080)).not.toContain('192.168.1.50:3080')
  })

  it('does not flap on a short network loss', async () => {
    const web = fakeWebServer()
    let current = interfacesWith('192.168.1.50')
    let clock = 1_000_000
    const { service } = makeService({
      webServer: web.server,
      internals: {
        lan: { platform: 'linux', interfaces: () => current, linuxDefaultInterface: () => 'eth0' },
        probe: async () => NOT_INSTALLED,
        now: () => clock,
        listenerGraceMs: 60_000,
      },
    })
    await service.refresh()
    expect(web.state.calls.at(-1)).toEqual(['192.168.1.50'])

    // The interface disappears briefly: the listener stays bound.
    current = interfacesWith()
    await service.refresh()
    expect(web.state.calls.at(-1)).toEqual(['192.168.1.50'])

    // It returns before the grace window: no removal ever happened.
    clock += 10_000
    current = interfacesWith('192.168.1.50')
    await service.refresh()
    expect(web.state.calls.at(-1)).toEqual(['192.168.1.50'])

    // A lasting loss closes the listener after the grace window.
    current = interfacesWith()
    await service.refresh()
    expect(web.state.calls.at(-1)).toEqual(['192.168.1.50'])
    clock += 60_000
    await service.refresh()
    expect(web.state.calls.at(-1)).toEqual([])
  })

  it('turning remote off closes the extra listeners immediately without a restart', async () => {
    const web = fakeWebServer()
    const settings = fakeSettings(true)
    let restarts = 0
    const { service } = makeService({
      remote: true,
      webServer: web.server,
      settings: settings.settings,
      internals: {
        lan: { platform: 'linux', interfaces: () => interfacesWith('192.168.1.50'), linuxDefaultInterface: () => 'eth0' },
        probe: async () => NOT_INSTALLED,
        restart: async () => { restarts += 1 },
      },
    })
    await service.refresh()
    expect(web.state.calls.at(-1)).toEqual(['192.168.1.50'])

    const off = await service.setRemote(false)
    expect(web.state.calls.at(-1)).toEqual([])
    expect(restarts).toBe(0)
    expect(off.remote).toMatchObject({ enabled: false, applied: false, restartRequired: false, restarting: false })

    const on = await service.setRemote(true)
    expect(web.state.calls.at(-1)).toEqual(['192.168.1.50'])
    expect(on.remote).toMatchObject({ enabled: true, applied: true, restartRequired: false, restarting: false })
  })

  it('never offers a wildcard listener address', async () => {
    const web = fakeWebServer()
    const { service } = makeService({
      webServer: web.server,
      internals: {
        lan: {
          platform: 'linux',
          interfaces: () => interfacesWith('0.0.0.0', '::', '192.168.1.50'),
          linuxDefaultInterface: () => 'eth0',
        },
        probe: async () => NOT_INSTALLED,
      },
    })
    expect(service.extraListeners('127.0.0.1')).toEqual(['192.168.1.50'])
    await service.refresh()
    expect(web.state.calls.at(-1)).toEqual(['192.168.1.50'])
  })

  it('sets up its own tailscale serve entry when Tailscale appears later', async () => {
    const web = fakeWebServer()
    let record: TailscaleProbeRecord = NOT_INSTALLED
    const runs: string[][] = []
    const { service } = makeService({
      remote: false,
      webServer: web.server,
      internals: {
        probe: async () => record,
        runTailscale: async (command, args) => { runs.push([command, ...args]); return { ok: true } },
        readInstallState: () => undefined,
        env: {},
      },
    })
    await service.refresh()
    expect(runs).toEqual([])

    record = {
      installed: true, running: true, loggedIn: true, dnsName: 'box.tail.ts.net',
      ips: ['100.64.0.1'], served: false, binary: '/usr/bin/tailscale', mappings: [],
    }
    await service.refresh()
    expect(runs).toEqual([['/usr/bin/tailscale', 'serve', '--bg', '--https=8443', 'http://127.0.0.1:3080']])
    expect(runs.flat().join(' ')).not.toMatch(/\boff\b|reset/u)

    // Nothing changed: no second command.
    await service.refresh()
    expect(runs).toHaveLength(1)

    // Already served: nothing to do.
    record = { ...record, served: true, url: 'https://box.tail.ts.net:8443', target: 'http://127.0.0.1:3080', httpsPort: 8443 }
    await service.refresh()
    expect(runs).toHaveLength(1)

    // Tailscale changed (new node name) and the mapping is gone: set it up again.
    record = { ...record, served: false, dnsName: 'box2.tail.ts.net' }
    await service.refresh()
    expect(runs).toHaveLength(2)
  })

  it('respects the user choice to switch Tailscale exposure off', async () => {
    const web = fakeWebServer()
    const record: TailscaleProbeRecord = {
      installed: true, running: true, loggedIn: true, dnsName: 'box.tail.ts.net',
      ips: ['100.64.0.1'], served: false, binary: '/usr/bin/tailscale', mappings: [],
    }
    for (const [label, internals] of [
      ['auto false', { readInstallState: () => ({ tailnet: { enabled: false, auto: false } }), env: {} }],
      ['enabled false', { readInstallState: () => ({ tailnet: { enabled: false } }), env: {} }],
      ['env opt-out', { readInstallState: () => undefined, env: { DSH_NO_TAILNET: '1' } }],
    ] as const) {
      const runs: string[][] = []
      const { service } = makeService({
        remote: false,
        webServer: web.server,
        internals: {
          probe: async () => record,
          runTailscale: async (command, args) => { runs.push([command, ...args]); return { ok: true } },
          ...internals,
        },
      })
      await service.refresh()
      expect(runs, label).toEqual([])
    }
  })

  it('never touches a serve entry owned by another service and reports the conflict', async () => {
    const web = fakeWebServer()
    const record: TailscaleProbeRecord = {
      installed: true, running: true, loggedIn: true, dnsName: 'box.tail.ts.net',
      ips: ['100.64.0.1'], served: false, binary: '/usr/bin/tailscale',
      mappings: [{ port: 8443, origin: 'https://box.tail.ts.net:8443', target: 'http://127.0.0.1:9999' }],
    }
    const runs: string[][] = []
    const logs: string[] = []
    const { service } = makeService({
      remote: false,
      webServer: web.server,
      internals: {
        probe: async () => record,
        runTailscale: async (command, args) => { runs.push([command, ...args]); return { ok: true } },
        readInstallState: () => undefined,
        env: {},
        log: (message) => { logs.push(message) },
      },
    })
    await service.refresh()
    await service.refresh()
    expect(runs).toEqual([])
    expect(logs).toHaveLength(1)
    expect(logs[0]).toMatch(/already served|conflict/iu)
    const status = await service.status()
    expect(status.tailscale.error).toMatch(/already served|conflict/iu)
  })

  it('uses the existing port selection and reports a permission error once', async () => {
    const web = fakeWebServer()
    const record: TailscaleProbeRecord = {
      installed: true, running: true, loggedIn: true, dnsName: 'box.tail.ts.net',
      ips: ['100.64.0.1'], served: false, binary: '/usr/bin/tailscale', mappings: [],
      permissionDenied: true, error: 'Tailscale CLI permission denied; allow this user to run tailscale',
    }
    const runs: string[][] = []
    const logs: string[] = []
    const { service } = makeService({
      remote: false,
      webServer: web.server,
      internals: {
        probe: async () => record,
        runTailscale: async (command, args) => { runs.push([command, ...args]); return { ok: true } },
        readInstallState: () => undefined,
        env: { DSH_TAILNET_PORT: '9443' },
        log: (message) => { logs.push(message) },
      },
    })
    await service.refresh()
    await service.refresh()
    expect(runs).toEqual([])
    expect(logs).toHaveLength(1)
    expect(logs[0]).toMatch(/permission/iu)
    const status = await service.status()
    expect(status.tailscale.error).toMatch(/permission/iu)
  })

  it('retries the automatic claim when a foreign mapping disappears', async () => {
    const web = fakeWebServer()
    let record: TailscaleProbeRecord = {
      installed: true, running: true, loggedIn: true, dnsName: 'box.tail.ts.net',
      ips: ['100.64.0.1'], served: false, binary: '/usr/bin/tailscale',
      mappings: [{ port: 8443, origin: 'https://box.tail.ts.net:8443', target: 'http://127.0.0.1:9999' }],
    }
    const runs: string[][] = []
    const { service } = makeService({
      remote: false,
      webServer: web.server,
      internals: {
        probe: async () => record,
        runTailscale: async (command, args) => { runs.push([command, ...args]); return { ok: true } },
        readInstallState: () => undefined,
        env: {},
        log: () => {},
      },
    })
    await service.refresh()
    expect(runs).toEqual([])
    record = { ...record, mappings: [] }
    await service.refresh()
    expect(runs).toEqual([['/usr/bin/tailscale', 'serve', '--bg', '--https=8443', 'http://127.0.0.1:3080']])
  })

  it('changes nothing when the serve status is unknown or missing', async () => {
    const web = fakeWebServer()
    for (const [label, record] of [
      ['unknown', {
        installed: true, running: true, loggedIn: true, dnsName: 'box.tail.ts.net',
        ips: ['100.64.0.1'], served: false, binary: '/usr/bin/tailscale', mappings: [],
        serveStatusUnknown: true, error: 'could not read tailscale serve status',
      }],
      ['missing mappings', {
        installed: true, running: true, loggedIn: true, dnsName: 'box.tail.ts.net',
        ips: ['100.64.0.1'], served: false, binary: '/usr/bin/tailscale',
      }],
      ['complex entry', {
        installed: true, running: true, loggedIn: true, dnsName: 'box.tail.ts.net',
        ips: ['100.64.0.1'], served: false, binary: '/usr/bin/tailscale',
        mappings: [{ port: 8443, origin: 'https://box.tail.ts.net:8443', complex: true }],
      }],
    ] as const) {
      const runs: string[][] = []
      const logs: string[] = []
      const { service } = makeService({
        remote: false,
        webServer: web.server,
        internals: {
          probe: async () => record,
          runTailscale: async (command, args) => { runs.push([command, ...args]); return { ok: true } },
          readInstallState: () => undefined,
          env: {},
          log: (message) => { logs.push(message) },
        },
      })
      await service.refresh()
      expect(runs, label).toEqual([])
      expect(logs.length, label).toBeGreaterThan(0)
    }
  })

  it('uses the existing Tailscale port selection for the automatic claim', async () => {
    const web = fakeWebServer()
    const record: TailscaleProbeRecord = {
      installed: true, running: true, loggedIn: true, dnsName: 'box.tail.ts.net',
      ips: ['100.64.0.1'], served: false, binary: '/usr/bin/tailscale', mappings: [],
    }
    for (const [label, env, state, expected] of [
      ['env', { DSH_TAILNET_PORT: '9443' }, undefined, '9443'],
      ['recorded', {}, { tailnet: { enabled: true, httpsPort: 9444 } }, '9444'],
      ['default', {}, undefined, '8443'],
    ] as const) {
      const runs: string[][] = []
      const { service } = makeService({
        remote: false,
        webServer: web.server,
        internals: {
          probe: async () => record,
          runTailscale: async (command, args) => { runs.push([command, ...args]); return { ok: true } },
          readInstallState: () => state,
          env,
        },
      })
      await service.refresh()
      expect(runs, label).toEqual([['/usr/bin/tailscale', 'serve', '--bg', `--https=${expected}`, 'http://127.0.0.1:3080']])
    }
  })

  it('writes install-state safely: re-reads, preserves fields and mode, and skips during an update', async () => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-connections-state-'))
    try {
      const statePath = join(root, 'install-state.json')
      writeFileSync(statePath, JSON.stringify({ version: '1', extra: 'keep' }))
      chmodSync(statePath, 0o600)
      const web = fakeWebServer()
      const record: TailscaleProbeRecord = {
        installed: true, running: true, loggedIn: true, dnsName: 'box.tail.ts.net',
        ips: ['100.64.0.1'], served: false, binary: '/usr/bin/tailscale', mappings: [],
      }
      const { service } = makeService({
        remote: false,
        webServer: web.server,
        internals: {
          probe: async () => record,
          runTailscale: async () => {
            // An update writes a newer field while the serve command runs.
            const current = JSON.parse(readFileSync(statePath, 'utf8')) as Record<string, unknown>
            writeFileSync(statePath, JSON.stringify({ ...current, newer: 'from-update' }))
            return { ok: true }
          },
          env: { DSH_INSTALL_STATE: statePath },
        },
      })
      await service.refresh()
      const written = JSON.parse(readFileSync(statePath, 'utf8')) as Record<string, unknown>
      expect(written.extra).toBe('keep')
      expect(written.newer).toBe('from-update')
      expect(written.tailnet).toMatchObject({ enabled: true, auto: true })
      expect(statSync(statePath).mode & 0o777).toBe(0o600)

      // An update marker makes the host skip its write entirely.
      const before = readFileSync(statePath, 'utf8')
      writeFileSync(join(root, '.update-run.json'), JSON.stringify({ phase: 'apply' }))
      const { service: second } = makeService({
        remote: false,
        webServer: web.server,
        internals: {
          probe: async () => ({ ...record, dnsName: 'box2.tail.ts.net' }),
          runTailscale: async () => ({ ok: true }),
          env: { DSH_INSTALL_STATE: statePath },
        },
      })
      await second.refresh()
      expect(readFileSync(statePath, 'utf8')).toBe(before)

      rmSync(join(root, '.update-run.json'))
      writeFileSync(join(root, '.update.lock'), '')
      const { service: third } = makeService({
        remote: false,
        webServer: web.server,
        internals: {
          probe: async () => ({ ...record, dnsName: 'box3.tail.ts.net' }),
          runTailscale: async () => ({ ok: true }),
          env: { DSH_INSTALL_STATE: statePath },
        },
      })
      await third.refresh()
      expect(readFileSync(statePath, 'utf8')).toBe(before)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('a hanging tailscale command cannot delay listeners, block status, or overlap refreshes', async () => {
    const web = fakeWebServer()
    const hanging = Promise.withResolvers<{ ok: boolean }>()
    let probeCalls = 0
    let serveCalls = 0
    const record: TailscaleProbeRecord = {
      installed: true, running: true, loggedIn: true, dnsName: 'box.tail.ts.net',
      ips: ['100.64.0.1'], served: false, binary: '/usr/bin/tailscale', mappings: [],
    }
    const { service } = makeService({
      remote: true,
      webServer: web.server,
      internals: {
        lan: { platform: 'linux', interfaces: () => interfacesWith('192.168.1.50'), linuxDefaultInterface: () => 'eth0' },
        probe: async () => { probeCalls += 1; return record },
        runTailscale: async () => { serveCalls += 1; return hanging.promise },
        readInstallState: () => undefined,
        env: {},
      },
    })
    const quick = async (promise: Promise<unknown>): Promise<boolean> => Promise.race([
      promise.then(() => true),
      new Promise<boolean>((resolve) => { setTimeout(() => { resolve(false) }, 200) }),
    ])
    try {
      expect(await quick(service.refresh())).toBe(true)
      expect(web.state.calls.at(-1)).toEqual(['192.168.1.50'])
      await new Promise(resolve => setTimeout(resolve, 0))
      expect(serveCalls).toBe(1)
      expect(await quick(service.status())).toBe(true)
      expect(await quick(service.refresh())).toBe(true)
      expect(probeCalls).toBe(2)
      expect(serveCalls).toBe(1)
    } finally {
      hanging.resolve({ ok: true })
    }
  })

  it('shares one probe between concurrent refreshes', async () => {
    const web = fakeWebServer()
    const gate = Promise.withResolvers<TailscaleProbeRecord>()
    let probeCalls = 0
    const { service } = makeService({
      remote: false,
      webServer: web.server,
      internals: {
        probe: async () => { probeCalls += 1; return gate.promise },
      },
    })
    const first = service.refresh()
    const second = service.refresh()
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(probeCalls).toBe(1)
    gate.resolve(NOT_INSTALLED)
    await Promise.all([first, second])
  })

  it('keeps the existing status fields and adds optional listener errors', async () => {
    const web = fakeWebServer()
    web.state.errors.push({ host: '192.0.2.1', error: 'EADDRNOTAVAIL' })
    const { service } = makeService({
      remote: true,
      webServer: web.server,
      internals: {
        lan: { platform: 'linux', interfaces: () => interfacesWith('192.168.1.50'), linuxDefaultInterface: () => 'eth0' },
        probe: async () => NOT_INSTALLED,
      },
    })
    const status = await service.status()
    expect(status.remote.enabled).toBe(true)
    expect(Array.isArray(status.listeners)).toBe(true)
    expect(status.lan.addresses).toEqual(['192.168.1.50'])
    expect(status.tailscale.installed).toBe(false)
    expect(Array.isArray(status.addresses)).toBe(true)
    expect(typeof status.updatedAt).toBe('number')
    expect(status.listenerErrors).toEqual([{ host: '192.0.2.1', error: 'EADDRNOTAVAIL' }])
  })
})
