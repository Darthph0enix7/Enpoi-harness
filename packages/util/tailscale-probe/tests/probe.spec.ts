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
    const pathMod = await import('node:path')
    const join = (...parts: string[]): string => pathMod.join(...parts)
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

describe('tailscale probe errors and limits', () => {
  it('reports a permission error clearly and keeps the record usable', async () => {
    const { probeTailscale } = await import('../src/index.ts')
    const record = await probeTailscale({
      locate: () => '/usr/bin/tailscale',
      webPort: 3080,
      captureResult: (_command, args) => args[0] === 'status'
        ? { ok: false, stderr: 'Access denied: tailscale serve requires the operator to be set' }
        : { ok: false, stderr: 'permission denied' },
    })
    expect(record.installed).toBe(true)
    expect(record.served).toBe(false)
    expect(record.permissionDenied).toBe(true)
    expect(record.error).toMatch(/permission|operator/i)
    expect(record.mappings).toEqual([])
  })

  it('exposes every serve mapping and the located binary', async () => {
    const { probeTailscale } = await import('../src/index.ts')
    const record = await probeTailscale({
      locate: () => '/usr/bin/tailscale',
      webPort: 3080,
      captureResult: (_command, args) => args[0] === 'status'
        ? { ok: true, stdout: JSON.stringify({ BackendState: 'Running', Self: { DNSName: 'box.tail.ts.net.', TailscaleIPs: ['100.64.0.1'] } }) }
        : { ok: true, stdout: 'https://box.tail.ts.net:8443 -> http://127.0.0.1:3080\nhttps://box.tail.ts.net:9443 -> http://127.0.0.1:9999\n' },
      skipReachable: true,
    })
    expect(record.binary).toBe('/usr/bin/tailscale')
    expect(record.mappings).toEqual([
      { port: 8443, origin: 'https://box.tail.ts.net:8443', target: 'http://127.0.0.1:3080' },
      { port: 9443, origin: 'https://box.tail.ts.net:9443', target: 'http://127.0.0.1:9999' },
    ])
  })

  it('bounds a command with a timeout and never blocks the event loop', async () => {
    const { defaultCaptureResultAsync } = await import('../src/index.ts')
    let timerFired = false
    const started = Date.now()
    const pending = defaultCaptureResultAsync(process.execPath, ['-e', 'setTimeout(() => {}, 5000)'], process.env, 50)
    setTimeout(() => { timerFired = true }, 10)
    const result = await pending
    expect(result.ok).toBe(false)
    expect(timerFired).toBe(true)
    expect(Date.now() - started).toBeLessThan(2000)
  })
})

describe('serve status parsing (JSON and text fallback)', () => {
  it('parses JSON Web handlers and marks multi-path, file, text, and TCP entries as complex', async () => {
    const { parseServeStatusResult } = await import('../src/index.ts')
    const json = JSON.stringify({
      TCP: { '8443': { HTTPS: true }, '3080': { TCPForward: '127.0.0.1:3080' } },
      Web: {
        'box.tail.ts.net:8443': { Handlers: { '/': { Proxy: 'http://127.0.0.1:3080' } } },
        'box.tail.ts.net:9443': { Handlers: { '/': { Proxy: 'http://127.0.0.1:3080' }, '/api': { Proxy: 'http://127.0.0.1:9999' } } },
        'box.tail.ts.net:9444': { Handlers: { '/': { File: '/srv/site' } } },
        'box.tail.ts.net:9445': { Handlers: { '/': { Text: 'hello' } } },
      },
    })
    const result = parseServeStatusResult(json)
    expect(result.ok).toBe(true)
    expect(result.unknown).toBe(false)
    expect(result.mappings).toEqual([
      { port: 8443, origin: 'https://box.tail.ts.net:8443', target: 'http://127.0.0.1:3080' },
      { port: 9443, origin: 'https://box.tail.ts.net:9443', complex: true },
      { port: 9444, origin: 'https://box.tail.ts.net:9444', complex: true },
      { port: 9445, origin: 'https://box.tail.ts.net:9445', complex: true },
      { port: 3080, target: 'tcp://127.0.0.1:3080' },
    ])
  })

  it('uses http:// for an HTTP TCP port and reports an unparsable Web key as unknown', async () => {
    const { parseServeStatusResult } = await import('../src/index.ts')
    const http = parseServeStatusResult(JSON.stringify({
      TCP: { '80': { HTTP: true } },
      Web: { 'box.tail.ts.net:80': { Handlers: { '/': { Proxy: 'http://127.0.0.1:3080' } } } },
    }))
    expect(http.ok).toBe(true)
    expect(http.mappings).toEqual([{ port: 80, origin: 'http://box.tail.ts.net:80', target: 'http://127.0.0.1:3080' }])

    const badKey = parseServeStatusResult(JSON.stringify({
      TCP: { '8443': { HTTPS: true } },
      Web: { 'box.tail.ts.net:notaport': { Handlers: { '/': { Proxy: 'http://127.0.0.1:3080' } } } },
    }))
    expect(badKey.ok).toBe(false)
    expect(badKey.unknown).toBe(true)
    expect(badKey.error).toMatch(/port/iu)
  })

  it('counts a TCP HTTPS or HTTP port without a Web entry as occupied', async () => {
    const { parseServeStatusResult, targetsHarness } = await import('../src/index.ts')
    const result = parseServeStatusResult(JSON.stringify({
      TCP: { '8443': { HTTPS: true }, '80': { HTTP: true } },
      Web: {},
    }))
    expect(result.ok).toBe(true)
    expect(result.mappings).toEqual([
      { port: 80, complex: true },
      { port: 8443, complex: true },
    ])
    expect(result.mappings.every(mapping => !targetsHarness(mapping, 3080))).toBe(true)
  })

  it('treats non-empty unrecognized text as unknown and keeps the text fallback', async () => {
    const { parseServeStatusResult } = await import('../src/index.ts')
    expect(parseServeStatusResult('')).toEqual({ ok: true, mappings: [], unknown: false })
    expect(parseServeStatusResult('No serve config')).toEqual({ ok: true, mappings: [], unknown: false })
    expect(parseServeStatusResult('{}')).toEqual({ ok: true, mappings: [], unknown: false })
    const unknown = parseServeStatusResult('something entirely new')
    expect(unknown.ok).toBe(false)
    expect(unknown.unknown).toBe(true)
    const complex = parseServeStatusResult('https://box.tail.ts.net:8443 (tailnet only)\n')
    expect(complex.ok).toBe(true)
    expect(complex.mappings).toEqual([{ port: 8443, origin: 'https://box.tail.ts.net:8443', complex: true }])
  })

  it('prefers JSON and reports an unreadable serve status as unknown', async () => {
    const { probeTailscale } = await import('../src/index.ts')
    const json = JSON.stringify({
      TCP: { '8443': { HTTPS: true } },
      Web: { 'box.tail.ts.net:8443': { Handlers: { '/': { Proxy: 'http://127.0.0.1:9999' } } } },
    })
    const fromJson = await probeTailscale({
      locate: () => '/usr/bin/tailscale',
      webPort: 3080,
      captureResult: (_command, args) => args[0] === 'status'
        ? { ok: true, stdout: JSON.stringify({ BackendState: 'Running', Self: { DNSName: 'box.tail.ts.net.', TailscaleIPs: ['100.64.0.1'] } }) }
        : args[2] === '--json' ? { ok: true, stdout: json } : { ok: true, stdout: 'https://box.tail.ts.net:8443 -> http://127.0.0.1:3080\n' },
      skipReachable: true,
    })
    expect(fromJson.served).toBe(false)
    expect(fromJson.mappings).toEqual([{ port: 8443, origin: 'https://box.tail.ts.net:8443', target: 'http://127.0.0.1:9999' }])

    const unreadable = await probeTailscale({
      locate: () => '/usr/bin/tailscale',
      webPort: 3080,
      captureResult: (_command, args) => args[0] === 'status'
        ? { ok: true, stdout: JSON.stringify({ BackendState: 'Running', Self: { DNSName: 'box.tail.ts.net.', TailscaleIPs: ['100.64.0.1'] } }) }
        : { ok: false, stderr: 'command timed out' },
      skipReachable: true,
    })
    expect(unreadable.serveStatusUnknown).toBe(true)
    expect(unreadable.served).toBe(false)
    expect(unreadable.error).toMatch(/timed out|serve status/iu)
  })
})
