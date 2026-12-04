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
