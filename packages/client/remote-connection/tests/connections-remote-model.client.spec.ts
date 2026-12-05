/**
 * Web state for the "Remote connection" model: the status chip must name one
 * of the four states (Local only / Tailscale UI-only / LAN / LAN + Tailscale)
 * and turning the switch off from a LAN origin must pick a tailnet or loopback
 * replacement.
 */
import { describe, expect, it } from 'vitest'
import { connectionReach, reconnectAddress } from '../src/client/connections-ui.ts'
import type {
  ConnectionsAddressView,
  ConnectionsStatusView,
} from '../src/client/connections-model.ts'

function address(kind: ConnectionsAddressView['kind'], url: string, rank: number, reachable = true): ConnectionsAddressView {
  return {
    kind, label: kind, host: new URL(url).hostname, port: Number(new URL(url).port || 80),
    url, reachable, rank,
  }
}

function status(remote: boolean, served: boolean): ConnectionsStatusView {
  return {
    remote: { enabled: remote, applied: remote, restartRequired: false, restarting: false },
    listeners: [],
    lan: { addresses: ['192.168.188.139'] },
    tailscale: { installed: true, running: true, loggedIn: true, ips: ['100.99.1.1'], served },
    addresses: [
      ...served ? [address('tailnet-dns', 'https://serverlocal.pike-acrux.ts.net:8443', 0)] : [],
      address('lan', 'http://192.168.188.139:3197', 1),
      address('loopback', 'http://127.0.0.1:3197', 2),
    ],
    updatedAt: 0,
  }
}

describe('connectionReach — four remote × tailscale chips', () => {
  it('off / not served is Local only', () => {
    expect(connectionReach(status(false, false))).toBe('local')
  })
  it('off / served is Tailscale (UI only)', () => {
    expect(connectionReach(status(false, true))).toBe('tailscale')
  })
  it('on / not served is LAN', () => {
    expect(connectionReach(status(true, false))).toBe('lan')
  })
  it('on / served is LAN + Tailscale', () => {
    expect(connectionReach(status(true, true))).toBe('lan-tailscale')
  })
})

describe('reconnectAddress — leaving a LAN origin on switch-off', () => {
  it('prefers the served tailnet URL', () => {
    expect(reconnectAddress(status(false, true), 'http://192.168.188.139:3197')).toBe('https://serverlocal.pike-acrux.ts.net:8443')
  })
  it('falls back to loopback when Tailscale is not served', () => {
    expect(reconnectAddress(status(false, false), 'http://192.168.188.139:3197')).toBe('http://127.0.0.1:3197')
  })
  it('does nothing when the current origin is not a LAN address', () => {
    expect(reconnectAddress(status(false, true), 'https://serverlocal.pike-acrux.ts.net:8443')).toBeUndefined()
    expect(reconnectAddress(status(false, false), 'http://127.0.0.1:3197')).toBeUndefined()
  })
})
