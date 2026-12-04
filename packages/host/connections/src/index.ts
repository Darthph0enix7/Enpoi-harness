/**
 * `connections` — the Host seam behind the Connections settings page and the
 * remote switch. It owns:
 *
 * - the boot-time LAN listener list (`extraListeners`) the Web server row reads
 *   so `listeners` stays a set of concrete addresses;
 * - the trusted authorities for that LAN address;
 * - `connections.status()` / `connections.setRemote()` over Typert Remote;
 * - a 30-second Tailscale probe, an on-demand read, and the
 *   `connections/status-changed` event.
 *
 * The setting itself is this plugin's profile entry config
 * (`connections.remote.enabled`), so `dsh update` never rewrites a unit flag
 * and a managed restart re-reads it at boot.
 * @module @deepseek-ai/dsh-host-connections
 */

import { spawn } from 'node:child_process'
import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type {} from '@deepseek-ai/dsh-host-webserver'
import type {} from '@deepseek-ai/dsh-settings'
import { probeTailscale, type TailscaleProbeRecord } from '@deepseek-ai/dsh-tailscale-probe'
import {
  Remote,
  TypertRemoteService,
} from '@deepseek-ai/dsh-typert-protocol'
import type {
  ConnectionsAddress,
  ConnectionsListener,
  ConnectionsStatus,
  ConnectionsTailscale,
} from '@deepseek-ai/dsh-connections-contract/types'
import { detectLanAddresses, lanListenerAddresses, type LanAddressDeps } from './network.ts'

/** Event emitted whenever the status record changes. */
export const CONNECTIONS_STATUS_CHANGED = 'connections/status-changed' as const

export { detectLanAddresses, lanListenerAddresses } from './network.ts'
export type { LanAddressDeps, LanAddresses } from './network.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Boot helpers and the Remote namespace owner for Connections. */
    connections: ConnectionsService
  }
  interface Events {
    /**
     * The Connections status changed (remote switch, listeners, or Tailscale).
     * @param status - the current record.
     * @mode emit
     */
    'connections/status-changed'(status: ConnectionsStatus): void
  }
}

/** Probe cadence while the Host is running. */
export const PROBE_INTERVAL_MS = 30_000

/** Injected seams for tests; production uses the defaults. */
export interface ConnectionsInternals {
  /** Read the OS interfaces / default route. */
  lan?: LanAddressDeps
  /** The Tailscale probe used instead of the real CLI. */
  probe?: (webPort: number | undefined) => Promise<TailscaleProbeRecord>
  /** Spawn the managed restart; resolves once the detached call is handed off. */
  restart?: () => Promise<void>
}

/** Config: the persisted remote switch, exposed as `connections.remote.enabled`. */
export interface Config {
  /** The remote-access switch; persisted per install as `connections.remote.enabled`. */
  readonly remote: {
    /** Whether the Host additionally listens on the default-route LAN address. Default false. */
    readonly enabled: boolean
  }
}

/** Host service backing the `connections` Remote namespace and boot helpers. */
export class ConnectionsService extends TypertRemoteService {
  static Config = z.object({
    remote: z.object({
      // Volatile: `setRemote` edits this through the settings service and the
      // Host restarts for the listener change, so no remount is implied.
      enabled: z.boolean().default(false).volatile(),
    }).default({ enabled: false } as never),
  })

  private cached: { record: TailscaleProbeRecord; at: number } | undefined
  private lastStatus: ConnectionsStatus | undefined
  private restarting = false
  private readonly internals: ConnectionsInternals

  /**
   * @param ctx - Host context; `webServer` is resolved lazily so boot rows can
   *   inject this service before the server exists.
   * @param config - the persisted switch.
   * @param internals - test seams.
   */
  constructor(ctx: Context, private config: Config, internals: ConnectionsInternals = {}) {
    super(ctx, 'connections', { namespace: 'connections' })
    this.internals = internals
    ctx.effect(() => {
      const timer = setInterval(() => { void this.refresh() }, PROBE_INTERVAL_MS)
      timer.unref?.()
      return () => clearInterval(timer)
    }, 'connections: tailscale probe')
    ctx.on('settings/document-updated', (ns: string) => {
      if (ns !== 'connections') return
      void this.refresh()
    })
    // `dsh web`, the installer summary, and every entry-url consumer print this
    // list. LAN entries stay `open: false`: a launcher must keep opening the
    // loopback URL, never a plain-HTTP LAN URL on the wrong interface.
    ctx.inject(['webServer'], (webCtx) => {
      webCtx.on('webserver/entry-url', (base, entries) => {
        if (!this.isRemoteEnabled()) return
        let port: number
        try { port = new URL(base).port === '' ? (new URL(base).protocol === 'https:' ? 443 : 80) : Number(new URL(base).port) } catch { return }
        const lan = detectLanAddresses(this.internals.lan)
        for (const ip of [...lan.ipv4, ...lan.ipv6]) {
          const host = ip.includes(':') ? `[${ip}]` : ip
          entries.push({ label: `dsh web (LAN ${host})`, url: `${this.protocol()}://${host}:${String(port)}`, open: false })
        }
      })
    })
  }

  /**
   * Whether the persisted remote switch is on.
   * @returns true when `connections.remote.enabled` is set.
   */
  isRemoteEnabled(): boolean {
    return this.config.remote?.enabled === true
  }

  /**
   * Additional concrete listener addresses for the Web server row. Empty when
   * the switch is off; IPv4 first, IPv6 optional.
   * @param primary - the configured primary bind address.
   * @returns additional concrete listener literals, empty when the switch is off.
   */
  extraListeners(primary: string): string[] {
    if (!this.isRemoteEnabled()) return []
    return lanListenerAddresses(primary, this.internals.lan)
  }

  /**
   * Extra Host authorities the connection fence accepts for the LAN listeners.
   * Each address is admitted both bare and with the Web port.
   * @param port - the Web port.
   * @returns extra authorities to admit beside the loopback bind address.
   */
  trustedAuthorities(port: number): string[] {
    if (!this.isRemoteEnabled()) return []
    const { ipv4, ipv6 } = detectLanAddresses(this.internals.lan)
    const authorities: string[] = []
    for (const ip of [...ipv4, ...ipv6]) {
      const host = ip.includes(':') ? `[${ip}]` : ip
      authorities.push(host, `${host}:${String(port)}`)
    }
    return authorities
  }

  /**
   * Read the live status. A Tailscale read older than ten seconds is refreshed
   * first; the periodic probe keeps the cache warm otherwise.
   * @returns the current Connections record.
   */
  @Remote
  async status(): Promise<ConnectionsStatus> {
    await this.refresh()
    return this.buildStatus()
  }

  /**
   * Persist `connections.remote.enabled`, then request the managed restart the
   * listener needs.
   * @param enabled - the desired remote switch.
   * @returns the state before the restart; `restarting` is true until it matches.
   */
  @Remote
  async setRemote(enabled: boolean): Promise<ConnectionsStatus> {
    const settings = this.ctx.get('settings')
    if (settings !== undefined) {
      const view = settings.describeNamespace('connections')
      if (view !== undefined) {
        await settings.mutate('connections', [{ op: 'set', path: ['remote', 'enabled'], value: enabled }], view.revision)
      } else {
        await settings.mutate('connections', [{ op: 'set', path: ['remote', 'enabled'], value: enabled }])
      }
    }
    this.restarting = true
    await (this.internals.restart ?? (() => this.restartHost()))()
    return this.buildStatus()
  }

  /** Re-probe Tailscale and emit the change when the status differs. */
  async refresh(): Promise<void> {
    const webPort = this.webPort()
    let record: TailscaleProbeRecord
    try {
      record = await (this.internals.probe ?? (port => probeTailscale(port === undefined ? {} : { webPort: port })))(webPort)
    } catch {
      record = { installed: false, running: false, loggedIn: false, ips: [], served: false }
    }
    this.cached = { record, at: Date.now() }
    const status = this.buildStatus()
    if (this.lastStatus === undefined || JSON.stringify(status) !== JSON.stringify(this.lastStatus)) {
      this.lastStatus = status
      this.ctx.emit(CONNECTIONS_STATUS_CHANGED, status)
    }
  }

  private webPort(): number | undefined {
    return this.ctx.get('webServer')?.port
  }

  private protocol(): 'http' | 'https' {
    return this.ctx.get('webServer')?.protocol === 'https:' ? 'https' : 'http'
  }

  private buildStatus(): ConnectionsStatus {
    const server = this.ctx.get('webServer')
    const port = server?.port
    const protocol = this.protocol()
    const hosts = server?.listenerAddresses ?? (() => {
      const primary = '127.0.0.1'
      return [...new Set([primary, ...this.extraListeners(primary)])]
    })()
    const lan = detectLanAddresses(this.internals.lan)
    const listeners: ConnectionsListener[] = []
    if (port !== undefined) {
      for (const host of hosts) {
        const kind = host === '127.0.0.1' || host === '::1' || host.startsWith('127.') ? 'loopback'
          : lan.ipv4.includes(host) || lan.ipv6.includes(host) ? 'lan' : 'custom'
        listeners.push({ host, port, protocol, kind, url: `${protocol}://${urlHost(host)}:${String(port)}` })
      }
    }
    const tailscale = this.tailscaleRecord()
    const addresses = this.advertisedAddresses(listeners, lan, tailscale)
    const applied = listeners.some(listener => listener.kind === 'lan')
    const enabled = this.isRemoteEnabled()
    const status: ConnectionsStatus = {
      remote: {
        enabled,
        applied,
        restartRequired: enabled !== applied,
        restarting: this.restarting && enabled !== applied,
      },
      listeners,
      lan: { addresses: [...lan.ipv4, ...lan.ipv6] },
      tailscale,
      addresses,
      ...enabled && tailscale.served !== true ? { warning: 'lan-plain-http' as const } : {},
      updatedAt: this.cached?.at ?? Date.now(),
    }
    return status
  }

  private tailscaleRecord(): ConnectionsTailscale {
    const record = this.cached?.record ?? { installed: false, running: false, loggedIn: false, ips: [], served: false }
    return {
      installed: record.installed,
      running: record.running,
      loggedIn: record.loggedIn,
      ...record.dnsName === undefined ? {} : { dnsName: record.dnsName },
      ips: [...record.ips],
      served: record.served,
      ...record.url === undefined ? {} : { url: record.url },
      ...record.target === undefined ? {} : { target: record.target },
      ...record.httpsPort === undefined ? {} : { httpsPort: record.httpsPort },
      ...record.reachable === undefined ? {} : { reachable: record.reachable },
    }
  }

  /** Conditional loginUrl spread; keeps exactOptionalPropertyTypes happy. */
  private loginOf(base: string): { loginUrl?: string } {
    const url = this.loginUrl(base)
    return url === undefined ? {} : { loginUrl: url }
  }

  private advertisedAddresses(
    listeners: readonly ConnectionsListener[],
    lan: { ipv4: readonly string[]; ipv6: readonly string[] },
    tailscale: ConnectionsTailscale,
  ): ConnectionsAddress[] {
    const rows: ConnectionsAddress[] = []
    const add = (row: Omit<ConnectionsAddress, 'rank'>): void => {
      if (rows.some(existing => existing.url === row.url)) return
      rows.push({ ...row, rank: rows.length })
    }
    const port = this.webPort()
    const protocol = this.protocol()
    if (tailscale.served && tailscale.url !== undefined) {
      add({
        kind: 'tailnet-dns',
        label: 'Tailscale MagicDNS',
        host: new URL(tailscale.url).hostname,
        port: Number(new URL(tailscale.url).port || (protocol === 'https' ? 443 : 80)),
        url: tailscale.url,
        reachable: tailscale.reachable !== false,
        ...this.loginOf(tailscale.url),
      })
    }
    if (tailscale.served && port !== undefined) {
      for (const ip of tailscale.ips) {
        const url = `https://${urlHost(ip)}:${String(tailscale.httpsPort ?? port)}`
        add({
          kind: 'tailnet-ip',
          label: 'Tailscale IP',
          host: ip,
          port: tailscale.httpsPort ?? port,
          url,
          reachable: tailscale.reachable !== false,
          ...this.loginOf(url),
        })
      }
    }
    for (const listener of listeners.filter(entry => entry.kind === 'lan')) {
      add({
        kind: 'lan',
        label: 'LAN',
        host: listener.host,
        port: listener.port,
        url: listener.url,
        reachable: true,
        ...this.loginOf(listener.url),
      })
    }
    // When the switch is on but the restart has not happened, advertise the
    // addresses the next boot will bind so the page is not blank.
    if (this.isRemoteEnabled()) {
      for (const ip of [...lan.ipv4, ...lan.ipv6]) {
        if (port === undefined) break
        const url = `${protocol}://${urlHost(ip)}:${String(port)}`
        add({
          kind: 'lan',
          label: 'LAN',
          host: ip,
          port,
          url,
          reachable: false,
          ...this.loginOf(url),
        })
      }
    }
    for (const listener of listeners.filter(entry => entry.kind === 'loopback')) {
      add({
        kind: 'loopback',
        label: 'This device',
        host: listener.host,
        port: listener.port,
        url: listener.url,
        reachable: true,
        ...this.loginOf(listener.url),
      })
    }
    return rows
  }

  /** Ask the auth provider for a tokenized entry URL for one authority. */
  private loginUrl(base: string): string | undefined {
    const server = this.ctx.get('webServer')
    if (server === undefined) return undefined
    const entries: { label: string; url: string; open: boolean }[] = []
    try {
      this.ctx.emit(server, 'webserver/entry-url', base, entries)
    } catch {
      return undefined
    }
    const root = new URL(base)
    return entries.find((entry) => {
      const url = new URL(entry.url)
      return url.origin === root.origin && url.searchParams.getAll('token').length === 1 && Boolean(url.searchParams.get('token'))
    })?.url
  }

  /** Detached managed restart; the caller returns before the process drops. */
  private async restartHost(): Promise<void> {
    const bin = process.argv[1]
    if (bin === undefined) return
    await new Promise<void>((resolve) => {
      try {
        const child = spawn(process.execPath, [bin, 'restart', '--now'], {
          detached: true,
          stdio: 'ignore',
          env: process.env,
        })
        child.unref()
      } catch {
        // Non-managed installs keep `restartRequired` set; the UI says so.
      }
      resolve()
    })
  }
}

/** URL host form: bracket IPv6 literals. */
function urlHost(host: string): string {
  return host.includes(':') && !host.startsWith('[') ? `[${host}]` : host
}

export default ConnectionsService
