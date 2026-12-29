/**
 * The "Remote connection" switch's host-routing decision.
 *
 * When the switch is OFF the Host is loopback-only for its own operator: a
 * device-to-device request from a LAN or Tailscale authority is refused, while
 * the local loopback (the fleet worker / same-machine operator) still works.
 * When it is ON, every authority is admitted. Both tailscale-served and
 * unserved cases reduce to the same authority test, so the four product
 * combinations are covered here at the routing level.
 */
import { describe, expect, it } from 'vitest'
import { isLoopbackAuthority, remoteGateRefuses } from '../src/index.ts'

const local = (host: string) => ({ socket: { remoteAddress: '127.0.0.1' }, headers: { host } })
const remote = (host: string) => ({ socket: { remoteAddress: '10.0.0.9' }, headers: { host } })
const forwarded = (host: string) => ({ socket: { remoteAddress: '127.0.0.1' }, headers: { host, 'x-forwarded-for': '203.0.113.7' } })

const LOOPBACK = ['127.0.0.1:3197', '127.0.0.2:3198', 'localhost:3080', '[::1]:3080']
const LAN = ['192.168.188.139:3197', '[fe80::1]:3197']
const TAILSCALE = ['serverlocal.pike-acrux.ts.net', 'serverlocal.pike-acrux.ts.net:8443', '100.99.1.1:8443']

describe('isLoopbackAuthority', () => {
  it('treats loopback, localhost, ::1, and an absent Host header as local', () => {
    for (const host of LOOPBACK) expect(isLoopbackAuthority(host), host).toBe(true)
    expect(isLoopbackAuthority(undefined)).toBe(true)
    expect(isLoopbackAuthority('')).toBe(true)
  })

  it('treats LAN and Tailscale authorities as remote', () => {
    for (const host of [...LAN, ...TAILSCALE]) expect(isLoopbackAuthority(host), host).toBe(false)
  })
})

describe('remoteGateRefuses — four remote × tailscale combinations', () => {
  // Tailscale served and not-served both produce non-loopback authorities for
  // a remote device; the switch is the only remaining variable.
  const combos: Array<{ name: string; remote: boolean; served: boolean; expectRemote: boolean }> = [
    { name: 'off / not served', remote: false, served: false, expectRemote: true },
    { name: 'off / served', remote: false, served: true, expectRemote: true },
    { name: 'on / not served', remote: true, served: false, expectRemote: false },
    { name: 'on / served', remote: true, served: true, expectRemote: false },
  ]

  for (const combo of combos) {
    it(`${combo.name}: remote authorities ${combo.expectRemote ? 'refused' : 'allowed'}, loopback always allowed`, () => {
      const remoteHosts = combo.served
        ? [...LAN, ...TAILSCALE]
        : [...LAN, '100.99.1.1:8443']
      for (const host of remoteHosts) {
        expect(remoteGateRefuses(combo.remote, remote(host)), `${combo.name} ${host}`).toBe(combo.expectRemote)
        // A loopback socket behind a forwarding header (Tailscale serve) is remote.
        expect(remoteGateRefuses(combo.remote, forwarded(host)), `${combo.name} ${host} forwarded`).toBe(combo.expectRemote)
      }
      // The local loopback (fleet worker / same-machine operator) is never gated.
      for (const host of LOOPBACK) {
        expect(remoteGateRefuses(combo.remote, local(host)), `${combo.name} ${host}`).toBe(false)
      }
    })
  }
})

describe('connections endpoint classification and rate-limit source', () => {
  it('classifies bracketed IPv6 loopback endpoints as loopback', async () => {
    const { kindOf } = await import('../src/connections/service.ts')
    expect(kindOf('http://[::1]:3080')).toBe('loopback')
    expect(kindOf('http://localhost:3080')).toBe('loopback')
    expect(kindOf('http://127.0.0.1:3080')).toBe('loopback')
    expect(kindOf('http://[fd00::1]:3080')).toBe('lan')
    expect(kindOf('https://host.tail.ts.net:8443')).toBe('tailnet')
  })

  it('trusts X-Forwarded-For only from a loopback proxy and takes its last hop', async () => {
    const { rateLimitSource } = await import('../src/connections/service.ts')
    const request = (remoteAddress: string | undefined, forwarded?: string | string[]) => ({
      socket: { remoteAddress },
      headers: forwarded === undefined ? {} : { 'x-forwarded-for': forwarded },
    }) as never
    expect(rateLimitSource(request('203.0.113.9', '198.51.100.1'))).toBe('203.0.113.9')
    expect(rateLimitSource(request('127.0.0.1', '198.51.100.1, 203.0.113.7'))).toBe('203.0.113.7')
    expect(rateLimitSource(request('::1', '203.0.113.7'))).toBe('203.0.113.7')
    expect(rateLimitSource(request('::ffff:127.0.0.1', ['203.0.113.7, 198.51.100.2']))).toBe('198.51.100.2')
    expect(rateLimitSource(request('127.0.0.1'))).toBe('127.0.0.1')
  })
})
