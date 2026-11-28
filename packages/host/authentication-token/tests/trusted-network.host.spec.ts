/** Trusted-network authority classification for the Enpoi tailnet bypass. */

import { describe, expect, it } from 'vitest'
import {
  isTrustedNetworkAuthority,
  TAILNET_OPERATOR_ID,
  TRUSTED_NETWORK_RULES,
} from '../src/trusted-network.ts'

const OWN = { ownHostnames: ['serverlocal.enpoi.vip'] }

describe('isTrustedNetworkAuthority', () => {
  it('accepts Tailscale MagicDNS names on any port, case-insensitively', () => {
    for (const authority of [
      'box.tailnet-abc.ts.net',
      'box.tailnet-abc.ts.net:3080',
      'BOX.Tailnet-ABC.TS.NET',
      'nested.box.tailnet-abc.ts.net',
      '[fd7a:115c:a1e0::1]',
    ]) {
      expect(isTrustedNetworkAuthority(authority, OWN), authority).toBe(true)
    }
  })

  it('accepts IPv4 100.64.0.0/10 exactly, and rejects every lookalike', () => {
    for (const authority of ['100.64.0.1', '100.64.0.1:3080', '100.127.255.254', '100.100.1.2']) {
      expect(isTrustedNetworkAuthority(authority, OWN), authority).toBe(true)
    }
    for (const authority of [
      // Outside the /10.
      '100.63.0.1', '100.128.0.1', '101.64.0.1', '99.64.0.1',
      // Not exactly four numeric octets.
      '100.64.0', '100.64.0.0.evil.com', '100.64.0.1.example', '100.64.64.1.2',
      // Merely starting with "100." or carrying non-numeric octets.
      '100.example', '100.64.0.256', '100.64.0.-1', '100.064.0.1', '100.64.0.01',
    ]) {
      expect(isTrustedNetworkAuthority(authority, OWN), authority).toBe(false)
    }
  })

  it('accepts the machine hostname, its short form, and a subdomain whose whole first label is it', () => {
    for (const authority of [
      'serverlocal', 'serverlocal:3080', 'SERVERLOCAL',
      'serverlocal.enpoi.vip', 'serverlocal.enpoi.vip:3080',
      'serverlocal.internal.example',
    ]) {
      expect(isTrustedNetworkAuthority(authority, OWN), authority).toBe(true)
    }
    // The name must be the whole first label.
    for (const authority of ['serverlocalx', 'serverlocalx.enpoi.vip', 'xserverlocal', 'foreignbox']) {
      expect(isTrustedNetworkAuthority(authority, OWN), authority).toBe(false)
    }
  })

  it('accepts loopback spellings the Host fence already treats as loopback', () => {
    for (const authority of [
      'localhost', 'localhost:3080', 'LOCALHOST:3080',
      '127.0.0.1', '127.0.0.1:3080', '127.8.9.10',
      '[::1]', '[::1]:3080',
    ]) {
      expect(isTrustedNetworkAuthority(authority, OWN), authority).toBe(true)
    }
    // 127/8 only.
    expect(isTrustedNetworkAuthority('128.0.0.1', OWN)).toBe(false)
    expect(isTrustedNetworkAuthority('[::2]', OWN)).toBe(false)
    // The browser bypass can retain the loopback cookie flow explicitly.
    for (const authority of ['localhost', '127.0.0.1', '[::1]']) {
      expect(isTrustedNetworkAuthority(authority, { ...OWN, includeLoopback: false }), authority).toBe(false)
    }
  })

  it('accepts the Tailscale IPv6 ULA fd7a:115c:a1e0::/48 and rejects neighbouring prefixes', () => {
    for (const authority of [
      '[fd7a:115c:a1e0::1]',
      '[fd7a:115c:a1e0::1]:3080',
      'fd7a:115c:a1e0:0:0:0:0:1',
      '[FD7A:115C:A1E0:ABCD::42]',
      '[fd7a:115c:a1e0::1%tailscale0]',
    ]) {
      expect(isTrustedNetworkAuthority(authority, OWN), authority).toBe(true)
    }
    for (const authority of [
      '[fd7a:115c:a1e1::1]',
      '[fd7a:115c:a19f::1]',
      '[fd7b:115c:a1e0::1]',
      '[::ffff:100.64.0.1]',
      '[fd7a:115c:a1e0::gggg]',
      '[fd7a:115c:a1e0]',
    ]) {
      expect(isTrustedNetworkAuthority(authority, OWN), authority).toBe(false)
    }
  })

  it('does not trust a Host that merely contains ts.net or is not an authority', () => {
    for (const authority of [
      'evitts.net', 'ts.net', '.ts.net', 'foo.ts.net.evil.com', 'ts.net.evil.com',
      'evilbox.example', 'https://box.ts.net', 'box.ts.net/path', 'user@box.ts.net', '',
      'bad host',
    ]) {
      expect(isTrustedNetworkAuthority(authority, OWN), authority).toBe(false)
    }
  })

  it('derives the short form from an injected qualified name', () => {
    expect(isTrustedNetworkAuthority('serverlocal.lan', OWN)).toBe(true)
    expect(isTrustedNetworkAuthority('serverlocal.lan:80', OWN)).toBe(true)
  })

  it('exposes a stable synthetic operator id and the logged rule classes', () => {
    expect(TAILNET_OPERATOR_ID).toMatch(/^tailnet-[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-8[0-9a-f]{3}-[0-9a-f]{12}$/u)
    expect(TAILNET_OPERATOR_ID).toBe(TAILNET_OPERATOR_ID)
    expect(TRUSTED_NETWORK_RULES).toContain('*.ts.net')
    expect(TRUSTED_NETWORK_RULES.length).toBeGreaterThan(0)
  })
})
