/**
 * Concrete LAN address discovery for the Connections remote switch.
 *
 * The plan asks for "the LAN address of the default-route interface", IPv4
 * first and IPv6 optional. The Web bind must stay concrete (a wildcard is
 * rejected), so this module never returns `0.0.0.0` or `::`: it returns the
 * address literals of the interface that carries the default route, falling
 * back to any non-loopback, non-link-local address.
 *
 * The synchronous form is what boot-time config expressions can call. The
 * asynchronous form is not used; keeping one synchronous projection avoids a
 * loader expression awaiting a probe.
 * @module @deepseek-ai/dsh-host-connections/network
 */

import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { networkInterfaces, type NetworkInterfaceInfo } from 'node:os'

/** One family's concrete address set, in preference order. */
export interface LanAddresses {
  readonly ipv4: readonly string[]
  readonly ipv6: readonly string[]
}

/** Injectable seams for tests. */
export interface LanAddressDeps {
  platform?: NodeJS.Platform
  interfaces?: () => NodeJS.Dict<NetworkInterfaceInfo[]>
  /** Resolve the default-route interface name on Linux. */
  linuxDefaultInterface?: () => string | undefined
  /** Resolve the default-route interface name on macOS. */
  darwinDefaultInterface?: () => string | undefined
  /** Resolve the default-route interface alias or local address on Windows. */
  win32DefaultInterface?: () => string | undefined
  /** Run one Windows route probe; returns stdout, or undefined when the probe failed. */
  win32Run?: (command: string, args: readonly string[]) => string | undefined
}

/** Reject loopback, link-local, unspecified, and multicast addresses. */
function usable(entry: NetworkInterfaceInfo): boolean {
  if (entry.internal) return false
  const address = entry.address
  if (entry.family === 'IPv4') {
    if (address.startsWith('127.')) return false
    if (address.startsWith('169.254.')) return false
    if (address === '0.0.0.0') return false
    return true
  }
  if (entry.family === 'IPv6') {
    const lower = address.toLowerCase()
    if (lower === '::1' || lower === '::') return false
    if (lower.startsWith('fe80:') || lower.startsWith('fc') || lower.startsWith('fd')) return false
    return true
  }
  return false
}

/** Read the Linux default-route interface from `/proc/net/route`. */
function defaultLinuxInterface(): string | undefined {
  try {
    const text = readFileSync('/proc/net/route', 'utf8')
    const lines = text.trim().split('\n').slice(1)
    for (const line of lines) {
      const columns = line.trim().split(/\s+/u)
      const iface = columns[0]
      const destination = columns[1]
      const flags = columns[3]
      if (iface === undefined || destination === undefined) continue
      // Destination 00000000 = default; RTF_UP (0x0001) + RTF_GATEWAY (0x0002).
      if (destination === '00000000' && flags !== undefined && (Number.parseInt(flags, 16) & 0x3) === 0x3) return iface
    }
  } catch {
    return undefined
  }
  return undefined
}

/** Read the macOS default-route interface from `route -n get default`. */
function defaultDarwinInterface(): string | undefined {
  const result = spawnSync('route', ['-n', 'get', 'default'], { encoding: 'utf8', timeout: 3000 })
  if (result.status !== 0) return undefined
  const match = /^\s*interface:\s*(\S+)$/mu.exec(result.stdout)
  return match?.[1]
}

/**
 * Parse the default-route interface from Windows route probes.
 *
 * Accepts:
 * 1. PowerShell `Get-NetRoute ... -ExpandProperty InterfaceAlias` (one alias line).
 * 2. `netsh interface ipv4 show route` (`Publish Type Met Prefix Idx Gateway/Interface Name`,
 *    where the default row has prefix `0.0.0.0/0` and columns 5+ carry the interface name).
 * 3. `route print -4` (`0.0.0.0 0.0.0.0 <gateway> <local-interface-ip> <metric>`).
 * @param text - captured stdout of any of those probes.
 * @returns the alias or local address, or undefined when no default route is present.
 */
export function parseWindowsDefaultRouteInterface(text: string): string | undefined {
  const lines = text.split(/\r?\n/u).map(line => line.trim()).filter(line => line !== '')
  for (const line of lines) {
    const columns = line.split(/\s+/u)
    // `route print -4`: destination, mask, gateway, interface IP, metric.
    if (columns[0] === '0.0.0.0' && columns[1] === '0.0.0.0' && columns.length >= 5) {
      const iface = columns[3]
      if (iface !== undefined && iface !== '' && iface !== 'On-link') return iface.replace(/^["']|["']$/gu, '')
    }
    // `netsh interface ipv4 show route`: Publish Type Met Prefix Idx Gateway/Interface Name.
    if (columns[3] === '0.0.0.0/0' && columns.length >= 6) {
      const tail = columns.slice(5).join(' ').replace(/^["']|["']$/gu, '')
      if (tail !== '' && !/^(?:\d{1,3}\.){3}\d{1,3}$/u.test(tail)) return tail
    }
  }
  const headerRe = new RegExp(
    '^(?:Network Destination|Active Routes|IPv4 Route Table|Publish\\s+Type\\s+Met|'
    + 'Persistent Routes|Interface List|None$|[-=\\s]+$)',
    'iu',
  )
  for (const line of lines) {
    if (headerRe.test(line)) continue
    if (/^0\.0\.0\.0\s/u.test(line)) continue
    if (/^(?:Yes|No|Manual|System)\s/iu.test(line) && /\s0\.0\.0\.0\/0\s/u.test(line)) continue
    if (/^(?:Yes|No|Manual|System)\s+(?:Manual|System|Other|NetMgmt|Rip|Ospf|Bgp)\s+\d+\s/iu.test(line)) continue
    return line.replace(/^["']|["']$/gu, '')
  }
  return undefined
}

/** Run one Windows route probe without a shell; a failed probe reads as undefined. */
function runWindowsProbe(command: string, args: readonly string[]): string | undefined {
  const result = spawnSync(command, [...args], { encoding: 'utf8', timeout: 3000, windowsHide: true })
  return result.status === 0 && typeof result.stdout === 'string' ? result.stdout : undefined
}

/**
 * Read the Windows default-route interface via `route print -4`, then netsh.
 * Both are native Windows commands: no PowerShell process is started, so no
 * PowerShell startup-profile cache is written into the PC user's folders.
 */
function defaultWin32Interface(deps: LanAddressDeps = {}): string | undefined {
  const run = deps.win32Run ?? runWindowsProbe
  const route = run('route', ['print', '-4'])
  if (route !== undefined) {
    const alias = parseWindowsDefaultRouteInterface(route)
    if (alias !== undefined) return alias
  }
  const netsh = run('netsh', ['interface', 'ipv4', 'show', 'route'])
  if (netsh !== undefined) return parseWindowsDefaultRouteInterface(netsh)
  return undefined
}

/** Resolve a probed interface alias or local address to a `networkInterfaces()` key. */
function resolveInterfaceName(interfaces: NodeJS.Dict<NetworkInterfaceInfo[]>, candidate: string): string | undefined {
  if (interfaces[candidate] !== undefined) return candidate
  const lower = candidate.toLowerCase()
  for (const [name, entries] of Object.entries(interfaces)) {
    if (name.toLowerCase() === lower) return name
    if ((entries ?? []).some(entry => entry.address.toLowerCase() === lower)) return name
  }
  return undefined
}

/**
 * Concrete LAN addresses, default-route interface first.
 * @param deps - platform and seam overrides for tests.
 * @returns IPv4 and IPv6 address literals; both arrays may be empty.
 */
export function detectLanAddresses(deps: LanAddressDeps = {}): LanAddresses {
  const platform = deps.platform ?? process.platform
  const interfaces = (deps.interfaces ?? networkInterfaces)()
  const rawPreferred = platform === 'linux'
    ? (deps.linuxDefaultInterface ?? defaultLinuxInterface)()
    : platform === 'darwin'
      ? (deps.darwinDefaultInterface ?? defaultDarwinInterface)()
      : platform === 'win32'
        ? (deps.win32DefaultInterface ?? (() => defaultWin32Interface(deps)))()
        : undefined
  const preferred = rawPreferred === undefined ? undefined : resolveInterfaceName(interfaces, rawPreferred)
  const ipv4: string[] = []
  const ipv6: string[] = []
  const collect = (entries: NetworkInterfaceInfo[] | undefined): void => {
    for (const entry of entries ?? []) {
      if (!usable(entry)) continue
      const target = entry.family === 'IPv4' ? ipv4 : ipv6
      if (!target.includes(entry.address)) target.push(entry.address)
    }
  }
  if (preferred !== undefined && interfaces[preferred] !== undefined) {
    collect(interfaces[preferred])
    // The default-route interface is the plan's LAN address. Do not bind
    // every Docker/VPN bridge on the machine: only this interface's literals.
    if (ipv4.length > 0 || ipv6.length > 0) return { ipv4, ipv6 }
  }
  for (const entries of Object.values(interfaces)) collect(entries ?? undefined)
  return { ipv4, ipv6 }
}

/**
 * The extra listener addresses a remote-enabled Host binds beside loopback.
 * IPv4 comes first; IPv6 is included when the platform has a usable global
 * address. A primary that is already non-loopback (an operator pinned a LAN
 * bind) contributes nothing extra.
 * @param primary - the configured primary bind address.
 * @param deps - platform and seam overrides for tests.
 * @returns additional concrete listener literals, deduplicated.
 */
export function lanListenerAddresses(primary: string, deps: LanAddressDeps = {}): string[] {
  const loopback = primary === '127.0.0.1' || primary === '::1' || primary.startsWith('127.')
  if (!loopback) return []
  const found = detectLanAddresses(deps)
  const all = [...found.ipv4, ...found.ipv6]
  return [...new Set(all.filter(address => address !== primary))]
}
