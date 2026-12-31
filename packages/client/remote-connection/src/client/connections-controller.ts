/** Live Connections status for the settings device card. */
import { createSnapshotStore, sameJsonValue, type SnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { RemoteResult } from '@deepseek-ai/dsh-typert-protocol'
import type { ConnectionTransport, ConnectionsTailnetDevice, ConnectionsTailnetDiscovery } from '@deepseek-ai/dsh-connections-contract'
import type { ConnectionsStatusView } from './connections-model.ts'
import { reconnectAddress } from './connections-ui.ts'

/** Generated owner-authenticated Connections methods. */
export interface ConnectionsApi {
  status(): Promise<RemoteResult<ConnectionsStatusView>>
  setRemote(enabled: boolean): Promise<RemoteResult<ConnectionsStatusView>>
}

/** Device-card state: the last status read and the switch gesture. */
export interface ConnectionsState {
  status: ConnectionsStatusView | null
  phase: 'loading' | 'ready' | 'error' | 'setting'
  /** The remote switch click is in flight; the Host may restart to apply it. */
  pendingRemote: boolean
  /** A UI-requested restart is in progress; the page reloads when the Host is back. */
  restartRequested: boolean
}

/** Registration-side state and actions for the device card. */
export interface ConnectionsFace {
  readonly setRemote: (enabled: boolean) => void
  readonly reloadConnections: () => void
  /** Whether Phase 2 published `connections.pairs`; false renders the "coming" state. */
  readonly pairsAvailable: boolean
  readonly hooks: { connections: SnapshotStore<ConnectionsState> }
}

/** Polls the status while the page is open and owns the switch write. */
export class ConnectionsController {
  readonly store = createSnapshotStore<ConnectionsState>({ status: null, phase: 'loading', pendingRemote: false, restartRequested: false })
  private timer: ReturnType<typeof setInterval> | undefined
  private live = true
  /** A card mounted (or start() ran): only then is a post-reconnect read needed. */
  private activated = false
  /** Session marker so a reload survives the restart and is consumed once. */
  private readonly restartKey = 'dsh.connections.restart-requested'

  /**
   * @param remote - generated `connections` namespace methods.
   * @param pairsAvailable - whether `connections.pairs` is served.
   * @param reload - page reload seam; defaults to `window.location.reload()`.
   */
  private pendingReconnect: string | null = null

  constructor(
    private readonly remote: Pick<ConnectionsApi, 'status' | 'setRemote'>,
    readonly pairsAvailable = false,
    private readonly reload: () => void = defaultReload,
    private readonly redirect: (url: string) => void = defaultRedirect,
    private readonly origin: () => string = defaultOrigin,
  ) {}

  /** Begin periodic reads; the Host also probes Tailscale every 30 s. */
  start(): void {
    this.activated = true
    void this.load()
    this.timer = setInterval(() => { void this.load() }, 15_000)
  }

  /** Bind stable actions to the slot injection. */
  inject(): ConnectionsFace {
    return {
      setRemote: (enabled) => { void this.setRemote(enabled) },
      reloadConnections: () => { void this.load() },
      pairsAvailable: this.pairsAvailable,
      hooks: { connections: this.store },
    }
  }

  /** Hide the page's timer and stop accepting replies. */
  dispose(): void {
    this.live = false
    if (this.timer !== undefined) clearInterval(this.timer)
    this.timer = undefined
  }

  /** Read the Host status without hiding the last good value on failure. */
  async load(): Promise<void> {
    this.activated = true
    try {
      const result = await this.remote.status()
      if (!this.live) return
      if (!result.ok) {
        this.store.update((state) => { if (state.status === null) state.phase = 'error' })
        return
      }
      this.store.update((state) => {
        // A poll that returns the same status is not a state change: writing it
        // would re-render the whole card (and every selector) every interval
        // and can jump the page scroll while the operator is reading it.
        if (state.phase === 'ready' && sameJsonValue(state.status, result.value)) return
        state.status = result.value
        state.phase = 'ready'
      })
    } catch {
      if (!this.live) return
      this.store.update((state) => { if (state.status === null) state.phase = 'error' })
    }
  }

  /** Persist the switch; the Host requests a managed restart when the listener must change. */
  async setRemote(enabled: boolean): Promise<void> {
    this.store.update((state) => { state.pendingRemote = true })
    try {
      const result = await this.remote.setRemote(enabled)
      if (!this.live) return
      if (!result.ok) {
        this.store.update((state) => { state.pendingRemote = false })
        return
      }
      this.store.update((state) => {
        state.status = result.value
        state.phase = 'ready'
        state.pendingRemote = false
        // The Host re-reads the listener at boot, so a changed setting means a
        // restart is coming. Mark it so the reconnect reloads the page.
        if (result.value.remote.restartRequired || result.value.remote.restarting) state.restartRequested = true
      })
      // Turning the switch off while viewing over a LAN URL removes that
      // origin at restart. Pick a tailnet/loopback replacement first.
      if (!enabled) {
        const target = reconnectAddress(result.value, this.origin())
        if (target !== undefined) this.pendingReconnect = target
      }
      if (this.store.getSnapshot().restartRequested) {
        this.markRestart()
        if (!result.value.remote.restartRequired && !result.value.remote.restarting) this.applyReconnect()
      } else if (!enabled) {
        this.applyReconnect()
      }
    } catch {
      if (!this.live) return
      this.store.update((state) => { state.pendingRemote = false })
    }
  }

  /** Reload once the Host is back after a UI-requested restart. */
  onConnectionReset(): void {
    const restarting = this.tookRestartMarker()
    if (restarting) this.store.update((state) => { state.restartRequested = false })
    // A managed restart rebinds the listener and re-reads the persisted
    // switch. Read status once now instead of waiting for the 15 s poll: the
    // first post-restart read is authoritative, so the switch cannot sit on a
    // stale OFF value. Before any card/start consumer asks for status there is
    // nothing to refresh: a boot-time connection reset must not fire a read.
    if (this.activated) void this.load()
    if (!restarting) return
    if (this.applyReconnect()) return
    this.reload()
  }

  /** Follow a pending LAN→tailnet/loopback redirect; true when it navigated. */
  private applyReconnect(): boolean {
    const target = this.pendingReconnect
    if (target === null) return false
    this.pendingReconnect = null
    try {
      if (new URL(target).origin === this.origin()) return false
      this.redirect(target)
      return true
    } catch {
      return false
    }
  }

  private markRestart(): void {
    try { globalThis.sessionStorage?.setItem(this.restartKey, '1') } catch { /* private mode */ }
    // If the Host cannot actually restart (an unmanaged checkout), stop
    // claiming it will and fall back to the honest "restart required" notice.
    setTimeout(() => {
      if (!this.live) return
      try { globalThis.sessionStorage?.removeItem(this.restartKey) } catch { /* private mode */ }
      this.store.update((state) => { state.restartRequested = false })
    }, 120_000)
  }

  private tookRestartMarker(): boolean {
    try {
      if (globalThis.sessionStorage?.getItem(this.restartKey) !== '1') return false
      globalThis.sessionStorage.removeItem(this.restartKey)
      return true
    } catch {
      return false
    }
  }
}

/** Paired-device state and actions for the Connections panel. */

/** One advertised address. */
export interface ConnectionsEndpoint {
  readonly url: string
  readonly kind: string
}

/** One paired device (no secrets). */
export interface ConnectionsPair {
  readonly deviceId: string
  readonly name: string
  readonly alias: string
  readonly fingerprint: string
  readonly endpoints: readonly ConnectionsEndpoint[]
  readonly lastSeen?: number
  /** Host verdict: verified contact under 90 s and last probe ok (2.8+). */
  readonly online?: boolean
  /** Why the last verified probe failed. */
  readonly lastError?: string
  /** The peer is reachable but answered that its Remote connection is off. */
  readonly remoteOff?: boolean
  readonly reachability?: Readonly<Record<string, boolean>>
  /** Transport the last outbound call actually used (Host-recorded). */
  readonly activeTransport?: ConnectionTransport
  readonly createdAt: number
  /** The peer's release string (display only). */
  readonly peerRelease?: string
  /** Compatibility verdict from the peer's descriptor. */
  readonly compat?: 'ok' | 'degraded' | 'incompatible'
  /** Control scope this pair exposes to the peer's agents. */
  readonly exposure?: 'debug' | 'answer-only'
  /** Transparency debug access for this pair; default off. */
  readonly debug?: boolean
  /** How this pair may run commands and write files on this device. */
  readonly execMode?: 'allow' | 'ask' | 'off'
}

/** One join request awaiting confirmation. */
export interface ConnectionsPending {
  readonly requestId: string
  readonly deviceId: string
  readonly deviceName: string
  readonly fingerprint: string
  readonly endpoints: readonly ConnectionsEndpoint[]
  readonly expiresAt: number
}

/** Snapshot rendered by the panel. */
export interface ConnectionsPairsState {
  phase: 'loading' | 'ready' | 'failed'
  deviceId: string
  deviceName: string
  fingerprint: string
  endpoints: readonly ConnectionsEndpoint[]
  pairs: readonly ConnectionsPair[]
  pending: readonly ConnectionsPending[]
  invite: string | null
  inviteExpiresAt: number | null
  notice: { text: string; tone: 'success' | 'error' } | null
  busy: boolean
  /** The Connections page is showing its inline pending banner. */
  pageVisible: boolean
  /** A join this device sent and is waiting on the other side to accept. */
  joining: { hostName: string; fingerprint: string; at: number } | null
  /** Device whose exec mode save is in flight. */
  execModeBusy: string | null
  /** Last exec mode save failure for one device. */
  execModeError: { readonly deviceId: string; readonly message: string } | null
  /** Harnesses found on the user's own tailnet, offered for one-click approval. */
  discovered: readonly ConnectionsTailnetDevice[]
  /** False when Tailscale is missing or fails; the UI then behaves as before. */
  discoverAvailable: boolean
}

/** One compact row from a paired device's own session list. */
export interface ConnectionsPeerSession {
  readonly sessionId: string
  readonly title?: string
  readonly model?: { readonly provider: string; readonly model: string }
  readonly running: boolean
  readonly latch?: string
  readonly workspaceTitle?: string
  readonly cwd?: string
  readonly lastActivity: number
}

/** One durable record relayed by a peer follow stream. */
export interface ConnectionsPeerRecord {
  readonly seq: number
  readonly time: number
  readonly type: string
  readonly data: unknown
}

/** One frame relayed by the owner-only peer follow route (NDJSON). */
export type ConnectionsPeerFollowFrame =
  | { readonly type: 'snapshot'; readonly cursor: number; readonly header?: { readonly id?: string; readonly cwd?: string }; readonly state?: unknown; readonly records?: readonly ConnectionsPeerRecord[] }
  | { readonly type: 'event'; readonly record: ConnectionsPeerRecord; readonly cursor?: number }
  | { readonly type: 'state'; readonly cursor?: number; readonly state?: unknown }
  | { readonly type: 'gap'; readonly reason?: string }
  | { readonly type: 'end'; readonly reason?: string }
  | { readonly type: 'error'; readonly code?: string; readonly message: string }

/** Injection face shared with the panel and any p1-owned Connections page. */
export interface ConnectionsPairsFace {
  /** Named `pairs` so it can join the device-card face without shadowing `useConnections`. */
  readonly hooks: { readonly pairs: SnapshotStore<ConnectionsPairsState> }
  load: () => void
  invite: () => void
  join: (token: string) => void
  accept: (requestId: string) => void
  deny: (requestId: string) => void
  remove: (deviceId: string) => void
  rename: (deviceId: string, name: string) => void
  rekey: (deviceId: string) => void
  /** Set this pair's agent access: `full` = full control, `answer-only` narrows it. */
  setAccess: (deviceId: string, access: 'full' | 'answer-only') => void
  /** Enable or disable this pair's transparency debug access. */
  setDebug: (deviceId: string, enabled: boolean) => void
  /** Set how this pair may run commands and write files on this device. */
  setExecMode: (deviceId: string, mode: 'allow' | 'ask' | 'off') => void
  /** Approve one harness found on the user's own tailnet. */
  approveTailnet: (endpoint: string, name?: string) => void
  dismiss: () => void
  /** Tell the global pending toast whether the inline banner is on screen. */
  setPageVisible: (visible: boolean) => void
  /** Stop waiting for a sent join locally (the request still expires on the peer). */
  cancelJoin: () => void
  /** Read one paired device's own sessions through the owner-only Host proxy. */
  peerSessions: (deviceId: string, query?: string) => Promise<{
    readonly device: string
    readonly access: string
    readonly sessions: readonly ConnectionsPeerSession[]
    readonly nextCursor?: string
  }>
  /**
   * Follow one paired device's Session read-only through the owner-only Host
   * route. Frames arrive until `stop()` aborts the request (or the peer ends
   * the stream). Returns the stop function.
   */
  openPeerSession: (
    deviceId: string,
    sessionId: string,
    onFrame: (frame: ConnectionsPeerFollowFrame) => void,
  ) => () => void
}

const EMPTY: ConnectionsPairsState = {
  phase: 'loading', deviceId: '', deviceName: '', fingerprint: '', endpoints: [], pairs: [], pending: [],
  invite: null, inviteExpiresAt: null, notice: null, busy: false, pageVisible: false, joining: null,
  execModeBusy: null, execModeError: null, discovered: [], discoverAvailable: false,
}

/** Owns one fetch of `connections.pairs/*` and its mutations. */
export class ConnectionsPairsController {
  readonly store = createSnapshotStore<ConnectionsPairsState>(EMPTY)
  private loading: Promise<void> | undefined

  /** The page's own authenticated fetch; no extra transport is installed. */
  constructor(fetchImpl: typeof fetch = globalThis.fetch) {
    // Native fetch throws "Illegal invocation" unless called with its window
    // receiver; keep a bound copy instead of storing the bare function.
    this.fetchImpl = fetchImpl.bind(globalThis)
  }

  private readonly fetchImpl: typeof fetch

  /** Stable actions bound to the panel. */
  inject(): ConnectionsPairsFace {
    return {
      hooks: { pairs: this.store },
      load: () => { void this.load() },
      invite: () => { void this.inviteNow() },
      join: (token) => { void this.joinNow(token) },
      accept: (requestId) => { void this.settle(requestId, true) },
      deny: (requestId) => { void this.settle(requestId, false) },
      remove: (deviceId) => { void this.removeNow(deviceId) },
      rename: (deviceId, name) => { void this.renameNow(deviceId, name) },
      rekey: (deviceId) => { void this.rekeyNow(deviceId) },
      setAccess: (deviceId, access) => { void this.setAccessNow(deviceId, access) },
      setDebug: (deviceId, enabled) => { void this.setDebugNow(deviceId, enabled) },
      setExecMode: (deviceId, mode) => { void this.setExecModeNow(deviceId, mode) },
      approveTailnet: (endpoint, name) => { void this.approveTailnetNow(endpoint, name) },
      dismiss: () => { this.store.update((state) => { state.notice = null }) },
      setPageVisible: (visible) => { this.store.update((state) => { state.pageVisible = visible }) },
      cancelJoin: () => { this.store.update((state) => { state.joining = null }) },
      peerSessions: (deviceId, query) => this.call('connections.pairs/peerSessions', {
        deviceId,
        ...(query === undefined || query === '' ? {} : { query }),
      }),
      openPeerSession: (deviceId, sessionId, onFrame) => this.openPeerSession(deviceId, sessionId, onFrame),
    }
  }

  /**
   * Stream one peer Session's follow frames over the owner-only HTTP seam.
   * The response body is newline-delimited JSON; each complete line is handed
   * to `onFrame` as it arrives.
   * @param deviceId - paired device to read through.
   * @param sessionId - that device's Session to follow.
   * @param onFrame - receives every relayed frame.
   * @returns stop function that aborts the request.
   */
  openPeerSession(
    deviceId: string,
    sessionId: string,
    onFrame: (frame: ConnectionsPeerFollowFrame) => void,
  ): () => void {
    const controller = new AbortController()
    const base = typeof document === 'undefined' ? 'http://localhost/' : document.baseURI
    const url = new URL('api/connections.pairs/peerFollow', base)
    void (async () => {
      try {
        const response = await this.fetchImpl(url, {
          method: 'POST',
          credentials: 'same-origin',
          cache: 'no-store',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ deviceId, sessionId }),
          signal: controller.signal,
        })
        if (!response.ok || response.body === null) {
          onFrame({ type: 'error', message: `peer follow failed (HTTP ${String(response.status)})` })
          return
        }
        const reader = response.body.getReader()
        const decoder = new TextDecoder()
        let buffer = ''
        for (;;) {
          const { value, done } = await reader.read()
          if (done) break
          buffer += decoder.decode(value, { stream: true })
          for (let newline = buffer.indexOf('\n'); newline >= 0; newline = buffer.indexOf('\n')) {
            const line = buffer.slice(0, newline).trim()
            buffer = buffer.slice(newline + 1)
            if (line === '') continue
            try {
              onFrame(JSON.parse(line) as ConnectionsPeerFollowFrame)
            } catch {
              // A malformed line is dropped; the stream itself stays live.
            }
          }
        }
      } catch (error) {
        if (controller.signal.aborted) return
        onFrame({ type: 'error', message: error instanceof Error ? error.message : String(error) })
      }
    })()
    return () => { controller.abort() }
  }

  private async inviteNow(): Promise<void> {
    await this.run(async () => {
      const value = await this.call<{ token: string; expiresAt: number }>('connections.pairs/invite', {})
      this.store.update((state) => {
        state.invite = value.token
        state.inviteExpiresAt = value.expiresAt
        state.notice = null
      })
    })
  }

  private async joinNow(token: string): Promise<void> {
    await this.run(async () => {
      const value = await this.call<{ hostName: string; hostFingerprint: string }>('connections.pairs/join', { token })
      // The pair dialog shows a waiting state for this; no page notice.
      this.store.update((state) => { state.joining = { hostName: value.hostName, fingerprint: value.hostFingerprint, at: Date.now() } })
      await this.refresh()
    })
  }

  private async settle(requestId: string, accept: boolean): Promise<void> {
    await this.run(async () => {
      await this.call(accept ? 'connections.pairs/accept' : 'connections.pairs/deny', { requestId })
      this.setNotice(accept ? 'Device accepted.' : 'Request denied.', 'success')
      // The code that admitted this request is single-use and already
      // consumed on the Host. Drop the cached token so the next "Pair a
      // device" mints a fresh one instead of showing a dead code.
      this.store.update((state) => { state.invite = null; state.inviteExpiresAt = null })
      await this.refresh()
    })
  }

  private async removeNow(deviceId: string): Promise<void> {
    await this.run(async () => {
      await this.call('connections.pairs/remove', { deviceId })
      this.setNotice('Device removed locally.', 'success')
      await this.refresh()
    })
  }

  private async renameNow(deviceId: string, name: string): Promise<void> {
    await this.run(async () => {
      await this.call('connections.pairs/rename', { deviceId, name })
      this.setNotice('Device renamed.', 'success')
      await this.refresh()
    })
  }

  private async setAccessNow(deviceId: string, access: 'full' | 'answer-only'): Promise<void> {
    try {
      await this.call('connections.pairs/access', { deviceId, access })
      this.setNotice(access === 'full' ? 'Agent access set to full control.' : 'Agent access set to answer only.', 'success')
      await this.load()
    } catch (error) {
      this.setNotice(error instanceof Error ? error.message : String(error), 'error')
    }
  }

  private async setDebugNow(deviceId: string, enabled: boolean): Promise<void> {
    try {
      await this.call('connections.pairs/debugAccess', { deviceId, enabled })
      this.setNotice(enabled ? 'Debug access enabled.' : 'Debug access disabled.', 'success')
      await this.load()
    } catch (error) {
      this.setNotice(error instanceof Error ? error.message : String(error), 'error')
    }
  }

  private async setExecModeNow(deviceId: string, mode: 'allow' | 'ask' | 'off'): Promise<void> {
    this.store.update((state) => { state.execModeBusy = deviceId; state.execModeError = null })
    try {
      await this.call('connections.pairs/setExecMode', { deviceId, mode })
      this.store.update((state) => {
        state.execModeBusy = null
        state.pairs = state.pairs.map(pair => pair.deviceId === deviceId ? { ...pair, execMode: mode } : pair)
      })
      await this.load()
    } catch (error) {
      this.store.update((state) => {
        state.execModeBusy = null
        state.execModeError = { deviceId, message: error instanceof Error ? error.message : String(error) }
      })
    }
  }

  private async approveTailnetNow(endpoint: string, name?: string): Promise<void> {
    await this.run(async () => {
      const value = await this.call<{
        status: 'accepted' | 'pending'
        pair?: ConnectionsPair
        hostName?: string
        fingerprint?: string
      }>('connections.pairs/approveTailnet', { endpoint, ...(name === undefined ? {} : { name }) })
      if (value.status === 'pending') {
        this.store.update((state) => {
          state.joining = { hostName: value.hostName ?? name ?? endpoint, fingerprint: value.fingerprint ?? '', at: Date.now() }
        })
      } else {
        this.setNotice('Device approved.', 'success')
      }
      await this.refresh()
    })
  }

  private async rekeyNow(deviceId: string): Promise<void> {
    await this.run(async () => {
      const value = await this.call<{ notified: boolean; message?: string }>('connections.pairs/rekey', { deviceId })
      if (value.notified === false) {
        this.setNotice(value.message ?? 'The peer did not confirm the re-key; the keys were not changed.', 'error')
      } else {
        this.setNotice(value.message ?? 'Key rotated and sent to the peer.', 'success')
      }
      await this.refresh()
    })
  }

  /** Fetch identity, pairs, and pending requests; concurrent mounts share one read. */
  async load(): Promise<void> {
    this.loading ??= this.loadOnce().finally(() => { this.loading = undefined })
    await this.loading
  }

  private async loadOnce(): Promise<void> {
    try {
      await this.refresh()
    } catch {
      // Initial/read failure renders the panel's own `failed` line; an alert
      // here would fight the page's other notices (and is not actionable).
      this.store.update((state) => { state.phase = 'failed'; state.notice = null })
    }
  }

  private discovering = false

  private async refresh(): Promise<void> {
    const base = await this.call<Omit<ConnectionsPairsState, 'phase' | 'invite' | 'inviteExpiresAt' | 'notice' | 'busy' | 'execModeBusy' | 'execModeError' | 'discovered' | 'discoverAvailable'>>(
      'connections.pairs/list', {},
    )
    const pending = await this.call<readonly ConnectionsPending[]>('connections.pairs/pending', {})
    // Searching the network can take seconds; the known devices never wait for it.
    void this.refreshDiscovery()
    const current = this.store.getSnapshot()
    // The waited-for device showing up in the list ends the wait.
    const joining = current.joining !== null
      && base.pairs.some(pair => sameFingerprint(pair.fingerprint, current.joining?.fingerprint ?? ''))
      ? null
      : current.joining
    // The 3 s poll returns the same list most of the time. Writing it anyway
    // re-renders every paired row and can shift the page under the reader, so
    // fold an unchanged read into a no-op.
    const unchanged = current.phase === 'ready'
      && current.deviceId === base.deviceId
      && current.deviceName === base.deviceName
      && current.fingerprint === base.fingerprint
      && sameJsonValue(current.endpoints, base.endpoints)
      && sameJsonValue(current.pairs, base.pairs)
      && sameJsonValue(current.pending, pending)
      && sameJsonValue(current.joining, joining)
    if (unchanged) return
    this.store.update((state) => {
      Object.assign(state, base)
      state.pending = pending
      state.phase = 'ready'
      state.joining = joining
    })
  }

  private async refreshDiscovery(): Promise<void> {
    if (this.discovering) return
    this.discovering = true
    try {
      const raw: unknown = await this.call<unknown>('connections.pairs/discover', {}).catch(() => undefined)
      const discovery: ConnectionsTailnetDiscovery = raw !== null && typeof raw === 'object'
        && Array.isArray((raw as { devices?: unknown }).devices)
        ? raw as ConnectionsTailnetDiscovery
        : { available: false, devices: [] }
      const current = this.store.getSnapshot()
      if (current.discoverAvailable === discovery.available && sameJsonValue(current.discovered, discovery.devices)) return
      this.store.update((state) => {
        state.discovered = discovery.devices
        state.discoverAvailable = discovery.available
      })
    } finally {
      this.discovering = false
    }
  }

  private async run(action: () => Promise<void>): Promise<void> {
    this.store.update((state) => { state.busy = true; state.notice = null })
    try {
      await action()
    } catch (error) {
      this.setNotice(errorText(error), 'error')
    } finally {
      this.store.update((state) => { state.busy = false })
    }
  }

  private setNotice(text: string, tone: 'success' | 'error'): void {
    this.store.update((state) => { state.notice = { text, tone } })
  }

  private async call<T>(endpoint: string, payload: Record<string, unknown>): Promise<T> {
    const base = typeof document === 'undefined' ? 'http://localhost/' : document.baseURI
    const url = new URL(`api/${endpoint}`, base)
    const response = await this.fetchImpl(url, {
      method: 'POST',
      credentials: 'same-origin',
      cache: 'no-store',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        type: 'client-request',
        rpcId: globalThis.crypto.randomUUID(),
        method: endpoint,
        // Generated Remote methods wrap a single `request` parameter; no-arg
        // methods (list/pending) carry an empty args object.
        payload: { args: Object.keys(payload).length === 0 ? {} : { request: payload } },
      }),
    })
    if (!response.ok) throw new Error(`Connections request failed (HTTP ${String(response.status)})`)
    const body = await response.json() as {
      result?: { ok: true; value: T } | { ok: false; error: { message?: string } }
    }
    if (body.result === undefined) throw new Error('Connections request returned no result')
    if (!body.result.ok) throw new Error(body.result.error.message ?? 'Connections request failed')
    return body.result.value
  }
}

/** Compare a full and a short fingerprint form (join returns either). */
export function sameFingerprint(a: string, b: string): boolean {
  const norm = (value: string): string => value.replace(/[^0-9a-f]/gi, '').toLowerCase()
  const x = norm(a)
  const y = norm(b)
  return x !== '' && y !== '' && (x.startsWith(y) || y.startsWith(x))
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** Default reload: a clean re-boot of the authenticated page after a restart. */
function defaultRedirect(url: string): void {
  try { globalThis.location?.assign(url) } catch { /* no window */ }
}

function defaultOrigin(): string {
  try { return globalThis.location?.origin ?? '' } catch { return '' }
}

function defaultReload(): void {
  if (typeof window !== 'undefined') window.location.reload()
}
