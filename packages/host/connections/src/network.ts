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
 * PowerShell `Get-NetRoute ... -ExpandProperty InterfaceAlias` prints the
 * interface alias on one line (matches a `networkInterfaces()` key). The
 * `netsh interface ipv4 show route` fallback prints a table whose default row
 * is `0.0.0.0 0.0.0.0 <gateway> <local-interface-ip> <metric>`; its interface
 * column is the local IP, resolved against `networkInterfaces()` later.
 * @param text - captured stdout of either probe.
 * @returns the alias or local address, or undefined when no default route is present.
 */
export function parseWindowsDefaultRouteInterface(text: string): string | undefined {
  const lines = text.split(/\r?\n/u).map(line => line.trim()).filter(line => line !== '')
  for (const line of lines) {
    const columns = line.split(/\s+/u)
    if (columns[0] !== '0.0.0.0' || columns[1] !== '0.0.0.0' || columns.length < 5) continue
    // netsh route table: destination, mask, gateway, interface, metric.
    const iface = columns[3]
    if (iface !== undefined && iface !== '' && iface !== 'On-link') return iface.replace(/^["']|["']$/gu, '')
  }
  for (const line of lines) {
    // A PowerShell alias line (interface names may contain spaces/parens).
    if (/^(?:Network Destination|Active Routes|IPv4 Route Table|=+$)/iu.test(line)) continue
    if (/^0\.0\.0\.0\s/u.test(line)) continue
    return line.replace(/^["']|["']$/gu, '')
  }
  return undefined
}

/** Read the Windows default-route interface via PowerShell, then netsh. */
function defaultWin32Interface(): string | undefined {
  const powershell = spawnSync(
    'powershell.exe',
    [
      '-NoLogo', '-NoProfile', '-NonInteractive', '-Command',
      "Get-NetRoute -AddressFamily IPv4 -DestinationPrefix '0.0.0.0/0' | Sort-Object RouteMetric, InterfaceMetric | Select-Object -First 1 -ExpandProperty InterfaceAlias",
    ],
    { encoding: 'utf8', timeout: 3000, windowsHide: true },
  )
  if (powershell.status === 0 && typeof powershell.stdout === 'string') {
    const alias = parseWindowsDefaultRouteInterface(powershell.stdout)
    if (alias !== undefined) return alias
  }
  const netsh = spawnSync('netsh', ['interface', 'ipv4', 'show', 'route'], {
    encoding: 'utf8', timeout: 3000, windowsHide: true,
  })
  if (netsh.status === 0 && typeof netsh.stdout === 'string') {
    return parseWindowsDefaultRouteInterface(netsh.stdout)
  }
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
        ? (deps.win32DefaultInterface ?? defaultWin32Interface)()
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
