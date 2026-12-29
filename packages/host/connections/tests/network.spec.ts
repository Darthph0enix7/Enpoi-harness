import { describe, expect, it } from 'vitest'
import type { NetworkInterfaceInfo } from 'node:os'
import { detectLanAddresses, lanListenerAddresses, parseWindowsDefaultRouteInterface } from '../src/network.ts'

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

  it('filters Windows default-route interfaces by alias or local address', () => {
    const byAlias = detectLanAddresses({
      platform: 'win32',
      interfaces: () => interfaces,
      win32DefaultInterface: () => 'eth0',
    })
    expect(byAlias.ipv4).toEqual(['192.168.1.50'])
    // netsh reports the local interface IP; resolve it to the adapter.
    const byAddress = detectLanAddresses({
      platform: 'win32',
      interfaces: () => interfaces,
      win32DefaultInterface: () => '10.0.0.7',
    })
    expect(byAddress.ipv4).toEqual(['10.0.0.7'])
    expect(byAddress.ipv6).toEqual(['2001:db8::7'])
  })

  it('probes Windows routes with route and netsh, never PowerShell', () => {
    const calls: { command: string; args: readonly string[] }[] = []
    const routeOutput = [
      'Active Routes:',
      'Network Destination        Netmask          Gateway       Interface  Metric',
      '          0.0.0.0          0.0.0.0      192.168.1.1     192.168.1.50     25',
    ].join('\n')
    const found = detectLanAddresses({
      platform: 'win32',
      interfaces: () => interfaces,
      win32Run: (command, args) => {
        calls.push({ command, args })
        return command === 'route' ? routeOutput : undefined
      },
    })
    expect(found.ipv4).toEqual(['192.168.1.50'])
    expect(calls).toEqual([{ command: 'route', args: ['print', '-4'] }])
    expect(calls.some(call => call.command.toLowerCase().includes('powershell'))).toBe(false)

    const fallbackCalls: { command: string; args: readonly string[] }[] = []
    const netshOutput = [
      'Publish  Type      Met  Prefix                    Idx  Gateway/Interface Name',
      '-------  --------  ---  ------------------------  ---  ------------------------',
      'No       Manual    0    0.0.0.0/0                  12  eth0',
    ].join('\n')
    const fallback = detectLanAddresses({
      platform: 'win32',
      interfaces: () => interfaces,
      win32Run: (command, args) => {
        fallbackCalls.push({ command, args })
        return command === 'netsh' ? netshOutput : undefined
      },
    })
    expect(fallback.ipv4).toEqual(['192.168.1.50'])
    expect(fallbackCalls).toEqual([
      { command: 'route', args: ['print', '-4'] },
      { command: 'netsh', args: ['interface', 'ipv4', 'show', 'route'] },
    ])
    expect(fallbackCalls.some(call => call.command.toLowerCase().includes('powershell'))).toBe(false)
  })

  it('falls back to any usable non-loopback interface without a default route', () => {
    const found = detectLanAddresses({
      platform: 'win32',
      interfaces: () => interfaces,
      win32DefaultInterface: () => undefined,
    })
    expect(found.ipv4).toEqual(['192.168.1.50', '10.0.0.7'])
  })

  it('parses PowerShell and netsh default-route output', () => {
    expect(parseWindowsDefaultRouteInterface('Wi-Fi\r\n')).toBe('Wi-Fi')
    expect(parseWindowsDefaultRouteInterface('vEthernet (WSL (Hyper-V firewall))\n')).toBe('vEthernet (WSL (Hyper-V firewall))')
    expect(parseWindowsDefaultRouteInterface([
      'Active Routes:',
      'Network Destination        Netmask          Gateway       Interface  Metric',
      '          0.0.0.0          0.0.0.0      192.168.1.1     192.168.1.50     25',
    ].join('\n'))).toBe('192.168.1.50')
    expect(parseWindowsDefaultRouteInterface([
      'Publish  Type      Met  Prefix                    Idx  Gateway/Interface Name',
      '-------  --------  ---  ------------------------  ---  ------------------------',
      'No       Manual    0    0.0.0.0/0                  12  Ethernet',
    ].join('\n'))).toBe('Ethernet')
    expect(parseWindowsDefaultRouteInterface([
      'Publish  Type      Met  Prefix                    Idx  Gateway/Interface Name',
      '-------  --------  ---  ------------------------  ---  ------------------------',
    ].join('\n'))).toBeUndefined()
    expect(parseWindowsDefaultRouteInterface('')).toBeUndefined()
  })

  it('adds LAN listeners only for a loopback primary', () => {
    const deps = { platform: 'linux' as const, interfaces: () => interfaces, linuxDefaultInterface: () => 'eth0' }
    expect(lanListenerAddresses('127.0.0.1', deps)).toEqual(['192.168.1.50'])
    expect(lanListenerAddresses('::1', deps)).toEqual(['192.168.1.50'])
    expect(lanListenerAddresses('192.168.1.50', deps)).toEqual([])
  })
})
