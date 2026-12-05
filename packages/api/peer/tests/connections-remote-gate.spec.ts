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
        expect(remoteGateRefuses(combo.remote, host), `${combo.name} ${host}`).toBe(combo.expectRemote)
      }
      // The local loopback (fleet worker / same-machine operator) is never gated.
      for (const host of LOOPBACK) {
        expect(remoteGateRefuses(combo.remote, host), `${combo.name} ${host}`).toBe(false)
      }
    })
  }
})
