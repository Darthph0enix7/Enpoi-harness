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

import { execFile, spawn } from 'node:child_process'
import { chmodSync, existsSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { isIP } from 'node:net'
import { dirname, join } from 'node:path'
import type { Context, Volatile } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type {} from '@deepseek-ai/dsh-host-webserver'
import type {} from '@deepseek-ai/dsh-settings'
import {
  isTailscalePermissionError,
  locateTailscale,
  probeTailscale,
  TAILSCALE_PERMISSION_MESSAGE,
  tailnetUrl,
  targetsHarness,
  type TailscaleProbeRecord,
} from '@deepseek-ai/dsh-tailscale-probe'
import {
  Remote,
  RemoteError,
  TypertRemoteService,
} from '@deepseek-ai/dsh-typert-protocol'
import type {
  ConnectionsAddress,
  ConnectionsListener,
  ConnectionsStatus,
  ConnectionsSyncCategory,
  ConnectionsSyncConflict,
  ConnectionsSyncLog,
  ConnectionsSyncMode,
  ConnectionsSyncPending,
  ConnectionsSyncPin,
  ConnectionsSyncStatus,
  ConnectionsSyncRunReport,
  ConnectionsSyncSetupResult,
  ConnectionsSyncSetupStrategy,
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
    /**
     * The trusted authorities for the LAN listeners changed (address change or
     * remote switch). Consumers that fence requests should read the new list.
     * @param change - the Web port and its current authorities.
     * @mode emit
     */
    'connections/authorities-changed'(change: { port: number; authorities: readonly string[] }): void
  }
}

/** Probe cadence while the Host is running. */
export /** A status read reuses a probe younger than this. */
const STATUS_FRESH_MS = 10_000
const PROBE_INTERVAL_MS = 30_000

/** One bounded Tailscale command result. */
export interface TailscaleRunResult {
  readonly ok: boolean
  readonly stdout?: string
  readonly stderr?: string
  readonly error?: string
}

/** The install-state fields this service reads for the Tailscale preference. */
export interface TailnetInstallState {
  readonly tailnet?: {
    readonly enabled?: boolean
    readonly auto?: boolean
    readonly httpsPort?: number
    readonly url?: string
  }
}

/** Structural view of the Web server's dynamic listener seam. */
interface WebServerLike {
  readonly host?: string
  readonly port?: number
  readonly protocol?: 'http:' | 'https:'
  readonly listenerAddresses?: readonly string[]
  readonly listenerErrors?: readonly { host: string; error: string }[]
  setExtraListeners?: (hosts: readonly string[]) => Promise<void>
}

/** Injected seams for tests; production uses the defaults. */
export interface ConnectionsInternals {
  /** Read the OS interfaces / default route. */
  lan?: LanAddressDeps
  /** The Tailscale probe used instead of the real CLI. */
  probe?: (webPort: number | undefined) => Promise<TailscaleProbeRecord>
  /** Spawn the managed restart; resolves once the detached call is handed off. */
  restart?: () => Promise<void>
  /** Run one bounded Tailscale command (non-blocking). */
  runTailscale?: (command: string, args: readonly string[]) => Promise<TailscaleRunResult>
  /** Locate the Tailscale binary when the probe record does not carry it. */
  locateTailscale?: () => string | undefined
  /** Read the managed install state (Tailscale exposure preference). */
  readInstallState?: () => TailnetInstallState | undefined
  /** Persist the tailnet record after a successful automatic serve claim. */
  writeInstallState?: (tailnet: Record<string, unknown>) => void
  /** Clock for listener debounce tests. */
  now?: () => number
  /** Log one clear message; defaults to the Host logger. */
  log?: (message: string) => void
  /** Environment for DSH_NO_TAILNET / DSH_TAILNET_PORT. */
  env?: NodeJS.ProcessEnv
  /** Listener removal grace period in milliseconds. @default 60000 */
  listenerGraceMs?: number
}

/** Config: the persisted remote switch, exposed as `connections.remote.enabled`. */
export interface Config {
  /** The remote-access switch; persisted per install as `connections.remote.enabled`. */
  readonly remote: {
    /**
     * Whether device-to-device remote access is enabled. Default false.
     *
     * This is a Schemastery `volatile()` field, so the resolved value is the
     * live `Volatile<boolean>` wrapper, not a plain boolean. Typing it as a
     * plain `boolean` was the type lie that let `=== true` compile and silently
     * read off on every boot (the live 2.4 bug). Accept both so a hand-built
     * test config still type-checks; read it through {@link unwrapVolatile}.
     */
    readonly enabled: Volatile<boolean> | boolean
  }
}

/**
 * Unwrap a Schemastery `volatile()` wrapper to its live value. A plain value
 * passes through unchanged, so this also accepts a hand-built config.
 * @param value - a volatile wrapper or a plain value.
 * @returns the live value.
 */
export function unwrapVolatile<T>(value: T | Volatile<T>): T {
  if (value !== null && typeof value === 'object' && typeof (value as { get?: unknown }).get === 'function') {
    return (value as { get: () => T }).get()
  }
  return value as T
}

/** Host service backing the `connections` Remote namespace and boot helpers. */
export class ConnectionsService extends TypertRemoteService {
  static Config = z.object({
    remote: z.object({
      // Volatile: `setRemote` edits this through the settings service and the
      // Host restarts for the listener change, so no remount is implied.
      enabled: z.boolean().default(false).volatile(),
    }).default({ enabled: false }),
  })

  private cached: { record: TailscaleProbeRecord; at: number } | undefined
  private lastStatus: ConnectionsStatus | undefined
  private restarting = false
  private readonly internals: ConnectionsInternals
  /** Desired extra listeners from the last reconcile, and when that set changed. */
  private desiredListeners: string[] = []
  private desiredSince = 0
  /** Live trusted-authority arrays per Web port, mutated in place on change. */
  private readonly authorityCache = new Map<number, string[]>()
  /** Tailscale state signature of the last automatic serve attempt. */
  private lastServeAttemptKey: string | undefined
  private lastServeAttemptAt = 0
  /** One clear message for the last automatic serve failure or conflict. */
  private serveError: string | undefined
  /** Background Tailscale serve task; never awaited by refresh or status. */
  private serveTask: Promise<void> | undefined
  private pendingServeRecord: TailscaleProbeRecord | undefined
  /**
   * Resolved `connections.remote.enabled` from the settings document, memoized.
   *
   * `SettingsForms.describeNamespace()` projects the whole settings document the
   * first time a generation is read; during boot the Web server asks for the
   * trusted authorities (and therefore this switch) on every composition step,
   * while plugin entries are still mounting and invalidating that projection.
   * That turned one cheap boolean into a full-document clone per call and
   * starved the event loop for minutes (the 2.6 boot regression). The document
   * value only changes when the `connections` namespace revision changes, so
   * cache the resolved boolean and drop it on that event.
   */
  private persistedRemote: boolean | undefined
  private persistedRemoteResolved = false
  private persistedRemoteReading = false
  /** Revision of the `connections` descriptor the cached value came from. */
  private persistedRemoteRevision: number | undefined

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
      timer.unref()
      return () => { clearInterval(timer) }
    }, 'connections: tailscale probe')
    ctx.on('settings/document-updated', (ns: string, revision: number) => {
      if (ns !== 'connections') return
      // Compare revisions: the first projection emits this event for the entry
      // it just read, and only a changed revision should force a re-read.
      if (revision !== this.persistedRemoteRevision) {
        this.persistedRemoteResolved = false
        this.persistedRemoteRevision = undefined
      }
      void this.refresh()
    })
    // `setRemote` updates the memoized value itself; a full profile reload can
    // still change `connections.remote.enabled` out from under us, so drop the
    // cache there too.
    ;(ctx.on as unknown as (event: string, listener: () => void) => void).call(
      ctx, 'app-boot/config-reload', () => {
        this.persistedRemoteResolved = false
        this.persistedRemoteRevision = undefined
      },
    )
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
    // Boot order matters: the profile row seeds `remote.enabled: false` in this
    // plugin's config, while the operator's real choice lives in the settings
    // document. The Web server asks for extra listeners during composition,
    // before that document was historically read, so a switched-on Host came
    // up `enabled:true, applied:false, restartRequired:true` and never bound
    // LAN. Prefer the persisted namespace value whenever the settings service
    // is already mounted; fall back to the volatile config.
    const persisted = this.persistedRemoteEnabled()
    if (persisted !== undefined) return persisted
    // `remote.enabled` is a Schemastery `volatile()` field, so the resolved
    // value is a `Volatile<boolean>` wrapper, not the boolean itself. Reading
    // it with `=== true` silently reported off on every boot (the live 2.4
    // bug). Unwrap the wrapper, accepting a plain boolean too.
    return unwrapVolatile(this.config.remote.enabled)
  }

  /** The `connections.remote.enabled` value from the live settings document, if mounted. */
  private persistedRemoteEnabled(): boolean | undefined {
    if (this.persistedRemoteResolved) return this.persistedRemote
    // Re-entrancy guard: describing the namespace interpolates config that
    // asks for trusted authorities, which asks this again. Without the guard
    // every read recursed into another full settings describe.
    if (this.persistedRemoteReading) return undefined
    const settings = this.ctx.get('settings')
    if (settings === undefined) return undefined
    this.persistedRemoteReading = true
    try {
      const view = settings.describeNamespace('connections')
      // The entry is not composed yet: leave the cache cold so a later call can
      // read the document once it exists.
      if (view === undefined) return undefined
      const enabled = (view.value as { remote?: { enabled?: unknown } } | undefined)?.remote?.enabled
      const resolved = typeof enabled === 'boolean' ? enabled : undefined
      // Cache "not set" too: a Host whose document never stored the switch
      // (every fresh/upgraded install) re-described the whole namespace on
      // each status/heartbeat/auth check — a pinned CPU and a hung UI.
      this.persistedRemote = resolved
      this.persistedRemoteResolved = true
      this.persistedRemoteRevision = view.revision
      return resolved
    } catch {
      return undefined
    } finally {
      this.persistedRemoteReading = false
    }
  }

  /**
   * Additional concrete listener addresses for the Web server row. Empty when
   * the switch is off; IPv4 first, IPv6 optional.
   * @param primary - the configured primary bind address.
   * @returns additional concrete listener literals, empty when the switch is off.
   */
  extraListeners(primary: string): string[] {
    if (!this.isRemoteEnabled()) return []
    return lanListenerAddresses(primary, this.internals.lan).filter(host => !isWildcardLiteral(host))
  }

  /**
   * Extra Host authorities the connection fence accepts for the LAN listeners.
   * Each address is admitted both bare and with the Web port.
   * @param port - the Web port.
   * @returns extra authorities to admit beside the loopback bind address.
   */
  trustedAuthorities(port: number): string[] {
    if (!this.isRemoteEnabled()) {
      this.setAuthorities(port, [])
      return this.authorityCache.get(port) ?? []
    }
    const { ipv4, ipv6 } = detectLanAddresses(this.internals.lan)
    const server = this.ctx.get('webServer') as WebServerLike | undefined
    const primary = server?.host ?? '127.0.0.1'
    const bound = (server?.listenerAddresses ?? []).filter(host => host !== primary)
    const hosts = [...new Set([...ipv4, ...ipv6, ...bound])].filter(host => !isWildcardLiteral(host))
    const authorities: string[] = []
    for (const ip of hosts) {
      const host = ip.includes(':') ? `[${ip}]` : ip
      authorities.push(host, `${host}:${String(port)}`)
    }
    this.setAuthorities(port, authorities)
    return this.authorityCache.get(port) ?? authorities
  }

  /** Replace one port's live authority array in place and announce a change. */
  private setAuthorities(port: number, authorities: readonly string[]): void {
    const cached = this.authorityCache.get(port)
    const previous = cached === undefined ? undefined : [...cached]
    if (cached === undefined) this.authorityCache.set(port, [...authorities])
    else cached.splice(0, cached.length, ...authorities)
    if (previous === undefined || previous.join('\n') !== authorities.join('\n')) {
      this.ctx.emit('connections/authorities-changed', { port, authorities: [...authorities] })
    }
  }

  /**
   * Read the live status. A Tailscale read older than ten seconds is refreshed
   * first; the periodic probe keeps the cache warm otherwise.
   * @returns the current Connections record.
   */
  @Remote
  async status(): Promise<ConnectionsStatus> {
    // Every Web/TUI/CLI status read used to spawn two `tailscale` processes
    // and re-describe settings. A probe under 10 s old is served as-is; the
    // 30 s timer and setRemote keep it current.
    if (this.cached === undefined || Date.now() - this.cached.at > STATUS_FRESH_MS) await this.refresh()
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
      // `settings/document-updated` will also invalidate this; set it eagerly so
      // the restart decision below reads the value this call just wrote. The
      // revision is unknown here, so a later event forces a fresh read.
      this.persistedRemote = enabled
      this.persistedRemoteResolved = true
      this.persistedRemoteRevision = undefined
    }
    this.persistedRemote = enabled
    this.persistedRemoteResolved = true
    this.persistedRemoteRevision = undefined
    const server = this.ctx.get('webServer') as WebServerLike | undefined
    if (server !== undefined && typeof server.setExtraListeners === 'function') {
      // Dynamic listeners: apply the switch now, without a managed restart.
      this.restarting = false
      await this.reconcileListeners(true)
      return this.buildStatus()
    }
    this.restarting = true
    await (this.internals.restart ?? (() => this.restartHost()))()
    return this.buildStatus()
  }

  /** The peer plugin's sync engine; throws when the peer composition is absent. */
  private syncEngine(): ConnectionsSyncEngineLike {
    const service = this.ctx.get('connectionsService') as { sync?: ConnectionsSyncEngineLike } | undefined
    const engine = service?.sync
    if (engine === undefined) {
      throw new RemoteError('gateway/internal', 'Connections sync is not mounted on this Host.', {})
    }
    return engine
  }

  /**
   * `connections/sync.status`
   * @returns per-pair matrix, pins, and the sync log.
   */
  @Remote('sync.status')
  syncStatus(): ConnectionsSyncStatus { return this.syncEngine().status() }

  /**
   * `connections/sync.setup`
   * @param request - pair, baseline strategy, and optional categories.
   * @returns the new status, setup run state, and whether the peer is pending.
   */
  @Remote('sync.setup')
  async syncSetup(
    request: { pairId: string; strategy: ConnectionsSyncSetupStrategy; categories?: readonly ConnectionsSyncCategory[] },
  ): Promise<ConnectionsSyncSetupResult> {
    return await this.syncEngine().setup(request.pairId, request.strategy, request.categories)
  }

  /**
   * `connections/sync.setMode`
   * @param request - pair, category, and direction.
   * @returns the updated status.
   */
  @Remote('sync.setMode')
  async syncSetMode(
    request: { deviceId: string; category: ConnectionsSyncCategory; mode: ConnectionsSyncMode },
  ): Promise<ConnectionsSyncStatus> {
    await this.syncEngine().setMode(request.deviceId, request.category, request.mode)
    return this.syncEngine().status()
  }

  /**
   * `connections/sync.setModes`
   * @param request - pair and one direction for every category.
   * @returns the updated status.
   */
  @Remote('sync.setModes')
  async syncSetModes(request: { deviceId: string; mode: ConnectionsSyncMode }): Promise<ConnectionsSyncStatus> {
    await this.syncEngine().setModes(request.deviceId, request.mode)
    return this.syncEngine().status()
  }

  /**
   * `connections/sync.setKeys`
   * @param request - pair and the key-transfer toggle.
   * @returns the updated status.
   */
  @Remote('sync.setKeys')
  async syncSetKeys(request: { deviceId: string; enabled: boolean }): Promise<ConnectionsSyncStatus> {
    await this.syncEngine().setKeys(request.deviceId, request.enabled)
    return this.syncEngine().status()
  }

  /**
   * `connections/sync.setGrants`
   * @param request - pair and the standing-grants toggle.
   * @returns the updated status.
   */
  @Remote('sync.setGrants')
  async syncSetGrants(request: { deviceId: string; enabled: boolean }): Promise<ConnectionsSyncStatus> {
    await this.syncEngine().setGrants(request.deviceId, request.enabled)
    return this.syncEngine().status()
  }

  /**
   * `connections/sync.pin`
   * @param request - category and item to pin.
   * @returns the current pins.
   */
  @Remote('sync.pin')
  async syncPin(request: { category: ConnectionsSyncCategory; itemId: string }): Promise<readonly ConnectionsSyncPin[]> {
    await this.syncEngine().pin(request.category, request.itemId)
    return this.syncEngine().listPins()
  }

  /**
   * `connections/sync.unpin`
   * @param request - category and item to unpin.
   * @returns the current pins.
   */
  @Remote('sync.unpin')
  async syncUnpin(request: { category: ConnectionsSyncCategory; itemId: string }): Promise<readonly ConnectionsSyncPin[]> {
    await this.syncEngine().unpin(request.category, request.itemId)
    return this.syncEngine().listPins()
  }

  /**
   * `connections/sync.pins`
   * @returns the current device-local pins.
   */
  @Remote('sync.pins')
  syncPins(): readonly ConnectionsSyncPin[] { return this.syncEngine().listPins() }

  /**
   * `connections/sync.conflicts`
   * @param request - optional pair filter.
   * @returns every open conflict.
   */
  @Remote('sync.conflicts')
  syncConflicts(request?: { deviceId?: string }): readonly ConnectionsSyncConflict[] {
    return this.syncEngine().listConflicts(request?.deviceId)
  }

  /**
   * `connections/sync.resolve`
   * @param request - pair, conflict, and resolution choice.
   * @returns the updated status.
   */
  @Remote('sync.resolve')
  async syncResolve(request: { deviceId: string; id: string; choice: 'mine' | 'theirs' | 'both' }): Promise<ConnectionsSyncStatus> {
    await this.syncEngine().resolveConflict(request.deviceId, request.id, request.choice)
    return this.syncEngine().status()
  }

  /**
   * `connections/sync.undo`
   * @param request - pair, category, and item whose last applied change to undo.
   * @returns the updated status.
   */
  @Remote('sync.undo')
  async syncUndo(
    request: { deviceId: string; category: ConnectionsSyncCategory; itemId: string },
  ): Promise<ConnectionsSyncStatus> {
    await this.syncEngine().undoApplied(request.deviceId, request.category, request.itemId)
    return this.syncEngine().status()
  }

  /**
   * `connections/sync.pending`
   * @param request - optional pair filter.
   * @returns every pending deletion.
   */
  @Remote('sync.pending')
  syncPending(request?: { deviceId?: string }): readonly ConnectionsSyncPending[] {
    return this.syncEngine().listPending(request?.deviceId)
  }

  /**
   * `connections/sync.applyDeletion`
   * @param request - pair and pending deletion to apply.
   * @returns the updated status.
   */
  @Remote('sync.applyDeletion')
  async syncApplyDeletion(request: { deviceId: string; id: string }): Promise<ConnectionsSyncStatus> {
    await this.syncEngine().applyDeletion(request.deviceId, request.id)
    return this.syncEngine().status()
  }

  /**
   * `connections/sync.keepDeletion`
   * @param request - pair and pending deletion to keep.
   * @returns the updated status.
   */
  @Remote('sync.keepDeletion')
  async syncKeepDeletion(request: { deviceId: string; id: string }): Promise<ConnectionsSyncStatus> {
    await this.syncEngine().keepDeletion(request.deviceId, request.id)
    return this.syncEngine().status()
  }

  /**
   * `connections/sync.setAutoApplyDeletions`
   * @param request - pair and the automatic-deletion toggle.
   * @returns the updated status.
   */
  @Remote('sync.setAutoApplyDeletions')
  async syncSetAutoApplyDeletions(request: { deviceId: string; enabled: boolean }): Promise<ConnectionsSyncStatus> {
    await this.syncEngine().setAutoApplyDeletions(request.deviceId, request.enabled)
    return this.syncEngine().status()
  }

  /**
   * `connections/sync.setAskOnSimultaneousEdits`
   * @param request - pair and the ask-on-simultaneous toggle.
   * @returns the updated status.
   */
  @Remote('sync.setAskOnSimultaneousEdits')
  async syncSetAskOnSimultaneousEdits(request: { deviceId: string; enabled: boolean }): Promise<ConnectionsSyncStatus> {
    await this.syncEngine().setAskOnSimultaneousEdits(request.deviceId, request.enabled)
    return this.syncEngine().status()
  }

  /**
   * `connections/sync.cancel`
   * @param request - optional pair to cancel.
   * @returns the updated status.
   */
  @Remote('sync.cancel')
  syncCancel(request?: { deviceId?: string }): ConnectionsSyncStatus {
    this.syncEngine().cancel(request?.deviceId)
    return this.syncEngine().status()
  }

  /**
   * `connections/sync.pendingFor`
   * @param request - category and item id.
   * @returns pending deletions for that item, for per-page surfacing.
   */
  @Remote('sync.pendingFor')
  syncPendingFor(request: { category: ConnectionsSyncCategory; itemId: string }): readonly ConnectionsSyncPending[] {
    return this.syncEngine().pendingFor(request.category, request.itemId)
  }

  /**
   * `connections/sync.report`
   * @param request - optional pair.
   * @returns the last run report, or null.
   */
  @Remote('sync.report')
  syncReport(request?: { deviceId?: string }): ConnectionsSyncRunReport | null {
    return this.syncEngine().report(request?.deviceId) ?? null
  }

  /**
   * `connections/sync.now`
   * @param request - optional pair to sync.
   * @returns the updated status.
   */
  @Remote('sync.now')
  async syncNow(request?: { deviceId?: string }): Promise<ConnectionsSyncStatus> {
    return await this.syncEngine().syncNow(request?.deviceId)
  }

  /**
   * `connections/sync.log`
   * @returns the bounded sync log.
   */
  @Remote('sync.log')
  syncLog(): readonly ConnectionsSyncLog[] { return this.syncEngine().listLog() }

  /** Re-probe Tailscale and emit the change when the status differs. */
  async refresh(): Promise<void> {
    // Single-flight: concurrent readers share one probe instead of stacking.
    this.refreshing ??= this.refreshOnce().finally(() => { this.refreshing = undefined })
    await this.refreshing
  }

  private refreshing: Promise<void> | undefined

  private async refreshOnce(): Promise<void> {
    const webPort = this.webPort()
    let record: TailscaleProbeRecord
    try {
      record = await (this.internals.probe ?? (port => probeTailscale(port === undefined ? {} : { webPort: port })))(webPort)
    } catch {
      record = { installed: false, running: false, loggedIn: false, ips: [], served: false }
    }
    this.cached = { record, at: Date.now() }
    await this.reconcileListeners()
    this.scheduleServe(record)
    const status = this.buildStatus()
    // Compare without `updatedAt`. Every probe stamps a fresh `updatedAt`, so
    // a JSON diff of the whole record always "changed" and a status-changed
    // subscriber that called `status()` again re-entered the probe until boot
    // wedged. The stable fields are what a subscriber must react to.
    const signature = statusSignature(status)
    if (this.lastStatus === undefined || signature !== statusSignature(this.lastStatus)) {
      this.lastStatus = status
      this.ctx.emit(CONNECTIONS_STATUS_CHANGED, status)
    }
  }

  /** Start the background serve task without blocking refresh or status. */
  private scheduleServe(record: TailscaleProbeRecord): void {
    if (this.serveTask !== undefined) {
      this.pendingServeRecord = record
      return
    }
    this.serveTask = this.runServeLoop(record).finally(() => { this.serveTask = undefined })
  }

  /** Run the serve task, then any record that arrived while it was running. */
  private async runServeLoop(record: TailscaleProbeRecord): Promise<void> {
    let current: TailscaleProbeRecord | undefined = record
    while (current !== undefined) {
      this.pendingServeRecord = undefined
      try {
        await this.maybeEnsureTailscaleServe(current)
      } catch {
        // Background Tailscale work never rejects into the refresh path.
      }
      current = this.pendingServeRecord
    }
  }

  /** Clock seam for listener debounce tests. */
  private now(): number {
    return this.internals.now?.() ?? Date.now()
  }

  /** Environment seam for Tailscale preference and port selection. */
  private env(): NodeJS.ProcessEnv {
    return this.internals.env ?? process.env
  }

  /** Log one clear message through the injected seam or the Host logger. */
  private log(message: string): void {
    if (this.internals.log !== undefined) this.internals.log(message)
    else this.ctx.logger.warn(message)
  }

  /**
   * Reconcile the Web server's extra listeners with the current LAN addresses.
   * Additions bind immediately; removals wait for the grace window so a short
   * network loss does not flap. Turning remote off closes them immediately.
   * @param force - apply the desired set without the removal grace window.
   */
  private async reconcileListeners(force = false): Promise<void> {
    const server = this.ctx.get('webServer') as WebServerLike | undefined
    if (server === undefined || typeof server.setExtraListeners !== 'function') return
    const primary = server.host ?? '127.0.0.1'
    const enabled = this.isRemoteEnabled()
    const desired = enabled ? this.extraListeners(primary) : []
    const now = this.now()
    if (!sameHostSet(desired, this.desiredListeners)) {
      this.desiredListeners = desired
      this.desiredSince = now
    }
    const current = (server.listenerAddresses ?? []).filter(host => host !== primary)
    const graceMs = this.internals.listenerGraceMs ?? 60_000
    let target: string[]
    if (!enabled || force) {
      target = desired
    } else {
      const removals = current.filter(host => !desired.includes(host))
      target = removals.length > 0 && now - this.desiredSince < graceMs
        ? [...new Set([...current, ...desired])]
        : desired
    }
    await server.setExtraListeners(target)
    this.updateAuthorities(server, primary, desired)
  }

  /** Keep the trusted authorities in step with the bound and desired LAN hosts. */
  private updateAuthorities(server: WebServerLike, primary: string, desired: readonly string[]): void {
    const port = server.port
    if (port === undefined) return
    const bound = (server.listenerAddresses ?? []).filter(host => host !== primary)
    const hosts = [...new Set([...bound, ...desired])].filter(host => !isWildcardLiteral(host))
    const authorities: string[] = []
    for (const ip of hosts) {
      const host = ip.includes(':') ? `[${ip}]` : ip
      authorities.push(host, `${host}:${String(port)}`)
    }
    this.setAuthorities(port, authorities)
  }

  /** Whether the user explicitly switched Tailscale exposure off. */
  private tailscaleOptedOut(): boolean {
    const env = this.env()
    if (env.DSH_NO_TAILNET === '1' || env.DSH_NO_TAILNET === 'true') return true
    const tailnet = this.readInstallState()?.tailnet
    if (tailnet === undefined) return false
    if (tailnet.auto === false) return true
    if (tailnet.auto === true) return false
    return tailnet.enabled === false
  }

  /** The HTTPS port the project already selects for Tailscale serve. */
  private wantedHttpsPort(): number {
    const raw = this.env().DSH_TAILNET_PORT
    if (raw !== undefined && /^\d{1,5}$/.test(raw)) {
      const port = Number(raw)
      if (port >= 1 && port <= 65535) return port
    }
    const recorded = this.readInstallState()?.tailnet?.httpsPort
    if (typeof recorded === 'number' && Number.isInteger(recorded) && recorded >= 1 && recorded <= 65535) return recorded
    return 8443
  }

  private readInstallState(): TailnetInstallState | undefined {
    if (this.internals.readInstallState !== undefined) return this.internals.readInstallState()
    return defaultReadInstallState(this.env())
  }

  private runTailscale(command: string, args: readonly string[]): Promise<TailscaleRunResult> {
    if (this.internals.runTailscale !== undefined) return this.internals.runTailscale(command, args)
    return defaultRunTailscale(command, args, this.env())
  }

  /** Record one clear serve failure/conflict message once, not every probe. */
  private reportServeError(message: string): void {
    if (this.serveError === message) return
    this.serveError = message
    this.log(message)
  }

  /**
   * Set up the harness's own Tailscale serve entry when Tailscale appears or
   * changes after boot. Never touches a foreign mapping, never runs `off` or
   * `reset`, and never overrides the user's opt-out.
   */
  private async maybeEnsureTailscaleServe(record: TailscaleProbeRecord): Promise<void> {
    if (record.served) {
      this.serveError = undefined
      this.lastServeAttemptKey = undefined
      this.lastServeAttemptAt = 0
      return
    }
    if (record.permissionDenied === true) {
      this.reportServeError(record.error ?? TAILSCALE_PERMISSION_MESSAGE)
      return
    }
    if (!record.installed || !record.running || !record.loggedIn) return
    if (this.tailscaleOptedOut()) return
    const webPort = this.webPort()
    if (webPort === undefined) return
    const httpsPort = this.wantedHttpsPort()
    if (record.serveStatusUnknown === true || record.mappings === undefined) {
      this.reportServeError(record.error ?? 'Could not read tailscale serve status; not changing anything')
      return
    }
    const mappings = record.mappings
    const foreign = mappings.find(mapping => mapping.port === httpsPort && !targetsHarness(mapping, webPort))
    const key = JSON.stringify({
      installed: record.installed,
      running: record.running,
      loggedIn: record.loggedIn,
      dnsName: record.dnsName,
      ips: record.ips,
      webPort,
      httpsPort,
      foreign: foreign === undefined ? null : foreign.target ?? foreign.origin ?? 'foreign',
    })
    const now = this.now()
    if (this.lastServeAttemptKey === key && now - this.lastServeAttemptAt < 300_000) return
    this.lastServeAttemptKey = key
    this.lastServeAttemptAt = now
    if (foreign !== undefined) {
      this.reportServeError(`Tailscale HTTPS :${String(httpsPort)} is already served to ${foreign.target ?? foreign.origin ?? 'another service'}; not changing it`)
      return
    }
    const binary = record.binary ?? this.internals.locateTailscale?.() ?? locateTailscale({ env: this.env() })
    if (binary === undefined) return
    const target = `http://127.0.0.1:${String(webPort)}`
    const result = await this.runTailscale(binary, ['serve', '--bg', `--https=${String(httpsPort)}`, target])
    if (!result.ok) {
      const text = [result.stderr, result.stdout, result.error]
        .filter((part): part is string => part !== undefined && part !== '')
        .join('\n')
      const message = isTailscalePermissionError(text)
        ? TAILSCALE_PERMISSION_MESSAGE
        : `Tailscale serve failed: ${(result.stderr || result.stdout || result.error || 'unknown error').trim().split('\n')[0]}`
      this.reportServeError(message)
      return
    }
    this.serveError = undefined
    const url = record.dnsName === undefined ? undefined : tailnetUrl(record.dnsName, httpsPort)
    const mapping = { port: httpsPort, ...(url === undefined ? {} : { origin: url }), target }
    this.cached = {
      record: {
        ...record,
        served: true,
        ...(url === undefined ? {} : { url }),
        target,
        httpsPort,
        mappings: [...mappings, mapping],
      },
      at: Date.now(),
    }
    this.persistTailnet(record, httpsPort, url, webPort)
  }

  /** Best-effort install-state record so the CLI and next boot see the claim. */
  private persistTailnet(record: TailscaleProbeRecord, httpsPort: number, url: string | undefined, webPort: number): void {
    const ip = record.ips.find(candidate => /^100\./.test(candidate)) ?? record.ips[0]
    const trustedHosts: string[] = []
    if (ip !== undefined) trustedHosts.push(ip, `${ip}:${String(webPort)}`)
    if (record.dnsName !== undefined) trustedHosts.push(record.dnsName, `${record.dnsName}:${String(httpsPort)}`)
    const tailnet = {
      enabled: true,
      auto: true,
      httpsPort,
      ...(url === undefined ? {} : { url }),
      ...(ip === undefined ? {} : { ip }),
      ...(record.dnsName === undefined ? {} : { dnsName: record.dnsName }),
      trustedHosts: [...new Set(trustedHosts)],
    }
    try {
      if (this.internals.writeInstallState !== undefined) this.internals.writeInstallState(tailnet)
      else defaultWriteInstallState(this.env(), tailnet)
    } catch { /* state recording is best effort */ }
  }

  private webPort(): number | undefined {
    return this.ctx.get('webServer')?.port
  }

  private protocol(): 'http' | 'https' {
    return this.ctx.get('webServer')?.protocol === 'https:' ? 'https' : 'http'
  }

  private buildStatus(): ConnectionsStatus {
    const server = this.ctx.get('webServer') as WebServerLike | undefined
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
    const listenerErrors = server?.listenerErrors ?? []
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
      ...enabled && !tailscale.served ? { warning: 'lan-plain-http' as const } : {},
      ...listenerErrors.length > 0 ? { listenerErrors: [...listenerErrors] } : {},
      updatedAt: this.cached?.at ?? Date.now(),
    }
    return status
  }

  private tailscaleRecord(): ConnectionsTailscale {
    const record = this.cached?.record ?? { installed: false, running: false, loggedIn: false, ips: [], served: false }
    const error = record.error ?? this.serveError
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
      ...error === undefined ? {} : { error },
      ...record.permissionDenied === true ? { permissionDenied: true } : {},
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
    // A served Host advertises its MagicDNS HTTPS origin first. The real serve
    // origin is the tailnet DNS name; a fake/edge probe that reports a loopback
    // origin must not hide the MagicDNS row, so derive it from the node name.
    if (tailscale.served) {
      const servePort = tailscale.httpsPort !== undefined
        ? tailscale.httpsPort
        : (() => {
          if (tailscale.url === undefined) return undefined
          try {
            const parsed = new URL(tailscale.url)
            return parsed.port === '' ? (parsed.protocol === 'https:' ? 443 : 80) : Number(parsed.port)
          } catch { return undefined }
        })()
      const magicDns = tailscale.dnsName !== undefined
        ? `https://${tailscale.dnsName}${servePort === undefined || servePort === 443 ? '' : `:${String(servePort)}`}/`
        : tailscale.url
      if (magicDns !== undefined) {
        try {
          const parsed = new URL(magicDns)
          add({
            kind: 'tailnet-dns',
            label: 'Tailscale MagicDNS',
            host: parsed.hostname,
            port: parsed.port === '' ? (parsed.protocol === 'https:' ? 443 : 80) : Number(parsed.port),
            url: magicDns,
            reachable: tailscale.reachable !== false,
            ...this.loginOf(magicDns),
          })
        } catch { /* a malformed serve origin is not an address we can offer */ }
      }
    }
    if (tailscale.served && port !== undefined) {
      for (const ip of tailscale.ips) {
        // IPv6 is only advertised when it is a valid literal the serve surface
        // is known to answer on; an unreachable row is worse than none.
        if (isIP(ip) === 6 && tailscale.reachable === false) continue
        if (isIP(ip) === 0) continue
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

  /**
   * Request a managed restart through the same safe path updates use: a
   * detached `dsh restart --after-turn` marker that the Web service consumes
   * once every live session is idle. The caller returns immediately, the
   * listener is re-read at boot, and the browser reconnects without a login.
   */
  private async restartHost(): Promise<void> {
    const rawBin = process.argv[1]
    // Windows ESM can retain an 8.3 short-path spelling for argv[1] while the
    // running script lives at its long path; canonicalize before re-spawning.
    const bin = rawBin === undefined
      ? undefined
      : process.platform === 'win32'
        ? (() => { try { return realpathSync.native(rawBin) } catch { return rawBin } })()
        : rawBin
    if (bin === undefined) {
      this.restarting = false
      return
    }
    await new Promise<void>((resolve) => {
      const child = spawn(process.execPath, [bin, 'restart', '--all', '--max-wait', '60', '--profile', 'web'], {
        detached: true,
        stdio: 'ignore',
        env: process.env,
        windowsHide: true,
      })
      let settled = false
      const done = (): void => { if (!settled) { settled = true; resolve() } }
      child.once('error', done)
      child.once('exit', done)
      child.unref()
      // A process that cannot write the marker (unmanaged checkout) would
      // otherwise leave the switch stuck on "restarting".
      setTimeout(() => { done(); this.restarting = false }, 8_000).unref()
    })
  }
}

/** Structural view of the peer sync engine the `connections` owner delegates to. */
interface ConnectionsSyncEngineLike {
  status(): ConnectionsSyncStatus
  setup(
    deviceId: string,
    strategy: ConnectionsSyncSetupStrategy,
    categories?: readonly ConnectionsSyncCategory[],
  ): Promise<ConnectionsSyncSetupResult>
  setMode(deviceId: string, category: ConnectionsSyncCategory, mode: ConnectionsSyncMode): Promise<void>
  setModes(deviceId: string, mode: ConnectionsSyncMode): Promise<void>
  setKeys(deviceId: string, enabled: boolean): Promise<void>
  setGrants(deviceId: string, enabled: boolean): Promise<void>
  pin(category: ConnectionsSyncCategory, itemId: string): Promise<void>
  unpin(category: ConnectionsSyncCategory, itemId: string): Promise<void>
  listPins(): readonly ConnectionsSyncPin[]
  listConflicts(deviceId?: string): readonly ConnectionsSyncConflict[]
  resolveConflict(deviceId: string, id: string, choice: 'mine' | 'theirs' | 'both'): Promise<void>
  undoApplied(deviceId: string, category: ConnectionsSyncCategory, itemId: string): Promise<void>
  listPending(deviceId?: string): readonly ConnectionsSyncPending[]
  applyDeletion(deviceId: string, id: string): Promise<void>
  keepDeletion(deviceId: string, id: string): Promise<void>
  setAutoApplyDeletions(deviceId: string, enabled: boolean): Promise<void>
  setAskOnSimultaneousEdits(deviceId: string, enabled: boolean): Promise<void>
  cancel(deviceId?: string): void
  pendingFor(category: ConnectionsSyncCategory, itemId: string): readonly ConnectionsSyncPending[]
  report(deviceId?: string): ConnectionsSyncRunReport | undefined
  syncNow(deviceId?: string): Promise<ConnectionsSyncStatus>
  listLog(): readonly ConnectionsSyncLog[]
}

/** URL host form: bracket IPv6 literals. */
function urlHost(host: string): string {
  return host.includes(':') && !host.startsWith('[') ? `[${host}]` : host
}

/**
 * A change signature that ignores the per-probe `updatedAt` stamp. Two status
 * records are "the same" for the emitter when every other field matches, so a
 * subscriber re-reading `status()` cannot re-enter the probe forever.
 */
export function statusSignature(status: ConnectionsStatus): string {
  const { updatedAt: _updatedAt, ...stable } = status
  return JSON.stringify(stable)
}

/** Whether two host lists contain the same addresses, ignoring order. */
function sameHostSet(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false
  const set = new Set(a)
  return b.every(host => set.has(host))
}

/** Whether a bind literal requests every interface at once. */
function isWildcardLiteral(host: string): boolean {
  const bare = host.split('%')[0] ?? host
  if (isIP(bare) === 4) return bare.split('.').every(part => Number(part) === 0)
  if (isIP(bare) === 6) {
    const lower = bare.toLowerCase()
    return lower === '::' || lower === '0:0:0:0:0:0:0:0' || lower === '::ffff:0.0.0.0' || lower === '::ffff:0:0'
  }
  return false
}

/** Bounded, non-blocking Tailscale command runner for the Host. */
function defaultRunTailscale(command: string, args: readonly string[], env: NodeJS.ProcessEnv): Promise<TailscaleRunResult> {
  return new Promise((resolve) => {
    execFile(
      command,
      [...args],
      { encoding: 'utf8', timeout: 5000, env, maxBuffer: 8 * 1024 * 1024, windowsHide: true },
      (error, stdout, stderr) => {
        if (error === null) resolve({ ok: true, stdout, stderr })
        else resolve({ ok: false, stdout, stderr, error: error.message })
      },
    )
  })
}

/** Locate the managed install-state file without hardcoding a device path. */
function findInstallStatePath(env: NodeJS.ProcessEnv): string | undefined {
  if (env.DSH_INSTALL_STATE !== undefined && env.DSH_INSTALL_STATE !== '') return env.DSH_INSTALL_STATE
  const argv1 = process.argv[1]
  if (argv1 === undefined) return undefined
  let dir = dirname(argv1)
  for (let depth = 0; depth < 8; depth += 1) {
    for (const candidate of [join(dir, 'install-state.json'), join(dir, 'harness', 'install-state.json')]) {
      if (existsSync(candidate)) return candidate
    }
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return undefined
}

/** Read the install-state tailnet preference, or undefined when absent. */
function defaultReadInstallState(env: NodeJS.ProcessEnv): TailnetInstallState | undefined {
  const path = findInstallStatePath(env)
  if (path === undefined) return undefined
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'))
    if (typeof parsed !== 'object' || parsed === null) return undefined
    return parsed
  } catch {
    return undefined
  }
}

/**
 * Merge the tailnet record into install-state.json without clobbering other
 * fields. Re-reads immediately before writing, preserves the file mode, and
 * skips while an update run marker or lock is present.
 */
function defaultWriteInstallState(env: NodeJS.ProcessEnv, tailnet: Record<string, unknown>): void {
  const path = findInstallStatePath(env)
  if (path === undefined) return
  const dir = dirname(path)
  if (existsSync(join(dir, '.update-run.json')) || existsSync(join(dir, '.update.lock'))) return
  const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'))
  if (typeof parsed !== 'object' || parsed === null) return
  const mode = statSync(path).mode & 0o777
  const next = { ...(parsed as Record<string, unknown>), tailnet }
  const temp = `${path}.tmp-${String(process.pid)}`
  writeFileSync(temp, `${JSON.stringify(next, null, 2)}\n`, { mode })
  chmodSync(temp, mode)
  renameSync(temp, path)
}

export default ConnectionsService
