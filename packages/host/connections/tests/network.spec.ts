import { describe, expect, it } from 'vitest'
import type { NetworkInterfaceInfo } from 'node:os'
import { detectLanAddresses, lanListenerAddresses } from '../src/network.ts'

function entry(address: string, family: 'IPv4' | 'IPv6' = 'IPv4', internal = false): NetworkInterfaceInfo {
  return { address, netmask: family === 'IPv4' ? '255.255.255.0' : 'ffff:ffff:ffff:ffff::', family, mac: '00:00:00:00:00:00', internal, cidr: null } as NetworkInterfaceInfo
}

const interfaces = {
  lo: [entry('127.0.0.1', 'IPv4', true), entry('::1', 'IPv6', true)],
  eth0: [entry('169.254.10.20'), entry('192.168.1.50'), entry('fe80::1', 'IPv6')],
  wlan0: [entry('10.0.0.7'), entry('2001:db8::7', 'IPv6')],
}

describe('LAN address discovery', () => {
  it('puts the default-route interface first and skips loopback/link-local', () => {
    const found = detectLanAddresses({
      platform: 'linux',
      interfaces: () => interfaces,
      linuxDefaultInterface: () => 'eth0',
    })
    // Only the default-route interface (eth0); Docker/VPN bridges stay unbound.
    expect(found.ipv4).toEqual(['192.168.1.50'])
    expect(found.ipv6).toEqual([])
  })

  it('falls back to any usable non-loopback interface', () => {
    const found = detectLanAddresses({
      platform: 'win32',
      interfaces: () => interfaces,
    })
    expect(found.ipv4).toEqual(['192.168.1.50', '10.0.0.7'])
  })

  it('adds LAN listeners only for a loopback primary', () => {
    const deps = { platform: 'linux' as const, interfaces: () => interfaces, linuxDefaultInterface: () => 'eth0' }
    expect(lanListenerAddresses('127.0.0.1', deps)).toEqual(['192.168.1.50'])
    expect(lanListenerAddresses('::1', deps)).toEqual(['192.168.1.50'])
    expect(lanListenerAddresses('192.168.1.50', deps)).toEqual([])
  })
})
