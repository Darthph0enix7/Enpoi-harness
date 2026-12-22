import { describe, expect, it } from 'vitest'
import {
  parseServeStatus,
  parseTailscaleStatus,
  probeTailscale,
  targetsHarness,
} from '../src/index.ts'

describe('tailscale probe', () => {
  it('projects a running node and its IPv4/IPv6 addresses', () => {
    const status = parseTailscaleStatus(JSON.stringify({
      BackendState: 'Running',
      Self: { DNSName: 'box.tail1234.ts.net.', TailscaleIPs: ['100.101.102.103', 'fd7a:115c:a1e0::1'] },
    }))
    expect(status).toEqual({
      backendState: 'Running',
      dnsName: 'box.tail1234.ts.net',
      ips: ['100.101.102.103', 'fd7a:115c:a1e0::1'],
      online: true,
    })
  })

  it('parses both serve-status shapes and matches only our web port', () => {
    const human = parseServeStatus([
      'https://box.tail1234.ts.net:8443 (tailnet only)',
      '|-- proxy http://127.0.0.1:3080',
    ].join('\n'))
    expect(human).toEqual([{ port: 8443, origin: 'https://box.tail1234.ts.net:8443', target: 'http://127.0.0.1:3080' }])
    expect(targetsHarness(human[0]!, 3080)).toBe(true)
    expect(targetsHarness(human[0]!, 3081)).toBe(false)

    const compact = parseServeStatus('https://box.tail1234.ts.net:9443 -> http://127.0.0.1:3193')
    expect(compact[0]).toEqual({ port: 9443, origin: 'https://box.tail1234.ts.net:9443', target: 'http://127.0.0.1:3193' })
  })

  it('reports not-installed without a binary', async () => {
    const record = await probeTailscale({ locate: () => undefined })
    expect(record).toEqual({ installed: false, running: false, loggedIn: false, ips: [], served: false })
  })

  it('turns a served mapping into the tailnet URL and probes it once', async () => {
    const record = await probeTailscale({
      locate: () => '/usr/bin/tailscale',
      webPort: 3193,
      capture: (_command, args) => args[0] === 'status'
        ? JSON.stringify({ BackendState: 'Running', Self: { DNSName: 'box.tail1234.ts.net.', TailscaleIPs: ['100.101.102.103'] } })
        : 'https://box.tail1234.ts.net:8443 -> http://127.0.0.1:3193',
      probe: async (url) => {
        expect(url).toBe('https://box.tail1234.ts.net:8443')
        return true
      },
    })
    expect(record).toMatchObject({
      installed: true,
      running: true,
      loggedIn: true,
      dnsName: 'box.tail1234.ts.net',
      served: true,
      url: 'https://box.tail1234.ts.net:8443',
      target: 'http://127.0.0.1:3193',
      httpsPort: 8443,
      reachable: true,
    })
  })
})

describe('tailscale binary discovery on win32', () => {
  it('finds tailscale.exe on PATH and in the Windows install roots', async () => {
    const { chmodSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } = await import('node:fs')
    const { tmpdir } = await import('node:os')
    const { join } = await import('node:path')
    const { locateTailscale, windowsCommonBinaries } = await import('../src/index.ts')
    const root = mkdtempSync(join(tmpdir(), 'ts-probe-win-'))
    try {
      const pathDir = join(root, 'bin')
      mkdirSync(pathDir)
      const onPath = join(pathDir, 'tailscale.exe')
      writeFileSync(onPath, '')
      chmodSync(onPath, 0o755)
      expect(locateTailscale({ platform: 'win32', env: { PATH: pathDir } })).toBe(onPath)
      // An empty PATH still finds the standard install roots.
      const programFiles = join(root, 'ProgramFiles')
      const installed = join(programFiles, 'Tailscale', 'tailscale.exe')
      mkdirSync(join(programFiles, 'Tailscale'), { recursive: true })
      writeFileSync(installed, '')
      chmodSync(installed, 0o755)
      const env = { PATH: '', ProgramFiles: programFiles }
      expect(windowsCommonBinaries(env)).toEqual([installed])
      expect(locateTailscale({ platform: 'win32', env })).toBe(installed)
      // The POSIX lookup does not look for the Windows binary name.
      expect(locateTailscale({ platform: 'linux', env: { PATH: pathDir }, commonBinaries: [] })).toBeUndefined()
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
