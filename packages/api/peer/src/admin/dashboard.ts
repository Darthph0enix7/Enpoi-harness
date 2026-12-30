/**
 * Owner-facing device dashboard host surface (`peerAdmin` namespace).
 *
 * Settings → Connections → Devices is served by this local service: it reads
 * this host's pairing table, asks every dialable paired device for its
 * `peer.admin.info` in parallel (short per-device timeout), and exposes
 * `update` / `restart` that route to the local updater for `self` or to the
 * paired target's `peer.admin.*` methods otherwise. The caller-side note and
 * error helpers are shared so both the browser dashboard and the `peer_admin`
 * tools report the same "re-pair vs update" guidance.
 *
 * @module @deepseek-ai/dsh-api-peer/admin/dashboard
 */

import { readFileSync } from 'node:fs'
import { dirname, resolve as resolvePath } from 'node:path'
import { endpointKindOf } from '@deepseek-ai/dsh-connections-contract'
import type { Context } from '@deepseek-ai/cordis'
import { Remote, RemoteError, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import { dshHomePath, installStatePath } from '@deepseek-ai/dsh-home-paths'
import { HARNESS_VERSION } from '../version.ts'
import type { PeerPairingsStore } from '../pairings.ts'
import type { PeerPairing } from '../types.ts'
import { PeerClient } from '../client.ts'
import type {
  PeerAdminDashboardValue,
  PeerAdminDeviceRequest,
  PeerAdminDeviceRestartRequest,
  PeerAdminDeviceRestartValue,
  PeerAdminDeviceRow,
  PeerAdminDeviceUpdateRequest,
  PeerAdminDeviceUpdateValue,
  PeerAdminInfoValue,
  PeerAdminRestartValue,
  PeerAdminUpdateAction,
  PeerAdminUpdateRun,
  PeerAdminUpdateService,
  PeerAdminUpdateState,
  PeerAdminUpdateValue,
} from './types.ts'
import { writeRestartMarker } from './service.ts'

/** Self row key. */
export const SELF_DEVICE_KEY = 'self'

/** Default per-device info deadline in the dashboard scan. */
const DASHBOARD_PROBE_TIMEOUT_MS = 3_000
/** Default transport timeout for dashboard update/restart actions. */
const DASHBOARD_ACTION_TIMEOUT_MS = 4_000
/** Default how long an offline dashboard row is cached. */
const DASHBOARD_OFFLINE_CACHE_MS = 30_000

/** One cached offline dashboard row. */
interface CachedOfflineRow {
  readonly until: number
  readonly row: PeerAdminDeviceRow
}

/** Seams for tests and embeddings. */
export interface PeerDashboardServiceDeps {
  readonly pairings: PeerPairingsStore
  readonly home?: string
  readonly fetch?: typeof fetch
  readonly update?: () => PeerAdminUpdateService | undefined
  readonly restart?: (request: { readonly maxWaitSec?: number; readonly reason?: string; readonly caller: string }) => {
    readonly deadlineAt: number
    readonly unit: string
    readonly profile: string
  }
  readonly now?: () => number
  readonly probeTimeoutMs?: number
  readonly offlineCacheMs?: number
}

/** Structured failure shape shared by dashboard rows and action replies. */
export interface PeerDeviceFailure {
  readonly code: string
  readonly message: string
  readonly hint?: string
}

/** Typed access to an optional Cordis service without importing its module. */
function contextService<T>(ctx: Context, key: string): T | undefined {
  const get = (ctx as unknown as { get?: (name: string) => unknown }).get
  if (typeof get !== 'function') return undefined
  const value = get.call(ctx, key)
  return value === undefined ? undefined : value as T
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Whether one pairing entry can be dialed from this device (caller role).
 * @param pairing - pairing entry.
 * @returns true when an endpoint URL is configured.
 */
export function isDialablePairing(pairing: PeerPairing): boolean {
  return (pairing.endpoint !== undefined && pairing.endpoint !== '')
    || (pairing.endpoints !== undefined && pairing.endpoints.length > 0)
}

/** Caller identity to present when dialing a peer (its alias for this device). */
function callerAliasOf(pairing: PeerPairing, fallback: string): string {
  if (pairing.remoteAlias !== undefined && pairing.remoteAlias !== '') return pairing.remoteAlias
  return fallback
}

/**
 * Convert an error thrown by a peer admin call into a structured failure that
 * names the likely cause and the action the operator should take.
 * @param error - thrown failure.
 * @returns code, message, and guidance hint.
 */
export function describePeerAdminError(error: unknown): PeerDeviceFailure {
  const code = typeof (error as { code?: unknown })?.code === 'string'
    ? (error as { code: string }).code
    : 'gateway/internal'
  const message = errorText(error)
  const details = (error as { details?: Readonly<Record<string, unknown>> })?.details ?? {}
  const reason = typeof details.reason === 'string' ? details.reason : undefined
  return { code, message, ...hintFor(code, reason, details) }
}

/**
 * Map one peer failure code (and optional structured reason) to the operator
 * guidance: re-pair, update, or check connectivity.
 * @param code - peer error code.
 * @param reason - structured `details.reason` when present.
 * @param details - full structured details for extra context.
 * @returns the `hint` field (empty object when no specific guidance exists).
 */
export function hintFor(code: string, reason?: string, details: Readonly<Record<string, unknown>> = {}): { readonly hint?: string } {
  if (code === 'peer/version-skew') {
    const received = typeof details.received === 'number' ? details.received : undefined
    const expected = typeof details.expected === 'number' ? details.expected : undefined
    const versions = received !== undefined && expected !== undefined ? ` (peer speaks ${String(received)}, this device speaks ${String(expected)})` : ''
    return { hint: `Peer protocol mismatch${versions}: the two devices run incompatible releases. Update the older device — re-pairing does not change the protocol.` }
  }
  if (code === 'peer/not-paired') {
    return { hint: 'This device is not in the peer\'s pairing table (alias unknown or renamed). Re-pair the devices; an update alone will not add the pairing.' }
  }
  if (code === 'peer/forbidden') {
    if (reason === 'unauthorized') {
      return { hint: 'The peer rejected this device\'s bearer credential (pairing credential rotated, or the peer\'s DSH_HOME / connections identity was reset or reinstalled). Re-pair the devices to exchange fresh credentials.' }
    }
    if (reason === 'exposure') {
      return { hint: 'This pairing is answer-only on the peer. Remote device administration requires full-control (debug) exposure — raise the pairing\'s exposure on the peer or re-pair with full control.' }
    }
    if (reason === 'remote-off') {
      return { hint: 'The peer\'s Remote connection switch is off. Enable Remote on that device.' }
    }
  }
  if (code === 'peer/remote-off') {
    return { hint: 'The peer\'s Remote connection switch is off. Enable Remote on that device.' }
  }
  if (code === 'peer/device-too-old' || reason === 'admin-unsupported') {
    return { hint: 'The peer\'s build predates remote device management (peer.admin). Update it once locally with `dsh update`; after that this dashboard can manage it.' }
  }
  if (code === 'peer/unavailable' && reason === 'update-service-unavailable') {
    return { hint: 'The peer has no update service mounted (headless/older composition). Update it locally with `dsh update`.' }
  }
  if (code === 'peer/target-unreachable') {
    return { hint: 'The device did not answer (offline, asleep, or blocked network). This is connectivity, not pairing — wake it and retry.' }
  }
  if (code === 'peer/context-unknown' || code === 'gateway/unknown-method' || code === 'gateway/not-found' || code === 'gateway/not-implemented') {
    return { hint: 'The peer predates remote device management. Update it once locally with `dsh update`.' }
  }
  return {}
}

function failureReply(device: string, self: boolean, failure: PeerDeviceFailure): {
  readonly ok: false
  readonly device: string
  readonly self: boolean
  readonly error: PeerDeviceFailure
} {
  return { ok: false, device, self, error: failure }
}

/** Build one PeerClient for a dialable pairing entry. */
export function adminClientFor(
  pairing: PeerPairing,
  deps: {
    readonly fetch?: typeof fetch
    readonly timeoutMs?: number
    readonly device: string
    readonly signal?: AbortSignal
    readonly localEndpoints?: () =>
      | readonly { readonly url: string; readonly kind: string }[]
      | Promise<readonly { readonly url: string; readonly kind: string }[]>
  },
): PeerClient {
  const endpoint = pairing.endpoint ?? pairing.endpoints?.[0] ?? ''
  const timeoutMs = deps.timeoutMs ?? DASHBOARD_ACTION_TIMEOUT_MS
  const baseFetch = deps.fetch ?? globalThis.fetch
  const fetchImpl: typeof fetch = (input, init) => {
    const signals: AbortSignal[] = []
    if (init?.signal !== undefined && init.signal !== null) signals.push(init.signal)
    if (deps.signal !== undefined) signals.push(deps.signal)
    if (timeoutMs > 0) signals.push(AbortSignal.timeout(timeoutMs))
    const signal = signals.length === 0
      ? undefined
      : signals.length === 1 ? signals[0] : AbortSignal.any(signals)
    return baseFetch(input, {
      ...init,
      ...(signal === undefined ? {} : { signal }),
    }) as Promise<Response>
  }
  const plain = [endpoint, ...pairing.endpoints ?? []].some(url => /^http:/u.test(url))
  const seal = plain && pairing.localPairId !== undefined && pairing.sealKey !== undefined
    ? { pairId: pairing.localPairId, sealKey: pairing.sealKey }
    : undefined
  return new PeerClient({
    endpoint,
    ...(pairing.endpoints === undefined ? {} : { endpoints: pairing.endpoints }),
    device: deps.device,
    ...(pairing.outboundToken === undefined ? {} : { outboundToken: pairing.outboundToken }),
    ...(seal === undefined ? {} : { seal }),
    ...(deps.localEndpoints === undefined ? {} : { localEndpoints: deps.localEndpoints }),
    fetch: fetchImpl,
  })
}

/**
 * Owner-facing device dashboard service (wire namespace `peerAdmin`).
 * @typert service peerDashboardService
 */
export class PeerDashboardService extends TypertRemoteService {
  private readonly deps: PeerDashboardServiceDeps
  private readonly now: () => number
  private readonly offlineCache = new Map<string, CachedOfflineRow>()

  /**
   * @param ctx - owning context.
   * @param deps - pairing store plus optional seams.
   */
  constructor(ctx: Context, deps: PeerDashboardServiceDeps) {
    super(ctx, 'peerDashboardService', { namespace: 'peerAdmin' })
    this.deps = deps
    this.now = deps.now ?? Date.now
  }

  /** This device's advertised endpoints from the connections state file. */
  private localEndpointsFor(pairing: PeerPairing): readonly { readonly url: string; readonly kind: string }[] {
    if (pairing.localPairId === undefined) return []
    try {
      const statePath = resolvePath(dirname(this.deps.pairings.pairsDir), 'invites.json')
      const parsed = JSON.parse(readFileSync(statePath, 'utf8')) as {
        meta?: Record<string, { endpoints?: Array<{ url?: unknown }> }>
      }
      const endpoints = parsed.meta?.[pairing.localPairId]?.endpoints ?? []
      return endpoints
        .map(endpoint => endpoint.url)
        .filter((url): url is string => typeof url === 'string')
        .map(url => ({ url, kind: endpointKindOf(url) }))
    } catch {
      return []
    }
  }

  private home(): string {
    return this.deps.home ?? dshHomePath()
  }

  private updateService(): PeerAdminUpdateService | undefined {
    if (this.deps.update !== undefined) return this.deps.update()
    return contextService<PeerAdminUpdateService>(this.ctx, 'updateCheck')
  }

  private localIdentity(): { version: string; channel: string; commit: string } {
    const path = installStatePath(this.home())
    try {
      const parsed = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>
      const version = typeof parsed.version === 'string' && parsed.version !== '' ? parsed.version : HARNESS_VERSION
      const channel = parsed.channel === 'beta' ? 'beta' : 'stable'
      const commit = typeof parsed.commit === 'string' ? parsed.commit : ''
      return { version, channel, commit }
    } catch {
      return { version: HARNESS_VERSION, channel: 'stable', commit: '' }
    }
  }

  /** Build the self row from local facts, without dialing anything. */
  private selfRow(): PeerAdminDeviceRow {
    const identity = this.localIdentity()
    const update = this.updateService()
    let state: PeerAdminUpdateState
    if (update === undefined) {
      state = { service: 'unavailable', state: 'unavailable', currentVersion: identity.version, channel: identity.channel, prepared: false }
    } else {
      let statusRaw: unknown
      let runRaw: unknown
      try { statusRaw = update.status() } catch { statusRaw = undefined }
      try { runRaw = update.run() } catch { runRaw = undefined }
      const status = typeof statusRaw === 'object' && statusRaw !== null ? statusRaw as Record<string, unknown> : {}
      const current = typeof status.current === 'object' && status.current !== null ? status.current as Record<string, unknown> : {}
      const latest = typeof status.latest === 'object' && status.latest !== null ? status.latest as Record<string, unknown> : undefined
      const run = typeof runRaw === 'object' && runRaw !== null ? runRaw as Record<string, unknown> : undefined
      const prepared = run !== undefined && run.result === null && run.staged === true && run.phase === 'prepared'
      state = {
        service: 'ready',
        state: typeof status.state === 'string' ? status.state : 'unknown',
        currentVersion: typeof current.version === 'string' && current.version !== '' ? current.version : identity.version,
        channel: typeof current.channel === 'string' ? current.channel : identity.channel,
        ...(typeof latest?.version === 'string' ? { latestVersion: latest.version } : {}),
        prepared,
        ...(prepared && typeof run?.target === 'string' ? { preparedVersion: run.target } : {}),
        ...(typeof run?.phase === 'string' ? { phase: run.phase } : {}),
        ...(typeof run?.runId === 'string' ? { runId: run.runId } : {}),
        ...(typeof run?.target === 'string' ? { runTarget: run.target } : {}),
        ...(typeof run?.result === 'string' ? { result: run.result } : {}),
        ...(typeof status.error === 'string' ? { error: status.error } : {}),
        ...(typeof status.checkedAt === 'string' ? { checkedAt: status.checkedAt } : {}),
      }
    }
    const info: PeerAdminInfoValue = {
      ok: true,
      device: 'this-device',
      alias: SELF_DEVICE_KEY,
      version: identity.version,
      channel: identity.channel,
      commit: identity.commit,
      os: { platform: process.platform, type: '', release: '', version: '', arch: process.arch, hostname: '' },
      uptimeSec: Math.max(0, Math.floor(process.uptime())),
      lastRestartAt: this.now() - Math.floor(process.uptime() * 1000),
      sleepMode: 'unknown',
      update: state,
    }
    return { key: SELF_DEVICE_KEY, alias: SELF_DEVICE_KEY, device: 'self', self: true, online: true, info }
  }

  /**
   * Peer addresses by device id from the connections state file, the address
   * that answered last first. Pair files written since 2.81 carry no addresses.
   */
  private storedAddresses(): ReadonlyMap<string, readonly string[]> {
    const out = new Map<string, readonly string[]>()
    try {
      const parsed = JSON.parse(readFileSync(resolvePath(dirname(this.deps.pairings.pairsDir), 'invites.json'), 'utf8')) as {
        meta?: Record<string, { endpoints?: Array<{ url?: unknown }>; activeTransport?: { url?: unknown } }>
      }
      for (const [deviceId, meta] of Object.entries(parsed.meta ?? {})) {
        if (!Array.isArray(meta.endpoints)) continue
        const urls = meta.endpoints
          .map(entry => entry?.url)
          .filter((url): url is string => typeof url === 'string' && /^https?:\/\//u.test(url))
        const confirmed = urls.find(url => url === meta.activeTransport?.url)
        if (urls.length > 0) out.set(deviceId, confirmed === undefined ? urls : [confirmed, ...urls.filter(url => url !== confirmed)])
      }
    } catch {
      // Without a state file the pair entries keep their own addresses.
    }
    return out
  }

  private dialablePairings(): readonly PeerPairing[] {
    try {
      const addresses = this.storedAddresses()
      return this.deps.pairings.load().pairings.map((pairing) => {
        const endpoints = pairing.stick === true ? undefined : addresses.get(pairing.pairId ?? pairing.peer)
        return endpoints === undefined ? pairing : { ...pairing, endpoint: endpoints[0] as string, endpoints }
      }).filter(isDialablePairing)
    } catch {
      return []
    }
  }

  private pairingFor(device: string): PeerPairing | undefined {
    const needle = device.trim()
    const entries = this.dialablePairings()
    return entries.find(pairing => pairing.alias === needle)
      ?? entries.find(pairing => pairing.peer === needle)
  }

  private async probePairing(pairing: PeerPairing, localDevice: string, useCache = false): Promise<PeerAdminDeviceRow> {
    const endpoint = pairing.endpoint ?? pairing.endpoints?.[0]
    const cacheKey = `${pairing.alias}\u0000${pairing.endpoint ?? pairing.endpoints?.[0] ?? ''}`
    const cacheMs = this.deps.offlineCacheMs ?? DASHBOARD_OFFLINE_CACHE_MS
    if (useCache && cacheMs > 0) {
      const cached = this.offlineCache.get(cacheKey)
      if (cached !== undefined) {
        if (cached.until > this.now()) return { ...cached.row }
        this.offlineCache.delete(cacheKey)
      }
    }
    const base = {
      key: pairing.alias,
      alias: pairing.alias,
      device: pairing.peer,
      self: false,
      ...(endpoint === undefined ? {} : { endpoint }),
    }
    const timeoutMs = this.deps.probeTimeoutMs ?? DASHBOARD_PROBE_TIMEOUT_MS
    const controller = new AbortController()
    let settled = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const deadline = timeoutMs > 0
      ? new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          if (settled) return
          const error = Object.assign(new Error(`peer admin status probe timed out after ${String(timeoutMs)}ms`), {
            code: 'peer/target-unreachable',
            details: { endpoint: pairing.endpoint ?? endpoint ?? '', reason: 'status-probe-timeout' },
          })
          controller.abort(error)
          reject(error)
        }, timeoutMs)
        timer.unref?.()
      })
      : undefined
    const caller = callerAliasOf(pairing, localDevice)
    try {
      const client = adminClientFor(pairing, {
        device: caller,
        ...(this.deps.fetch === undefined ? {} : { fetch: this.deps.fetch }),
        localEndpoints: () => this.localEndpointsFor(pairing),
        timeoutMs,
        signal: controller.signal,
      })
      const call = client.invokeNamespace<PeerAdminInfoValue>('peer.admin', 'info', { alias: caller }, controller.signal)
      const info = deadline === undefined ? await call : await Promise.race([call, deadline])
      if (useCache) this.offlineCache.delete(cacheKey)
      return { ...base, online: true, info }
    } catch (error) {
      const failure = describePeerAdminError(error)
      const row: PeerAdminDeviceRow = { ...base, online: false, lastError: failure.message, error: failure }
      if (useCache && cacheMs > 0) this.offlineCache.set(cacheKey, { until: this.now() + cacheMs, row })
      return row
    } finally {
      settled = true
      if (timer !== undefined) clearTimeout(timer)
    }
  }

  /**
   * One dashboard snapshot: this device plus every dialable paired device.
   * Offline devices still appear with their last error and guidance.
   * @returns the self row and the paired-device rows.
   */
  @Remote
  async status(): Promise<PeerAdminDashboardValue> {
    const self = this.selfRow()
    let localDevice = 'this-device'
    try { localDevice = this.deps.pairings.load().device } catch { /* empty table */ }
    const entries = this.dialablePairings()
    const devices = await Promise.all(entries.map(async pairing => await this.probePairing(pairing, localDevice, true)))
    return { self, devices, checkedAt: this.now() }
  }

  /**
   * Read one device's info (`self` uses the local update service).
   * @param request - device key or alias.
   * @returns the device row.
   */
  @Remote('info')
  async info(request: PeerAdminDeviceRequest): Promise<PeerAdminDeviceRow> {
    const device = typeof request?.device === 'string' && request.device.trim() !== '' ? request.device.trim() : SELF_DEVICE_KEY
    if (device === SELF_DEVICE_KEY) return this.selfRow()
    const pairing = this.pairingFor(device)
    if (pairing === undefined) {
      throw new RemoteError('peer/not-found', `no paired device named ${JSON.stringify(device)}; this device is ${JSON.stringify(SELF_DEVICE_KEY)}`, { alias: device })
    }
    let localDevice = 'this-device'
    try { localDevice = this.deps.pairings.load().device } catch { /* default */ }
    return await this.probePairing(pairing, localDevice)
  }

  private async localUpdate(action: PeerAdminUpdateAction): Promise<PeerAdminDeviceUpdateValue> {
    const service = this.updateService()
    if (service === undefined) {
      return {
        ok: false,
        device: SELF_DEVICE_KEY,
        self: true,
        action,
        accepted: false,
        error: { code: 'gateway/internal', message: 'this host has no update service mounted', hint: 'Run `dsh update` in a terminal.' },
      }
    }
    try {
      let statusRaw: unknown
      let runRaw: unknown
      if (action === 'check') {
        statusRaw = await service.checkNow()
        runRaw = service.run()
      } else if (action === 'prepare') {
        runRaw = await service.start()
        statusRaw = service.status()
      } else {
        runRaw = service.apply()
        statusRaw = service.status()
      }
      const row = this.selfRow()
      void statusRaw
      return {
        ok: true,
        device: SELF_DEVICE_KEY,
        self: true,
        action,
        accepted: action === 'check' ? true : runRaw !== null && runRaw !== undefined,
        ...(row.info === undefined ? {} : { state: row.info.update }),
        ...(typeof runRaw === 'object' && runRaw !== null ? { run: runRaw as PeerAdminUpdateRun } : {}),
      }
    } catch (error) {
      return {
        ok: false,
        device: SELF_DEVICE_KEY,
        self: true,
        action,
        accepted: false,
        error: describePeerAdminError(error),
      }
    }
  }

  /**
   * Run one update action on `self` (local updater) or a paired device.
   * @param request - device key plus action.
   * @returns the action outcome.
   */
  @Remote('update')
  async update(request: PeerAdminDeviceUpdateRequest): Promise<PeerAdminDeviceUpdateValue> {
    const raw: unknown = request
    if (typeof raw !== 'object' || raw === null) throw new RemoteError('gateway/bad-request', 'peerAdmin.update requires a request object', {})
    const device = typeof (raw as { device?: unknown }).device === 'string' && (raw as { device: string }).device.trim() !== ''
      ? (raw as { device: string }).device.trim()
      : SELF_DEVICE_KEY
    const action = (raw as { action?: unknown }).action
    if (action !== 'check' && action !== 'prepare' && action !== 'apply') {
      throw new RemoteError('gateway/bad-request', 'peerAdmin.update action must be check, prepare, or apply', {})
    }
    if (device === SELF_DEVICE_KEY) return await this.localUpdate(action)
    const pairing = this.pairingFor(device)
    if (pairing === undefined) {
      throw new RemoteError('peer/not-found', `no paired device named ${JSON.stringify(device)}`, { alias: device })
    }
    let localDevice = 'this-device'
    try { localDevice = this.deps.pairings.load().device } catch { /* default */ }
    const caller = callerAliasOf(pairing, localDevice)
    try {
      const client = adminClientFor(pairing, {
        device: caller,
        ...(this.deps.fetch === undefined ? {} : { fetch: this.deps.fetch }),
        localEndpoints: () => this.localEndpointsFor(pairing),
      })
      const result = await client.invokeNamespace<PeerAdminUpdateValue>('peer.admin', 'update', { alias: caller, action })
      return {
        ok: true,
        device: pairing.alias,
        self: false,
        action,
        accepted: result.accepted,
        state: result.state,
        ...(result.run === undefined ? {} : { run: result.run }),
        ...(result.note === undefined ? {} : { note: result.note }),
      }
    } catch (error) {
      const failure = describePeerAdminError(error)
      return { ...failureReply(pairing.alias, false, failure), action, accepted: false }
    }
  }

  /**
   * Schedule a graceful restart on `self` or a paired device.
   * @param request - device key, idle bound, and reason.
   * @returns the schedule outcome.
   */
  @Remote('restart')
  async restart(request: PeerAdminDeviceRestartRequest): Promise<PeerAdminDeviceRestartValue> {
    const raw: unknown = request
    if (typeof raw !== 'object' || raw === null) throw new RemoteError('gateway/bad-request', 'peerAdmin.restart requires a request object', {})
    const device = typeof (raw as { device?: unknown }).device === 'string' && (raw as { device: string }).device.trim() !== ''
      ? (raw as { device: string }).device.trim()
      : SELF_DEVICE_KEY
    const maxWaitSec = typeof (raw as { maxWaitSec?: unknown }).maxWaitSec === 'number' ? (raw as { maxWaitSec: number }).maxWaitSec : undefined
    const reason = typeof (raw as { reason?: unknown }).reason === 'string' ? (raw as { reason: string }).reason : undefined
    const schedule = this.deps.restart ?? ((opts: { readonly maxWaitSec?: number; readonly reason?: string; readonly caller: string }) =>
      writeRestartMarker(this.home(), {
        maxWaitSec: opts.maxWaitSec ?? 600,
        ...(opts.reason === undefined ? {} : { reason: opts.reason }),
        caller: opts.caller,
      }, this.now))
    if (device === SELF_DEVICE_KEY) {
      try {
        const outcome = schedule({ ...(maxWaitSec === undefined ? {} : { maxWaitSec }), ...(reason === undefined ? {} : { reason }), caller: 'local dashboard' })
        return { ok: true, device: SELF_DEVICE_KEY, self: true, scheduled: true, note: 'restart scheduled; live turns drain first', deadlineAt: outcome.deadlineAt }
      } catch (error) {
        return { ...failureReply(SELF_DEVICE_KEY, true, describePeerAdminError(error)), scheduled: false, note: '' }
      }
    }
    const pairing = this.pairingFor(device)
    if (pairing === undefined) {
      throw new RemoteError('peer/not-found', `no paired device named ${JSON.stringify(device)}`, { alias: device })
    }
    let localDevice = 'this-device'
    try { localDevice = this.deps.pairings.load().device } catch { /* default */ }
    const caller = callerAliasOf(pairing, localDevice)
    try {
      const client = adminClientFor(pairing, {
        device: caller,
        ...(this.deps.fetch === undefined ? {} : { fetch: this.deps.fetch }),
        localEndpoints: () => this.localEndpointsFor(pairing),
      })
      const result = await client.invokeNamespace<PeerAdminRestartValue>('peer.admin', 'restart', {
        alias: caller,
        ...(maxWaitSec === undefined ? {} : { maxWaitSec }),
        ...(reason === undefined ? {} : { reason }),
      })
      return {
        ok: true,
        device: pairing.alias,
        self: false,
        scheduled: result.scheduled,
        note: result.note,
        ...(result.deadlineAt === undefined ? {} : { deadlineAt: result.deadlineAt }),
      }
    } catch (error) {
      const failure = describePeerAdminError(error)
      return { ...failureReply(pairing.alias, false, failure), scheduled: false, note: '' }
    }
  }
}
