/**
 * Host service and anonymous pairing routes for symmetric device pairs.
 *
 * The service exposes the `connections.pairs` Remote namespace (`list`,
 * `invite`, …) to Web, TUI, and CLI. The anonymous HTTP routes under
 * `/api/connections/pair` admit a join only when it carries a live single-use
 * invite nonce and a valid Ed25519 proof; a code alone never grants a pair.
 *
 * @module @deepseek-ai/dsh-api-peer/connections/service
 */

import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Context } from '@deepseek-ai/cordis'
import { Remote, RemoteError, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import Schema from '@deepseek-ai/schemastery'
import { randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { writeFileAtomic } from '@deepseek-ai/dsh-atomic-write'
import {
  fingerprint,
  open,
  rankEndpoints,
  ReplayWindow,
  requestAad,
} from './crypto.ts'
import { readFile, rm } from 'node:fs/promises'
import type {
  ConnectionEndpoint,
  ConnectionsEvent,
  ConnectionsPairView,
  PendingJoin,
} from '../types.ts'
import type { ConnectionsStatus, ConnectionsTailnetDiscovery } from '@deepseek-ai/dsh-connections-contract/types'
import { endpointKindOf, filterEndpoints, hasForwardingHeader, isLocalRequest, isLoopbackSocketAddress, isTailnetHostname, rankConnectionEndpoints } from '@deepseek-ai/dsh-connections-contract'
import { TailnetDiscovery, isTailnetAddress } from './tailnet.ts'
import { PairStore, type PairView } from './store.ts'
import { defaultConnectionsDir, defaultIdentityPath } from './identity.ts'
import { prepareSealedRequest, isSealedRequest } from './transport.ts'
import { DeviceTransport } from './device-transport.ts'
import { PeerClient } from '../client.ts'
import { PEER_WIRE_DESCRIPTORS } from '../wire-schema.ts'
import type { PeerSessionEntry } from '../types.ts'
import type { PeerApprovalAnswerRequest, PeerApprovalAnswerValue, PeerApprovalHostResult, PeerApprovalView } from '../remote-exec/types.ts'
import { ConnectionsSyncEngine, type SyncBundles, type SyncCredentials, type SyncSettings } from './sync/engine.ts'
import { assessCompat, localCompatDescriptor, normalizeCompatDescriptor } from './sync/formats.ts'
import { SYNC_CATEGORIES } from './sync/types.ts'
import type {
  SyncCategoryId,
  SyncLogEntry,
  SyncManifest,
  SyncMode,
  SyncPullRequest,
  SyncPullValue,
  SyncPushRequest,
  SyncPushValue,
  SyncResolution,
  SyncResolveValue,
} from './sync/types.ts'

declare module '@deepseek-ai/dsh-typert-protocol' {
  interface PrincipalMap {
    /** A sealed device-to-device request or stream; may reach only peer/* and peer.exec/*. */
    'peer-sealed': { readonly kind: 'peer-sealed'; readonly deviceId: string }
  }
}

declare module '@deepseek-ai/cordis' {
  interface Events {
    /**
     * One pair's native-execution mode changed. The exec service uses this to
     * refuse new calls and settle pending asks without a restart.
     * @param event - device id and the new mode.
     * @mode emit
     */
    'connections/pair-exec-mode'(event: { readonly deviceId: string; readonly mode: 'allow' | 'ask' | 'off' }): void
    /**
     * One pair was removed locally. Pending exec asks for it end cleanly.
     * @param event - the removed device id.
     * @mode emit
     */
    'connections/pair-removed'(event: { readonly deviceId: string }): void
  }
}

/** The `peer.exec` endpoints a sealed peer may call. */
const PEER_EXEC_ENDPOINTS = [
  'handshake', 'run', 'exec', 'answer', 'pending', 'result', 'fsRead', 'fsWrite', 'fsList', 'fsStat', 'fsGlob', 'fsGrep', 'sysinfo',
] as const

/** Actions a sealed peer principal may invoke. */
function sealedPeerActions(): readonly string[] {
  const peer = PEER_WIRE_DESCRIPTORS.map(descriptor => descriptor.method.replace('.', '/'))
  const exec = PEER_EXEC_ENDPOINTS.map(method => `peer.exec/${method}`)
  // Remote device administration keeps working over sealed plain LAN as it did
  // in 2.80; PeerAdminService.authorize still requires a valid credential and
  // the pairing's full-control (debug) exposure.
  const admin = ['peer.admin/info', 'peer.admin/update', 'peer.admin/restart']
  return [...peer, ...exec, ...admin]
}

/** Service config for the connections plugin. */
export interface ConnectionsConfig {
  readonly connectionsDir?: string
  readonly identityPath?: string
  readonly pairsDir?: string
  /** Endpoint URLs advertised by the Phase 1 status seam, in failover order. */
  readonly endpoints?: readonly string[]
  /** Profile root holding `skills/` and its `.shipped-files.tsv` baseline. */
  readonly profileDir?: string
  /** Receiver/scan root for user skills; defaults to `$DSH_HOME/skills`. */
  readonly skillsRoot?: string
  /** Operator agent skills root; defaults to `~/.agents/skills`. */
  readonly agentsSkillsDir?: string
  /** Tailnet discovery/verification seam; defaults to the real CLI. */
  readonly tailnet?: TailnetDiscovery
}

/** Validated config. */
export const Config = Schema.object({
  connectionsDir: Schema.string(),
  identityPath: Schema.string(),
  pairsDir: Schema.string(),
  endpoints: Schema.array(Schema.string()).default([]),
  profileDir: Schema.string(),
  skillsRoot: Schema.string(),
  agentsSkillsDir: Schema.string(),
})

/** How often the advertised endpoint list is re-read from the status seam. */
const ENDPOINT_REFRESH_MS = 30_000
/** How often paired endpoints are probed for reachability. */
const HEALTH_PROBE_INTERVAL_MS = 30_000
/** Upper bound for the best-effort sealed `/revoke` call on pair removal. */
const REVOKE_NOTIFY_TIMEOUT_MS = 2_000
/** Deadline for one paired host's approval list or answer relay. */
const APPROVAL_HOST_DEADLINE_MS = 3_000

/** Host service backing the `connections` Remote namespace. */
export class ConnectionsService extends TypertRemoteService {
  /** The filesystem pair store. */
  readonly store: PairStore
  private readonly replay = new ReplayWindow()
  private readonly listeners = new Set<(event: ConnectionsEvent) => void>()
  private readonly config: ConnectionsConfig
  private readonly tailnet: TailnetDiscovery
  private advertised: readonly ConnectionEndpoint[] | undefined
  private readonly requests = new Map<string, number[]>()
  private syncEngine: ConnectionsSyncEngine | undefined
  private probing = false
  /** Single-use, time-limited WebSocket upgrade proofs bound to pair and path. */
  private readonly wsProofs = new Map<string, { readonly pairId: string; readonly path: string; readonly expiresAt: number }>()
  /** One in-flight approval aggregation dial per paired host, so dials never overlap. */
  private readonly approvalDials = new Map<string, {
    readonly promise: Promise<PeerApprovalHostResult>
    readonly controller: AbortController
  }>()

  /**
   * @param ctx - owning Host context.
   * @param config - paths and advertised endpoints.
   */
  constructor(ctx: Context, config: ConnectionsConfig = {}) {
    super(ctx, 'connectionsService', { namespace: 'connections.pairs' })
    this.config = config
    this.tailnet = config.tailnet ?? new TailnetDiscovery()
    this.store = new PairStore({
      connectionsDir: config.connectionsDir ?? defaultConnectionsDir(),
      identityPath: config.identityPath ?? defaultIdentityPath(),
      pairsDir: config.pairsDir ?? join(config.connectionsDir ?? defaultConnectionsDir(), 'pairs'),
      endpoints: async () => await this.refreshAdvertised(false),
      port: async () => await this.plainListenerPort(),
      log: (message) => { ctx.logger.warn(message) },
      emit: (event) => {
        this.publish(event)
        if (event.type === 'pair-accepted' && event.deviceId !== undefined) {
          this.syncEngine?.onPairAccepted(event.deviceId)
        }
        if (event.type === 'pair-created' && event.deviceId !== undefined && !this.store.isStickPair(event.deviceId)) {
          void this.syncEngine?.onPairCreated(event.deviceId, event.generation).catch(() => {})
        }
        if (event.type === 'pair-removed' && event.deviceId !== undefined) {
          void this.syncEngine?.forgetPair(event.deviceId).catch(() => {})
        }
      },
    })
    this.syncEngine = acquireSharedEngine(this.store.connectionsDir, () => new ConnectionsSyncEngine({
      connectionsDir: this.store.connectionsDir,
      store: this.store,
      settings: () => ctx.get('settings') as unknown as SyncSettings | undefined,
      credentials: () => (ctx as unknown as { get(key: string): unknown }).get('credentials') as SyncCredentials | undefined,
      skills: {
        ...profileDirOf(config) === undefined ? {} : { profileRoot: profileDirOf(config) },
        userRoot: config.skillsRoot ?? join(dirname(this.store.connectionsDir), 'skills'),
        agentsRoot: config.agentsSkillsDir ?? join(homedir(), '.agents', 'skills'),
      },
      ...config.skillsRoot === undefined ? {} : { skillsRoot: config.skillsRoot },
      bundles: () => (ctx as unknown as { get(key: string): unknown }).get('pluginManager') as SyncBundles | undefined,
      onProgress: (run) => { this.publish({ type: 'sync-progress', deviceId: run.deviceId, run }) },
      // A provider route that lands by sync must become usable on this device
      // without waiting for the hourly catalog pass: announce the model change
      // to UI consumers and ask enpoi-provider-sync for an immediate pass. Both
      // are observer notifications and must never fail the committed apply.
      onProvidersApplied: (providers) => {
        for (const provider of providers) {
          try { ctx.emit('llm/models-updated', provider) } catch (error) { ctx.logger.warn(error) }
        }
        try {
          ;(ctx.emit as unknown as (event: string, arg?: unknown) => void).call(
            ctx, 'enpoi-provider-sync/refresh-requested', providers,
          )
        } catch (error) { ctx.logger.warn(error) }
      },
      log: (level: SyncLogEntry['level'], message: string) => {
        const line = `connections-sync: ${message}`
        if (level === 'error') ctx.logger.error(line)
        else if (level === 'warn') ctx.logger.warn(line)
        else ctx.logger.info(line)
      },
    }))
    ;(ctx.on as unknown as (event: string, listener: (arg: never) => void) => void).call(
      ctx, 'settings/document-updated', ((ns: string) => { this.syncEngine?.onSettingsUpdated(ns) }) as never,
    )
    ;(ctx.on as unknown as (event: string, listener: (arg: never) => void) => void).call(
      ctx, 'credentials/record-updated', ((key: string) => { this.syncEngine?.onCredentialUpdated(String(key)) }) as never,
    )
    ;(ctx.on as unknown as (event: string, listener: (arg: never) => void) => void).call(
      ctx, 'credentials/reference-updated', ((ref: string) => { this.syncEngine?.onCredentialReferenceUpdated(String(ref)) }) as never,
    )
    ctx.effect(() => () => { releaseSharedEngine(this.store.connectionsDir) }, 'connections: sync engine')
    // The plugin is composed once per agent seat, so each seat would otherwise
    // start its own 30 s endpoint and health timers on the same Host. Register
    // with the per-connections-dir timer singleton instead: one sweeping timer
    // per Host, no matter how many seats mount the plugin.
    registerHostTimers(ctx, this)
    // Persist any coalesced pair metadata (last-seen, transport) before the
    // Host tears down; losing it on shutdown would make the next boot show a
    // stale offline row.
    ctx.effect(() => () => { void this.store.flushMetaNow() }, 'connections: pair metadata flush')
  }

  /** The selective-sync engine (state, merge, peer serving). */
  /** Whether the in-process power manager is in light sleep. */
  powerSleeping(): boolean {
    return (this.ctx.get('power') as { state?: string } | undefined)?.state === 'sleeping'
  }

  get sync(): ConnectionsSyncEngine {
    if (this.syncEngine === undefined) throw new Error('connections sync engine is not initialized')
    return this.syncEngine
  }

  /**
   * Whether device-to-device remote access is enabled. The Phase-1
   * `connections` service owns the "Remote connection" switch. When that seam
   * is absent (a CLI-only or standalone peer host) the legacy behaviour is
   * kept, so this defaults to allowed.
   */
  private remoteAllowed(): boolean {
    const phase1 = (this.ctx as unknown as { get(key: string): unknown }).get('connections') as
      { isRemoteEnabled?: () => boolean } | undefined
    if (phase1?.isRemoteEnabled === undefined) return true
    try { return phase1.isRemoteEnabled() } catch { return true }
  }

  /**
   * Admit a sealed peer request at the browser-trust fence. The envelope is
   * still opened and its pair/bearer verified by the sealed middleware and the
   * PeerService; this only lets the request reach them instead of being
   * refused by the generic owner-cookie check before the body is read.
   * @param request - admission headers and target URL.
   * @param peer - the Host-owned transport peer to lend the request.
   * @returns the peer for a sealed `/api/peer` request, else undefined.
   */
  private sealedPeerAdmission<T>(
    request: { readonly headers: unknown; readonly url?: string | undefined },
    peer: T,
  ): T | undefined {
    // Admit the sealed request at the fence even while Remote is off: the
    // `connection/request` middleware below refuses it with the structured
    // `peer/remote-off` 403 before the body is opened. Returning undefined here
    // would let the generic admission answer a plain 401 and hide the reason.
    let pathname = ''
    try { pathname = new URL(request.url ?? '/', 'http://dsh.internal').pathname } catch { return undefined }
    if (!pathname.startsWith('/api/peer/') && !pathname.startsWith('/api/peer.')) return undefined
    if (admissionHeader(request.headers, 'x-enpoi-pair-sealed') !== '1') return undefined
    if (admissionHeader(request.headers, 'x-enpoi-pair-id') === undefined) return undefined
    return peer
  }

  /**
   * Verify and consume one single-use WebSocket upgrade proof bound to the
   * pair and path. Returns the pair id when valid.
   */
  private consumeWsProof(request: { readonly headers: unknown; readonly url?: string | undefined }): string | undefined {
    let pathname = ''
    try { pathname = new URL(request.url ?? '/', 'http://dsh.internal').pathname } catch { return undefined }
    const pairId = admissionHeader(request.headers, 'x-enpoi-pair-id')
    const proof = admissionHeader(request.headers, 'x-enpoi-pair-proof')
    if (pairId === undefined || proof === undefined) return undefined
    const entry = this.wsProofs.get(proof)
    if (entry === undefined) return undefined
    this.wsProofs.delete(proof)
    if (entry.pairId !== pairId || entry.path !== pathname || entry.expiresAt <= Date.now()) return undefined
    return pairId
  }

  /** Mint one single-use, time-limited proof bound to a pair and path. */
  private mintWsProof(pairId: string, path: string): { proof: string; expiresAt: number } {
    const now = Date.now()
    for (const [token, entry] of this.wsProofs) {
      if (entry.expiresAt <= now) this.wsProofs.delete(token)
    }
    const proof = randomBytes(24).toString('base64url')
    const expiresAt = now + 30_000
    this.wsProofs.set(proof, { pairId, path, expiresAt })
    return { proof, expiresAt }
  }

  /** The clear refusal used everywhere device-to-device is gated. */
  private remoteOffError(): RemoteError {
    return new RemoteError(
      'peer/forbidden',
      `Remote connection is off on ${this.store.identity().name}`,
      { reason: 'remote-connection-off' },
    )
  }

  /** Refuse a Remote initiator when the switch is off. */
  private assertRemoteAllowed(): void {
    if (!this.remoteAllowed()) throw this.remoteOffError()
  }

  /** Endpoints this Host advertises; config wins, then the environment. */
  advertisedEndpoints(): readonly ConnectionEndpoint[] {
    if (this.advertised !== undefined) return this.advertised
    const urls = this.config.endpoints ?? []
    if (urls.length > 0) return urls.map(url => ({ url: stripSlash(url), kind: kindOf(url) }))
    const env = process.env.DSH_CONNECTIONS_ENDPOINTS?.split(',').map(value => value.trim()).filter(Boolean) ?? []
    return env.map(url => ({ url: stripSlash(url), kind: kindOf(url) }))
  }

  /** Real port of the web server's plain HTTP listener, or undefined when unknown. */
  private async plainListenerPort(): Promise<number | undefined> {
    const webServer = (this.ctx as unknown as { get(key: string): unknown }).get('webServer') as
      { readonly protocol?: string; readonly port?: number } | undefined
    if (webServer?.protocol === 'http:' && typeof webServer.port === 'number' && webServer.port > 0) return webServer.port
    const phase1 = (this.ctx as unknown as { get(key: string): unknown }).get('connections') as
      { status?: () => Promise<ConnectionsStatus> } | undefined
    if (phase1?.status !== undefined) {
      try {
        const status = await phase1.status()
        const listener = status.listeners.find(entry => entry.protocol === 'http' && entry.kind !== 'custom')
        if (listener !== undefined && listener.port > 0) return listener.port
      } catch {
        // Fall through to unknown.
      }
    }
    return undefined
  }

  /**
   * Read the Phase-1 status seam and derive the endpoints a peer can dial.
   * Status addresses are already ranked (tailnet first, then LAN, then
   * loopback); loopback stays in the list but ranks last so a same-host join
   * still works while a remote device skips it automatically.
   */
  private async discoverEndpoints(): Promise<readonly ConnectionEndpoint[]> {
    const phase1 = (this.ctx as unknown as { get(key: string): unknown }).get('connections') as
      { status?: () => Promise<ConnectionsStatus> } | undefined
    if (phase1?.status !== undefined) {
      try {
        const rows = endpointsFromStatus(await phase1.status())
        if (rows.length > 0) return rows
      } catch {
        // Fall through to the static config/environment list.
      }
    }
    return this.advertisedEndpoints()
  }

  /**
   * Refresh {@link advertised} from the live status. When the list changes and
   * `announce` is set, every paired device is told over its sealed channel.
   * @param announce - push a change to paired devices.
   * @returns the current endpoint list.
   */
  async refreshAdvertised(announce: boolean): Promise<readonly ConnectionEndpoint[]> {
    const next = await this.discoverEndpoints()
    const changed = this.advertised === undefined || JSON.stringify(next) !== JSON.stringify(this.advertised)
    this.advertised = next
    if (changed && announce) {
      for (const pair of this.store.listPairs()) {
        if (pair.stick === true) continue
        const secret = this.store.secretFor(pair.deviceId)
        if (secret === undefined) continue
        try { await this.notifyEndpoints(pair, secret.sealKey) } catch { /* the peer keeps its last list */ }
      }
      this.publish({ type: 'endpoints-updated' })
    }
    return next
  }

  /**
   * Probe every pair with a sealed, peer-id-checked request. A green dot and
   * last-seen only ever come from this verified answer, never from an
   * unauthenticated same-host ping.
   */
  async probePairs(): Promise<void> {
    if (this.probing) return
    const pairs = this.store.listPairs().filter(pair => pair.stick !== true)
    if (pairs.length === 0) return
    this.probing = true
    try {
      for (const pair of pairs) await this.probePair(pair.deviceId)
      for (const deviceId of Object.keys(this.store.pendingRemovalNotes())) {
        await this.store.retryRemovalNote(deviceId).catch(() => false)
      }
    } finally {
      this.probing = false
    }
    this.publish({ type: 'pair-status' })
  }

  /**
   * Probe one pair immediately and record reachability. Used right after
   * Accept so the inviter verifies the joiner's join-time endpoints rather
   * than trusting that the joiner's announce will arrive.
   * @param deviceId - the paired peer to probe.
   */
  async probePair(deviceId: string): Promise<void> {
    const pair = this.store.listPairs().find(entry => entry.deviceId === deviceId)
    if (pair === undefined || pair.stick === true) return
    const secret = this.store.secretFor(deviceId)
    if (secret === undefined) {
      await this.store.recordProbeFailure(deviceId, 'not paired')
      return
    }
    const identity = this.store.identity()
    const result = await new DeviceTransport({ store: this.store, now: () => Date.now() })
      .probe(pair, identity.deviceId, secret.sealKey)
    if (result.ok) {
      await this.store.recordVerifiedContact(deviceId)
      // The verify reply names the alias this device is known by on the peer;
      // backfilling it fixes legacy pairs without a manual re-pair.
      if (result.remoteAlias !== undefined) await this.store.recordRemoteAlias(deviceId, result.remoteAlias).catch(() => undefined)
      // A probe answered through the grace set means a re-key half-applied;
      // re-send the stored decision so the peer also switches.
      void this.store.retryPendingRekey(deviceId).catch(() => {})
      // A failed endpoint announcement stays pending until delivered.
      void this.store.retryPendingAnnounce(deviceId).catch(() => false)
    } else {
      await this.store.recordProbeFailure(deviceId, result.error ?? 'unreachable', result.remoteOff === true ? { remoteOff: true } : {})
    }
    this.publish({ type: 'pair-status' })
  }

  private publish(event: ConnectionsEvent): void {
    for (const listener of this.listeners) {
      try { listener(event) } catch { /* one bad observer must not stop the rest */ }
    }
    // Forward live run progress to the Host event bus so the Web/TUI consume
    // it without waiting for the 12 s status poll. The forwarded allowlist in
    // `@deepseek-ai/dsh-api-remotes` selects this event for Clients.
    if (event.type === 'sync-progress') {
      try { this.ctx.emit('connections/sync-progress', event) } catch { /* no forwarder mounted (CLI/test) */ }
    }
    if (event.type === 'pair-removed' && event.deviceId !== undefined) {
      try { this.ctx.emit('connections/pair-removed', { deviceId: event.deviceId }) } catch { /* no observer mounted */ }
    }
  }

  /** Identity, advertised endpoints, and paired devices. */
  @Remote('list')
  list(request?: { readonly deviceId?: string }): {
    deviceId: string
    deviceName: string
    fingerprint: string
    endpoints: readonly ConnectionEndpoint[]
    pairs: readonly ConnectionsPairView[]
  } {
    void request
    const identity = this.store.identity()
    const pairs = this.store.listPairs().map(view => toView(view))
    return {
      deviceId: identity.deviceId,
      deviceName: identity.name,
      fingerprint: fingerprintOf(identity.keys.x25519Public, identity.keys.ed25519Public),
      endpoints: this.advertisedEndpoints(),
      pairs,
    }
  }

  /**
   * Pending join confirmations. The optional request makes both wire shapes
   * (`args:{}` and the generated `args:{request:{}}`) valid, so a Web build
   * that always wraps the single request argument is not refused.
   */
  @Remote('pending')
  pending(request?: { readonly deviceId?: string }): readonly PendingJoin[] {
    void request
    return this.store.listPending().map(entry => ({
      ...entry,
      // Poll tokens are bearer secrets for the joiner; never project them to
      // an owner client.
      pollToken: '',
    }))
  }

  /** Create a single-use invite token. */
  @Remote('invite')
  async invite(): Promise<{ token: string; expiresAt: number }> {
    this.assertRemoteAllowed()
    return await this.store.createInvite()
  }

  /** Post a join to the invite's host and return the pending request facts. */
  @Remote('join')
  async join(request: { token: string; endpoints?: readonly ConnectionEndpoint[] }): Promise<{
    requestId: string
    pollToken: string
    expiresAt: number
    hostName: string
    hostFingerprint: string
    endpoint: string
  }> {
    this.assertRemoteAllowed()
    if (typeof request.token !== 'string') throw new RemoteError('gateway/bad-request', 'join requires a token', {})
    const result = await this.store.join(request.token, request.endpoints)
    // The joiner has no UI loop of its own: settle the request here and write
    // the pair the moment the other device accepts, so both sides list each
    // other without a manual refresh.
    void this.pollJoinUntilSettled(result)
    return result
  }

  /** Poll one accepted/denied request in the background; emits the outcome. */
  private async pollJoinUntilSettled(join: {
    requestId: string
    pollToken: string
    expiresAt: number
    endpoint: string
  }): Promise<void> {
    // Poll until the pending request's own lifetime ends (the invite expiry,
    // which the operator sees). Capping this at two minutes silently stranded
    // a request the inviter accepted later but before the code expired.
    const deadline = join.expiresAt
    while (Date.now() < deadline) {
      await new Promise<void>((resolve) => { setTimeout(resolve, 2_000).unref?.() })
      try {
        const result = await this.store.pollJoin(join.endpoint, join.requestId, join.pollToken)
        if (result.status === 'pending') continue
        this.publish({
          type: result.status === 'accepted' ? 'pair-accepted' : `join-${result.status}`,
          requestId: join.requestId,
          ...result.view === undefined ? {} : { deviceId: result.view.deviceId },
        })
        if (result.status === 'accepted' && result.view !== undefined) {
          this.syncEngine?.onPairAccepted(result.view.deviceId)
          // Send this joiner's current endpoints to the inviter so neither
          // side keeps the snapshot captured at join time.
          void this.store.announceEndpoints(result.view.deviceId).catch(() => false)
        }
        return
      } catch {
        // The host may still be restarting; keep trying until the deadline.
      }
    }
  }

  /** Poll one join; callers repeat until the status settles. */
  @Remote('joinPoll')
  async joinPoll(request: { endpoint: string; requestId: string; pollToken: string }): Promise<{
    status: 'pending' | 'accepted' | 'denied' | 'expired'
    pair?: ConnectionsPairView
  }> {
    const result = await this.store.pollJoin(request.endpoint, request.requestId, request.pollToken)
    if (result.status === 'accepted' && result.view !== undefined) {
      // A manual/CLI-driven poll completes the same way as the background
      // loop: push the joiner's current endpoints back to the inviter.
      void this.store.announceEndpoints(result.view.deviceId).catch(() => false)
    }
    return { status: result.status, ...(result.view === undefined ? {} : { pair: toView(result.view) }) }
  }

  /** Accept one pending join and write the local pair entry. */
  @Remote('accept')
  async accept(request: { requestId: string }): Promise<{ pair?: ConnectionsPairView }> {
    const result = await this.store.answerJoin(request.requestId, true)
    if (result === undefined) return {}
    // Announce this Host's current endpoints to the new pair. The accept
    // response already carries them; this sealed push is the second half of
    // "both directions" and refreshes a pair that existed with stale addresses.
    void this.store.announceEndpoints(result.deviceId, this.advertisedEndpoints()).catch(() => false)
    // The inviter trusts the joiner's join-time endpoint list, but must prove
    // it itself: probe the joiner's addresses now so the UI shows the actual
    // transport instead of waiting for a later announce.
    void this.probePair(result.deviceId).catch(() => {})
    await this.syncEngine?.onPairCreated(result.deviceId, result.view.generation)
    return { pair: toView(result.view) }
  }

  /** Deny one pending join. */
  @Remote('deny')
  async deny(request: { requestId: string }): Promise<{ ok: true }> {
    await this.store.answerJoin(request.requestId, false)
    return { ok: true }
  }

  /** Remove one pair locally, immediately. */
  @Remote('remove')
  async remove(request: { deviceId: string }): Promise<{ removed: boolean }> {
    return { removed: await this.removePairAndNotify(request.deviceId) }
  }

  /**
   * Remove one pair locally and tell the peer best effort. Local removal always
   * succeeds; the sealed `/revoke` call is bounded and its failure is ignored.
   * Stick pairs carry no credentials and are never notified.
   */
  private async removePairAndNotify(deviceId: string): Promise<boolean> {
    const view = this.store.listPairs().find(pair => pair.deviceId === deviceId)
    const secret = this.store.secretFor(deviceId)
    const removed = await this.store.removePair(deviceId)
    if (removed) await this.syncEngine?.forgetPair(deviceId)
    if (removed && view !== undefined && view.stick !== true && secret !== undefined) {
      try {
        const told = await this.store.postSealed(
          view,
          '/api/connections/pair/revoke',
          this.store.identity().deviceId,
          secret.sealKey,
          {},
          { timeoutMs: REVOKE_NOTIFY_TIMEOUT_MS, record: false },
        )
        if (told) await this.store.clearRemovalNote(deviceId)
      } catch {
        // Best effort: the peer may be offline; the removal note stays until told.
      }
    }
    return removed
  }

  /**
   * Find harnesses on the user's own tailnet (same Tailscale user, online,
   * untagged, not shared) that are not paired yet. Returns available=false
   * when Tailscale is missing or fails, so the UI behaves as before.
   */
  @Remote('discover')
  async discover(): Promise<ConnectionsTailnetDiscovery> {
    if (!this.remoteAllowed()) return { available: false, devices: [] }
    const localPort = await this.plainListenerPort()
    const result = await this.tailnet.discover(localPort === undefined ? {} : { localPort })
    if (!result.available) return { available: false, devices: [] }
    const pairedIds = new Set<string>()
    const pairedEndpoints = new Set<string>()
    for (const pair of this.store.listPairs()) {
      pairedIds.add(pair.deviceId)
      for (const endpoint of pair.endpoints) pairedEndpoints.add(endpoint.url.replace(/\/$/u, ''))
    }
    const devices = result.devices.filter(device =>
      (device.deviceId === undefined || !pairedIds.has(device.deviceId))
      && !pairedEndpoints.has(device.endpoint.replace(/\/$/u, '')))
    return { available: true, devices }
  }

  /**
   * Approve one discovered tailnet device. The peer verifies this device
   * through Tailscale and either accepts immediately or queues a normal
   * pending request for its operator.
   */
  @Remote('approveTailnet')
  async approveTailnet(request: { endpoint: string; name?: string }): Promise<{
    status: 'accepted' | 'pending'
    pair?: ConnectionsPairView
    hostName?: string
    fingerprint?: string
  }> {
    this.assertRemoteAllowed()
    if (typeof request.endpoint !== 'string' || request.endpoint === '') {
      throw new RemoteError('gateway/bad-request', 'approveTailnet requires an endpoint', {})
    }
    let url: URL
    try {
      url = new URL(request.endpoint)
    } catch {
      throw new RemoteError('gateway/bad-request', 'approveTailnet endpoint must be a URL', {})
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      throw new RemoteError('gateway/bad-request', 'approveTailnet endpoint must be http or https', {})
    }
    if (!isTailnetHostname(url.hostname)) {
      throw new RemoteError('gateway/bad-request', 'approveTailnet only pairs devices on your tailnet', {})
    }
    const result = await this.store.approveTailnet(request.endpoint, request.name)
    if (result.status === 'pending' && result.requestId !== undefined && result.pollToken !== undefined && result.expiresAt !== undefined) {
      void this.pollJoinUntilSettled({
        requestId: result.requestId,
        pollToken: result.pollToken,
        expiresAt: result.expiresAt,
        endpoint: result.endpoint,
      })
    }
    return {
      status: result.status,
      ...(result.view === undefined ? {} : { pair: toView(result.view) }),
      hostName: result.hostName,
      fingerprint: result.fingerprint,
    }
  }

  /** Rename one pair's local alias. */
  @Remote('rename')
  async rename(request: { deviceId: string; name: string }): Promise<{ pair: ConnectionsPairView }> {
    const view = await this.store.renamePair(request.deviceId, request.name)
    // The renamed alias is what the peer must present when calling back, so
    // push it over the sealed control channel; a rename that never reaches a
    // sleeping peer is repaired by the next probe/announce.
    void this.store.announceEndpoints(view.deviceId).catch(() => false)
    return { pair: toView(view) }
  }

  /**
   * Set one pair's agent *control* access: `full` maps to the full-control
   * `debug` exposure value (settings, models, sessions, follow, asks, exec,
   * sync); `answer-only` narrows it back to dialogue. This does not touch the
   * separate transparency flag, which is `debugAccess` below.
   */
  @Remote('access')
  async access(request: { deviceId: string; access: 'full' | 'answer-only' }): Promise<{ pair: ConnectionsPairView }> {
    const access = request.access === 'answer-only' ? 'answer-only' : request.access === 'full' ? 'debug' : undefined
    if (access === undefined) throw new RemoteError('gateway/bad-request', 'access must be full or answer-only', {})
    return { pair: toView(await this.store.setPairExposure(request.deviceId, access)) }
  }

  /**
   * Set one pair's native-execution mode (`allow`, `ask`, or `off`). Owner
   * only: a paired device can never change its own policy. The value is saved
   * atomically in the pair's `exec.mode` and applied without a restart.
   */
  @Remote('setExecMode')
  async setExecMode(request: { deviceId: string; mode: 'allow' | 'ask' | 'off' }): Promise<{ pair: ConnectionsPairView }> {
    this.requireOwner()
    if (typeof request?.deviceId !== 'string' || request.deviceId === '') {
      throw new RemoteError('gateway/bad-request', 'setExecMode requires a deviceId', {})
    }
    if (request.mode !== 'allow' && request.mode !== 'ask' && request.mode !== 'off') {
      throw new RemoteError('gateway/bad-request', 'mode must be allow, ask, or off', {})
    }
    const view = await this.store.setPairExecMode(request.deviceId, request.mode)
    try { this.ctx.emit('connections/pair-exec-mode', { deviceId: request.deviceId, mode: request.mode }) } catch { /* no observer mounted */ }
    return { pair: toView(view) }
  }

  /**
   * Enable or disable one pair's transparency debug surface, independent of
   * control access. Off (the default) keeps `peer.debug*`, captured request
   * bodies, and assistant-stream extras refused with a clear instruction.
   */
  @Remote('debugAccess')
  async debugAccess(request: { deviceId: string; enabled: boolean }): Promise<{ pair: ConnectionsPairView }> {
    if (typeof request.enabled !== 'boolean') {
      throw new RemoteError('gateway/bad-request', 'debugAccess requires enabled: boolean', {})
    }
    return { pair: toView(await this.store.setPairDebug(request.deviceId, request.enabled)) }
  }

  /**
   * Rotate one pair's sealing key and both directional bearers. The new
   * material is sent to the peer sealed with the old key; a peer that cannot
   * be reached keeps failing closed until the operator re-pairs.
   */
  @Remote('rekey')
  async rekey(request: { deviceId: string }): Promise<{ pair: ConnectionsPairView; notified: boolean; message: string }> {
    this.assertRemoteAllowed()
    const entry = this.store.secretFor(request.deviceId)
    if (entry === undefined) throw new RemoteError('gateway/bad-request', 'device is not paired', {})
    const newSecrets = {
      sealKey: randomBytes(32).toString('base64url'),
      outboundToken: randomBytes(32).toString('base64url'),
      inboundToken: randomBytes(32).toString('base64url'),
    }
    let notified = false
    try {
      notified = await this.notifyRekey(request.deviceId, entry.sealKey, newSecrets)
    } catch {
      notified = false
    }
    const view = this.store.listPairs().find(pair => pair.deviceId === request.deviceId)
    if (view === undefined) throw new RemoteError('gateway/internal', 'pair disappeared after re-key', {})
    // Two-phase: switch locally only after the peer acknowledged storing the
    // new set. A peer that is offline keeps the old keys valid and nothing
    // changes on this side either.
    if (!notified) {
      return {
        pair: toView(view),
        notified: false,
        message: `Could not reach ${view.name}; the keys were not changed. Try again when it is online.`,
      }
    }
    await this.store.rewriteSecrets(request.deviceId, newSecrets, { keepPrevious: true })
    const updated = this.store.listPairs().find(pair => pair.deviceId === request.deviceId)
    if (updated === undefined) throw new RemoteError('gateway/internal', 'pair disappeared after re-key', {})
    return { pair: toView(updated), notified: true, message: 'Key rotated and sent to the peer.' }
  }

  /**
   * Replace the advertised endpoint list and push it to every paired device.
   * The sender's new list is stored before the pushes start, so a peer that is
   * unreachable simply keeps the previous list until the next change.
   */
  /**
   * Owner-only proxy for one paired device's own Session discovery. The browser
   * cannot dial a peer directly; this route reads through the stored pair
   * credentials and returns the same compact rows `peer.sessions` serves, so
   * Connections can show a device's sessions without exposing secrets.
   * @param request - paired device id and optional query/cursor/limit.
   * @returns the peer's device name, access policy, and one page of sessions.
   */
  @Remote('peerSessions')
  async peerSessions(request: {
    readonly deviceId: string
    readonly query?: string
    readonly cursor?: string
    readonly limit?: number
  }): Promise<{
    readonly device: string
    readonly access: string
    readonly sessions: readonly PeerSessionEntry[]
    readonly nextCursor?: string
  }> {
    this.requireOwner()
    if (typeof request?.deviceId !== 'string' || request.deviceId === '') {
      throw new RemoteError('gateway/bad-request', 'peerSessions requires a deviceId', {})
    }
    const connected = await this.connectPeer(request.deviceId)
    const { client, endpoint } = connected
    // A symmetric pair stores a different alias on each side: the peer knows
    // this device by `remoteAlias`, never by our local alias for the peer.
    // Legacy pairs have no remoteAlias yet, so learn it from the sealed verify
    // exchange once, then retry candidates on a `peer/not-paired` refusal and
    // persist whichever the peer accepts.
    await this.store.ensureRemoteAlias(request.deviceId).catch(() => undefined)
    const candidates = this.store.remoteAliasCandidates(request.deviceId)
    let lastError: unknown
    for (const alias of candidates) {
      try {
        const value = await client.sessions({
          alias: alias as never,
          ...(request.query === undefined ? {} : { query: request.query }),
          ...(request.cursor === undefined ? {} : { cursor: request.cursor }),
          ...(request.limit === undefined ? {} : { limit: request.limit }),
        })
        await this.store.recordRemoteAlias(request.deviceId, alias).catch(() => undefined)
        return value
      } catch (error) {
        const code = (error as { readonly code?: unknown } | null | undefined)?.code
        if (code === 'peer/not-paired') {
          lastError = error
          continue
        }
        throw new RemoteError(
          'peer/target-unreachable',
          error instanceof Error ? error.message : String(error),
          { endpoint },
          { cause: error },
        )
      }
    }
    throw new RemoteError(
      'peer/target-unreachable',
      lastError instanceof Error ? lastError.message : 'peer refused every known caller alias',
      { endpoint },
      lastError === undefined ? undefined : { cause: lastError },
    )
  }

  /** Whether any paired device is a full-access owner device. */
  hasFullAccessPairs(): boolean {
    return this.store.listPairs().some(isFullAccessPairView)
  }

  /**
   * Owner-only aggregation of pending session asks from every full-access
   * paired host. A restricted pairing, worker, or USB stick is skipped: it
   * must never receive requests belonging to other chats. Each host reports
   * its own outcome so the caller can keep cached cards while it is offline
   * and drop them on an authoritative answer or refusal.
   * @returns one outcome per full-access paired host.
   */
  async listPeerApprovals(): Promise<readonly PeerApprovalHostResult[]> {
    const pairs = this.store.listPairs().filter(isFullAccessPairView)
    if (pairs.length === 0) return []
    const results = await Promise.all(pairs.map(pair => this.listPeerApprovalsForHost(pair)))
    return results.sort((left, right) => left.host.localeCompare(right.host) || left.deviceId.localeCompare(right.deviceId))
  }

  /** One host's approval list, reusing an in-flight dial so dials never overlap. */
  private listPeerApprovalsForHost(pair: PairView): Promise<PeerApprovalHostResult> {
    let entry = this.approvalDials.get(pair.deviceId)
    if (entry === undefined) {
      const controller = new AbortController()
      const promise = this.dialPeerApprovals(pair, controller.signal)
      entry = { promise, controller }
      this.approvalDials.set(pair.deviceId, entry)
      const current = entry
      void promise.finally(() => {
        if (this.approvalDials.get(pair.deviceId) === current) this.approvalDials.delete(pair.deviceId)
      })
    }
    const current = entry
    return new Promise<PeerApprovalHostResult>((resolve) => {
      let settled = false
      const finish = (result: PeerApprovalHostResult): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve(result)
      }
      const timer = setTimeout(() => {
        current.controller.abort()
        finish({ deviceId: pair.deviceId, host: pair.name, outcome: 'offline' })
      }, APPROVAL_HOST_DEADLINE_MS)
      timer.unref()
      void current.promise.then(finish, () => { finish({ deviceId: pair.deviceId, host: pair.name, outcome: 'offline' }) })
    })
  }

  /** Dial one host once and classify its answer, refusal, or unreachability. */
  private async dialPeerApprovals(pair: PairView, signal: AbortSignal): Promise<PeerApprovalHostResult> {
    const offline = (): PeerApprovalHostResult => ({ deviceId: pair.deviceId, host: pair.name, outcome: 'offline' })
    const aborted = (): boolean => signal.aborted
    try {
      const { client } = await this.connectPeer(pair.deviceId)
      await this.store.ensureRemoteAlias(pair.deviceId, signal).catch(() => undefined)
      if (aborted()) return offline()
      for (const alias of this.store.remoteAliasCandidates(pair.deviceId)) {
        if (aborted()) return offline()
        try {
          const value = await client.invokeNamespace<{ readonly approvals?: readonly PeerApprovalView[] }>(
            'peer', 'approvals', { alias }, signal,
          )
          const approvals = (value.approvals ?? []).map(view => ({
            ...view, source: 'remote' as const, host: pair.name, deviceId: pair.deviceId,
          }))
          await this.store.recordRemoteAlias(pair.deviceId, alias).catch(() => undefined)
          return { deviceId: pair.deviceId, host: pair.name, outcome: 'answered', approvals }
        } catch (error) {
          if (aborted()) return offline()
          const code = (error as { readonly code?: unknown } | null | undefined)?.code
          if (code === 'peer/not-paired') continue
          if (code === 'peer/target-unreachable') return offline()
          if (code === 'peer/forbidden' || code === 'peer/remote-off') {
            return { deviceId: pair.deviceId, host: pair.name, outcome: 'refused' }
          }
          // An older host without `peer.approvals` is unsupported.
          return { deviceId: pair.deviceId, host: pair.name, outcome: 'unsupported' }
        }
      }
      return { deviceId: pair.deviceId, host: pair.name, outcome: 'refused' }
    } catch {
      return offline()
    }
  }

  /**
   * Owner-only relay of one answer to the full-access paired host that owns a
   * remote ask. The answer is marked `userConfirmed: true` because a human
   * answered on this device's owner surface. A host that cannot be reached
   * within the deadline returns `reason: 'unreachable'`, distinct from an ask
   * that was already settled.
   * @param request - ask id, outcome or question answers, and the owning host.
   * @returns whether the host accepted the answer.
   */
  async answerPeerApproval(request: PeerApprovalAnswerRequest & {
    readonly sessionId?: string
    readonly deviceId?: string
    readonly host?: string
  }): Promise<PeerApprovalAnswerValue> {
    const pair = this.store.listPairs().find(candidate =>
      candidate.deviceId === request.deviceId
      || (request.host !== undefined && candidate.name === request.host))
    if (pair === undefined || !isFullAccessPairView(pair)) {
      return { accepted: false, askId: request.askId, reason: 'refused' }
    }
    if (request.sessionId === undefined || request.sessionId === '') {
      return { accepted: false, askId: request.askId, reason: 'refused' }
    }
    const answer = request.outcome !== undefined
      ? { kind: 'approval' as const, outcome: request.outcome }
      : request.answers === undefined ? undefined : { kind: 'question' as const, answer: request.answers }
    if (answer === undefined) return { accepted: false, askId: request.askId, reason: 'refused' }
    const controller = new AbortController()
    const timer = setTimeout(() => { controller.abort() }, APPROVAL_HOST_DEADLINE_MS)
    timer.unref()
    const unreachable = (): PeerApprovalAnswerValue => ({ accepted: false, askId: request.askId, reason: 'unreachable' })
    const refused = (): PeerApprovalAnswerValue => ({ accepted: false, askId: request.askId, reason: 'refused' })
    const aborted = (): boolean => controller.signal.aborted
    const failure = (error: unknown): PeerApprovalAnswerValue => {
      if (aborted()) return unreachable()
      const code = (error as { readonly code?: unknown } | null | undefined)?.code
      if (code === 'peer/conflict' || code === 'peer/not-found') {
        return { accepted: false, askId: request.askId, reason: 'already-settled' }
      }
      if (code === 'peer/target-unreachable' || code === undefined) return unreachable()
      return refused()
    }
    try {
      const { client } = await this.connectPeer(pair.deviceId)
      await this.store.ensureRemoteAlias(pair.deviceId, controller.signal).catch(() => undefined)
      if (aborted()) return unreachable()
      const identity = this.store.identity()
      const participant = { kind: 'peer' as const, name: identity.name, device: identity.deviceId }
      const requestId = `owner-answer-${request.askId}`
      for (const alias of this.store.remoteAliasCandidates(pair.deviceId)) {
        if (aborted()) return unreachable()
        try {
          const value = await client.invokeNamespace<{ readonly accepted?: boolean }>('peer', 'answer', {
            target: { kind: 'session', sessionId: request.sessionId },
            participant,
            askId: request.askId,
            requestId,
            answer,
            userConfirmed: true,
          }, controller.signal)
          await this.store.recordRemoteAlias(pair.deviceId, alias).catch(() => undefined)
          return { accepted: value.accepted === true, askId: request.askId }
        } catch (error) {
          if (aborted()) return unreachable()
          const code = (error as { readonly code?: unknown } | null | undefined)?.code
          if (code === 'peer/not-paired') continue
          return failure(error)
        }
      }
      return refused()
    } catch (error) {
      return failure(error)
    } finally {
      clearTimeout(timer)
    }
  }

  /**
   * Dial one paired device through its stored credentials. Callers are owner
   * Remote methods or the owner-only HTTP follow route; no secret leaves this
   * process.
   * @param deviceId - paired device id.
   * @returns the connected client and the pair secret used to address it.
   */
  private async connectPeer(deviceId: string): Promise<{
    readonly client: PeerClient
    readonly secret: NonNullable<ReturnType<PairStore['secretFor']>>
    readonly endpoint: string
  }> {
    const pair = this.store.listPairs().find(candidate => candidate.deviceId === deviceId)
    if (pair === undefined) throw new RemoteError('gateway/bad-request', 'no such paired device', {})
    const secret = this.store.secretFor(pair.deviceId)
    // Start at the address that answered last, so a blocked first address does
    // not cost its connect timeout on every call.
    const ranked = rankConnectionEndpoints(pair.endpoints, {
      ...pair.reachability,
      ...(pair.activeTransport === undefined ? {} : { [pair.activeTransport.url]: true }),
    })
    const endpoint = ranked[0]?.url
    if (secret === undefined || endpoint === undefined) {
      throw new RemoteError('gateway/bad-request', 'this pairing has no transport credentials yet', {})
    }
    const identity = this.store.identity()
    const localPort = await this.store.localPort()
    const client = new PeerClient({
      endpoint,
      endpoints: ranked.slice(1).map(entry => entry.url),
      device: identity.name,
      peerName: pair.name,
      outboundToken: secret.outboundToken,
      seal: { pairId: identity.deviceId, sealKey: secret.sealKey },
      localEndpoints: async () => await this.store.currentEndpoints(),
      ...(localPort === undefined ? {} : { localPort }),
      onPeerEndpoints: async (learned) => {
        await this.store.updateEndpoints(
          pair.deviceId,
          learned.map(entry => ({ url: entry.url, kind: endpointKindOf(entry.url) })),
          undefined,
          { allowLoopback: endpointKindOf(endpoint) === 'loopback' },
        )
      },
    })
    return { client, secret, endpoint }
  }

  /**
   * Owner-only HTTP seam for one paired device's live Session follow. The
   * browser cannot open the peer's own Remote mux, so this route dials the
   * peer with the stored pair credentials and relays its `peer.follow` frames
   * as newline-delimited JSON. It is registered as an exact `/api` route (the
   * carrier admits only owner Peers), never as a client namespace mount.
   * @param request - JSON body `{ deviceId, sessionId }`.
   * @returns `application/x-ndjson` stream of PeerFollowFrame values, or a JSON error.
   */
  private async peerFollowRoute(request: Request): Promise<Response> {
    let body: unknown
    try {
      body = await request.json()
    } catch {
      return routeJson(400, { error: 'request body must be JSON' })
    }
    const record = body !== null && typeof body === 'object' && !Array.isArray(body)
      ? body as Record<string, unknown>
      : {}
    const deviceId = typeof record['deviceId'] === 'string' ? record['deviceId'] : ''
    const sessionId = typeof record['sessionId'] === 'string' ? record['sessionId'] : ''
    if (deviceId === '' || sessionId === '') {
      return routeJson(400, { error: 'peerFollow requires deviceId and sessionId' })
    }
    let connected: Awaited<ReturnType<ConnectionsService['connectPeer']>>
    try {
      connected = await this.connectPeer(deviceId)
    } catch (error) {
      return routeJson(404, { error: error instanceof Error ? error.message : String(error) })
    }
    const { client } = connected
    const abort = new AbortController()
    const onAbort = (): void => { abort.abort() }
    request.signal.addEventListener('abort', onAbort, { once: true })
    const frames = client.follow({ target: { kind: 'session', sessionId: sessionId as never } }, abort.signal)
    const encoder = new TextEncoder()
    const stream = new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          const next = await frames.next()
          if (next.done) {
            controller.close()
            return
          }
          controller.enqueue(encoder.encode(`${JSON.stringify(next.value)}\n`))
        } catch (error) {
          if (abort.signal.aborted) {
            controller.close()
            return
          }
          const code = (error as { readonly code?: unknown }).code
          const message = error instanceof Error ? error.message : String(error)
          controller.enqueue(encoder.encode(`${JSON.stringify({
            type: 'error',
            ...(typeof code === 'string' ? { code } : {}),
            message,
          })}\n`))
          controller.close()
        }
      },
      cancel() {
        abort.abort()
      },
    })
    return new Response(stream, {
      headers: {
        'content-type': 'application/x-ndjson; charset=utf-8',
        'cache-control': 'no-store',
        'x-accel-buffering': 'no',
      },
    })
  }

  @Remote('advertise')
  async advertise(request: { endpoints: readonly ConnectionEndpoint[] }): Promise<{ updated: number }> {
    this.assertRemoteAllowed()
    this.advertised = request.endpoints.map(endpoint => ({ url: endpoint.url, kind: endpoint.kind }))
    let updated = 0
    for (const pair of this.store.listPairs()) {
      const secret = this.store.secretFor(pair.deviceId)
      if (secret === undefined) continue
      try {
        if (await this.notifyEndpoints(pair, secret.sealKey)) updated += 1
      } catch {
        // Best effort: the peer keeps its last known list.
      }
    }
    this.publish({ type: 'endpoints-updated' })
    return { updated }
  }

  // ── Selective sync (Phase 3) ─────────────────────────────────────────────

  // The owner-authenticated `connections/sync.*` Remote surface lives on the
  // Phase-1 `connections` service (packages/host/connections) so each Remote
  // namespace keeps one provider. The engine stays here and is reached through
  // the public `sync` getter; only the peer-to-peer gates below are exposed.

  /** Peer gate: `sync.manifest` with a caller already authenticated as a user pair. */
  serveSyncManifest(callerDeviceId: string): Promise<SyncManifest> {
    return this.sync.serveManifest(callerDeviceId)
  }

  /** Peer gate: `sync.pull`. */
  serveSyncPull(callerDeviceId: string, request: SyncPullRequest): Promise<SyncPullValue> {
    return this.sync.servePull(callerDeviceId, request)
  }

  /** Peer gate: `sync.push`. */
  serveSyncPush(callerDeviceId: string, request: SyncPushRequest): Promise<SyncPushValue> {
    return this.sync.servePush(callerDeviceId, request)
  }

  /** Peer gate: `sync.resolve` — one shared conflict decision. */
  serveSyncResolve(callerDeviceId: string, resolution: SyncResolution): Promise<SyncResolveValue> {
    return this.sync.serveResolve(callerDeviceId, resolution)
  }

  /** Refuse a method that reads or writes device credentials to non-owner peers. */
  private requireOwner(): void {
    if (this.ctx.invocation?.peer.principal.kind !== 'owner') {
      throw new RemoteError('peer/forbidden', 'only the owner device may proxy peer sessions', { reason: 'owner-only' })
    }
  }

  private async notifyEndpoints(view: PairView, _sealKey: string): Promise<boolean> {
    // The store owns the send path so a CLI-only inviter (no Host service)
    // announces the same list after it accepts a request.
    return await this.store.announceEndpoints(view.deviceId, this.advertisedEndpoints())
  }

  /**
   * POST one sealed control message to a peer, trying its reachable endpoints
   * in rank order. Endpoint changes are announced this way; a single
   * unreachable served MagicDNS name must not stop the LAN/loopback route.
   */
  private async postSealed(
    view: PairView | undefined,
    path: string,
    identityId: string,
    sealKey: string,
    payload: unknown,
  ): Promise<boolean> {
    // The store owns the one ranked device transport; re-key and endpoint
    // announcements share it with sync and every other peer call.
    return await this.store.postSealed(view, path, identityId, sealKey, payload)
  }

  /** Live pair events for Web/TUI. */
  @Remote({ name: 'watch', mode: 'stream' })
  async *watch(signal: AbortSignal): AsyncIterable<ConnectionsEvent> {
    const queue: ConnectionsEvent[] = []
    let wake: (() => void) | undefined
    const listener = (event: ConnectionsEvent): void => {
      queue.push(event)
      wake?.()
    }
    this.listeners.add(listener)
    try {
      while (!signal.aborted) {
        if (queue.length === 0) {
          await new Promise<void>((resolve) => {
            wake = resolve
            signal.addEventListener('abort', () => { resolve() }, { once: true })
          })
          wake = undefined
        }
        const next = queue.shift()
        if (next !== undefined) yield next
      }
    } finally {
      this.listeners.delete(listener)
    }
  }

  private async notifyRekey(
    deviceId: string,
    oldSealKey: string,
    next: { sealKey: string; outboundToken: string; inboundToken: string },
  ): Promise<boolean> {
    const view = this.store.listPairs().find(pair => pair.deviceId === deviceId)
    // The receiver looks the pair up by the *sender's* device id (the header and
    // the AAD), exactly like endpoint updates. Sending our own peer's id made
    // the receiver resolve the wrong entry (or none), so the re-key never landed.
    const identity = this.store.identity()
    return await this.postSealed(view, '/api/connections/pair/rekey', identity.deviceId, oldSealKey, next)
  }

  /**
   * Mount the anonymous pairing routes and the sealed peer middleware.
   * @param ctx - Host context with an optional webServer.
   */
  mount(ctx: Context): void {
    interface WebServerHost {
      readonly webServer: { register(route: unknown): () => void }
      effect(fn: () => unknown, label?: string): () => void
    }
    interface AdmissionRequest {
      readonly headers: unknown
      readonly url?: string | undefined
    }
    interface SealedPeerScope {
      readonly signal: { readonly aborted: boolean }
      dispose(): Promise<void>
    }
    interface ConnectionAdmissionHost {
      createPeer(options: { readonly principal: { readonly kind: string; readonly deviceId?: string }; readonly interactions?: 'none' }): SealedPeerScope
      readonly authentication: {
        register(provider: { authenticate(request: AdmissionRequest): SealedPeerScope | undefined }): () => Promise<void>
      }
      /** Exact fetch routes below `/api`; the carrier admits only owner Peers. */
      readonly fetch: {
        register(route: {
          readonly path: string
          readonly methods: readonly ('GET' | 'HEAD' | 'POST')[]
          readonly requestBody: 'buffered' | 'streaming'
          readonly fetch: (request: Request) => Promise<Response>
        }): () => Promise<void>
      }
    }
    interface ConnectionScope extends WebServerHost {
      readonly connection: ConnectionAdmissionHost
      readonly 'connection.authentication': {
        register(provider: { authenticate(request: AdmissionRequest): SealedPeerScope | undefined }): () => Promise<void>
      }
    }
    // A sealed `/api/peer` call carries its whole credential inside the
    // encrypted envelope, so the generic `/api` admission cannot know it is
    // authenticated until the sealed middleware decrypts the body. Admit those
    // requests with a Host-owned peer here; the `connection/request` middleware
    // immediately below verifies the pair seal and restores the bearer, and the
    // PeerService still authenticates the pair before any method runs. Without
    // this, a plain-HTTP LAN peer call is refused `401 unauthorized` before
    // the seal is ever opened. The synthetic peer carries no user authority of
    // its own beyond the owner transport slot.
    ;(ctx.inject as unknown as (deps: string[], fn: (scope: ConnectionScope) => void) => void)
      .call(ctx, ['connection', 'connection.authentication'], (connectionCtx) => {
        const connection = connectionCtx.connection
        const authentication = connectionCtx['connection.authentication']
        const sealedPeer = connection.createPeer({ principal: { kind: 'peer-sealed', deviceId: 'sealed' }, interactions: 'none' })
        const sealedPeers = new Set<SealedPeerScope>([sealedPeer])
        connectionCtx.effect(() => () => {
          for (const peer of sealedPeers) void peer.dispose()
          sealedPeers.clear()
        }, 'connections: sealed peer admission')
        const createSealedPeer = (deviceId: string, request: AdmissionRequest): SealedPeerScope => {
          const peer = connection.createPeer({ principal: { kind: 'peer-sealed', deviceId }, interactions: 'none' })
          sealedPeers.add(peer)
          const socket = (request as { readonly socket?: { once?: (event: string, listener: () => void) => void } }).socket
          if (typeof socket?.once === 'function') {
            socket.once('close', () => { sealedPeers.delete(peer); void peer.dispose() })
          }
          return peer
        }
        connectionCtx.effect(() => authentication.register({
          authenticate: (request) => {
            const sealed = this.sealedPeerAdmission(request, sealedPeer)
            if (sealed !== undefined) return sealed
            const pairId = this.consumeWsProof(request)
            if (pairId === undefined) return undefined
            return createSealedPeer(pairId, request)
          },
        }), 'connections: sealed peer provider')
        connectionCtx.effect(() => connection.fetch.register({
          path: '/api/connections.pairs/peerFollow',
          methods: ['POST'],
          requestBody: 'buffered',
          fetch: async request => await this.peerFollowRoute(request),
        }), 'connections: peer follow route')
      })
    // A sealed peer is its own kind of caller: it may reach only peer/* and
    // peer.exec/*, never the owner's terminal, session, or management methods.
    ;(ctx.inject as unknown as (deps: string[], fn: (scope: {
      readonly remoteAccess?: { registerPolicy?: (kind: string, policy: unknown) => () => void }
      effect(fn: () => unknown, label?: string): () => void
    }) => void) => void).call(ctx, ['remoteAccess'], (accessCtx) => {
      const remoteAccess = accessCtx.remoteAccess
      const registerPolicy = remoteAccess?.registerPolicy
      if (remoteAccess === undefined || registerPolicy === undefined) return
      accessCtx.effect(() => registerPolicy.call(remoteAccess, 'peer-sealed', {
        bindings: () => [{
          role: { name: 'peer-sealed:peer', resource: 'global', actions: sealedPeerActions() },
          resource: { kind: 'global' },
        }],
        explain: () => 'peer-sealed-endpoint',
      }), 'connections: sealed peer access policy')
    })
    ;(ctx.inject as unknown as (deps: string[], fn: (scope: WebServerHost) => void) => void)
      .call(ctx, ['webServer'], (webCtx) => {
        webCtx.effect(() => webCtx.webServer.register({
          kind: 'prefix',
          path: '/api/connections/pair',
          auth: 'anonymous',
          handler: async (req: IncomingMessage, res: ServerResponse) => { await this.route(req, res) },
        }), 'connections: pairing routes')
      })
    ;(ctx.on as unknown as (
      event: string,
      listener: (req: IncomingMessage, res: ServerResponse, next: () => Promise<void>) => Promise<void>,
    ) => void).call(ctx, 'connection/request', async (req, res, next) => {
      let pathname: string
      try { pathname = new URL(req.url ?? '/', 'http://dsh.internal').pathname } catch { pathname = req.url ?? '/' }
      const peerPath = pathname.startsWith('/api/peer/') || pathname.startsWith('/api/peer.')
      const connectionsPath = pathname.startsWith('/api/connections/')
      if (!peerPath && !connectionsPath) {
        await next()
        return
      }
      // Device-to-device traffic is refused while the switch is off, over every
      // transport: sealed plain-HTTP LAN, unsealed HTTPS/Tailscale (bearer in
      // the clear over TLS), and the follow mux (gated on the upgrade waterfall
      // below). A loopback peer (the local fleet worker, 127.0.0.1) is the
      // operator's own machine and is never gated. This runs before the sealed
      // body is opened, so an OFF host does no crypto work for a refused peer.
      if (remoteGateRefuses(this.remoteAllowed(), req)) {
        const device = this.store.identity().name
        // A structured code lets the caller distinguish "the device is here and
        // switched remote off" from an unreachable target; a definitive 403 must
        // not rotate to another endpoint.
        respond(res, 403, { ok: false, code: 'peer/remote-off', device, error: `Remote connection is off on ${device}` })
        return
      }
      // Sealed bodies are opened only after the gate admits the request; an
      // unsealed HTTPS/Tailscale request keeps its bearer for the PeerService.
      if (peerPath && isSealedRequest(req)) {
        try {
          await prepareSealedRequest(req, res, this.store, this.replay, {
            onSenderEndpoints: async (pairId, endpoints, port) => {
              await this.learnSenderEndpoints(pairId, req, endpoints, port)
            },
            responseEndpoints: () => this.localEndpointsFor(req),
          })
        } catch {
          // An unauthenticated answer must not reveal whether a device id exists.
          respond(res, 401, { ok: false, error: 'peer authentication failed' })
          return
        }
      }
      await next()
    })
    // The `/api/remote.mux` WebSocket carries `peer/follow` frames. It is a
    // separate (gateway-owned) upgrade route, so the HTTP gate above cannot see
    // it. Refuse the mux over a non-loopback authority while the switch is off;
    // the physical socket is closed with a 403 before any stream opens.
    ;(ctx.on as unknown as (
      event: string,
      listener: (
        req: IncomingMessage,
        socket: { end(chunk?: string): unknown; destroy(): unknown },
        head: Buffer,
        peer: unknown,
        next: () => Promise<void>,
      ) => Promise<void>,
    ) => void).call(ctx, 'webserver/upgrade', async (req, socket, _head, _peer, next) => {
      let pathname: string
      try { pathname = new URL(req.url ?? '/', 'http://dsh.internal').pathname } catch { pathname = req.url ?? '/' }
      if (pathname !== '/api/remote.mux') {
        await next()
        return
      }
      if (!remoteGateRefuses(this.remoteAllowed(), req)) {
        await next()
        return
      }
      const body = JSON.stringify({ ok: false, code: 'peer/remote-off', device: this.store.identity().name,
        error: `Remote connection is off on ${this.store.identity().name}` })
      try {
        socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\nCache-Control: no-store\r\n'
          + `Content-Type: application/json; charset=utf-8\r\nContent-Length: ${String(Buffer.byteLength(body))}\r\n\r\n${body}`)
      } catch {
        socket.destroy()
      }
    })
    // Commands written by `dsh connections accept|deny` for a Host that is
    // already running. The file is small, owner-only, and drained on a timer.
    const commandPath = join(this.config.connectionsDir ?? defaultConnectionsDir(), 'commands.json')
    const timer = setInterval(() => { void this.drainCommands(commandPath) }, 1000)
    timer.unref()
    ctx.effect(() => () => { clearInterval(timer) }, 'connections: command queue')
  }

  private async drainCommands(path: string): Promise<void> {
    let raw: string
    try {
      raw = await readFile(path, 'utf8')
      await rm(path, { force: true })
    } catch {
      return
    }
    let commands: unknown
    try { commands = JSON.parse(raw) } catch { return }
    if (!Array.isArray(commands)) return
    for (const command of commands) {
      if (command === null || typeof command !== 'object') continue
      const record = command as Record<string, unknown>
      try {
        if (record.op === 'accept' && typeof record.requestId === 'string') await this.store.answerJoin(record.requestId, true)
        else if (record.op === 'deny' && typeof record.requestId === 'string') await this.store.answerJoin(record.requestId, false)
        else if (record.op === 'remove' && typeof record.deviceId === 'string') {
          await this.removePairAndNotify(record.deviceId)
        }
        else if (record.op === 'rename' && typeof record.deviceId === 'string' && typeof record.name === 'string') {
          await this.store.renamePair(record.deviceId, record.name)
          void this.store.announceEndpoints(record.deviceId).catch(() => false)
        } else if (record.op === 'rekey' && typeof record.deviceId === 'string') {
          await this.rekey({ deviceId: record.deviceId })
        } else if (record.op === 'sync-now') {
          await this.sync.syncNow(typeof record.deviceId === 'string' ? record.deviceId : undefined)
        } else if (record.op === 'sync-set' && typeof record.deviceId === 'string'
          && typeof record.category === 'string' && typeof record.mode === 'string') {
          await this.sync.setMode(record.deviceId, record.category as SyncCategoryId, record.mode as SyncMode)
        } else if (record.op === 'sync-set-all' && typeof record.deviceId === 'string' && typeof record.mode === 'string') {
          await this.sync.setModes(record.deviceId, record.mode as SyncMode)
        } else if (record.op === 'sync-undo' && typeof record.deviceId === 'string'
          && typeof record.category === 'string' && typeof record.itemId === 'string') {
          await this.sync.undoApplied(record.deviceId, record.category as SyncCategoryId, record.itemId)
        } else if (record.op === 'sync-keys' && typeof record.deviceId === 'string' && typeof record.enabled === 'boolean') {
          await this.sync.setKeys(record.deviceId, record.enabled)
        } else if (record.op === 'sync-grants' && typeof record.deviceId === 'string' && typeof record.enabled === 'boolean') {
          await this.sync.setGrants(record.deviceId, record.enabled)
        } else if (record.op === 'sync-pin' && typeof record.category === 'string' && typeof record.itemId === 'string') {
          await this.sync.pin(record.category as SyncCategoryId, record.itemId)
        } else if (record.op === 'sync-unpin' && typeof record.category === 'string' && typeof record.itemId === 'string') {
          await this.sync.unpin(record.category as SyncCategoryId, record.itemId)
        } else if (record.op === 'sync-resolve' && typeof record.deviceId === 'string' && typeof record.id === 'string'
          && (record.choice === 'mine' || record.choice === 'theirs' || record.choice === 'both')) {
          await this.sync.resolveConflict(record.deviceId, record.id, record.choice)
        } else if (record.op === 'sync-apply' && typeof record.deviceId === 'string' && typeof record.id === 'string') {
          await this.sync.applyDeletion(record.deviceId, record.id)
        } else if (record.op === 'sync-keep' && typeof record.deviceId === 'string' && typeof record.id === 'string') {
          await this.sync.keepDeletion(record.deviceId, record.id)
        }
      } catch {
        // A stale command is dropped; the operator sees the result in status.
      }
    }
  }

  private async route(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://dsh.internal')
    const suffix = url.pathname.slice('/api/connections/pair'.length)
    // The connection-pairing routes are device-to-device only: refuse them
    // whenever "Remote connection" is off, over every transport (a same-machine
    // join over loopback is still another device's pairing attempt). The local
    // fleet worker does not use these routes; its `/api/peer/*` calls are gated
    // separately by authority below.
    if (!this.remoteAllowed()
      && (suffix === '/request' || suffix === '/poll' || suffix === '/revoke' || suffix === '/update'
        || suffix === '/rekey' || suffix === '/verify' || suffix === '/sync-setup' || suffix === '/sync-policy'
        || suffix === '/ping' || suffix === '/ws-proof' || suffix === '/identify' || suffix === '/tailnet')) {
      // Structured and identical to the `/api/peer` refusal so a prober can say
      // "Remote connection off on <device>" instead of "offline/unreachable".
      const device = this.store.identity().name
      respond(res, 403, { ok: false, code: 'peer/remote-off', device, error: `Remote connection is off on ${device}` })
      return
    }
    // Only the invite-bearing request is a nonce oracle worth limiting. Polls
    // carry a private token, health pings are harmless, and the joiner polls
    // every couple of seconds — a 10/min cap on those stalls a legitimate pair.
    if ((suffix === '/request' || suffix === '/tailnet') && !this.admit(rateLimitSource(req))) {
      respond(res, 429, { ok: false, error: 'too many pairing requests' })
      return
    }
    try {
      // Unauthenticated liveness read used by a peer's endpoint health probe.
      // It answers before any invite/pair state is touched, so a reachable
      // address can be labelled without proving a pair.
      if (req.method === 'GET' && suffix === '/ping') {
        respond(res, 200, { ok: true })
        return
      }
      if (req.method === 'GET' && suffix === '/identify') {
        const identity = this.store.identity()
        respond(res, 200, {
          ok: true,
          deviceId: identity.deviceId,
          deviceName: identity.name,
          fingerprint: fingerprintOf(identity.keys.x25519Public, identity.keys.ed25519Public),
        })
        return
      }
      if (req.method === 'POST' && suffix === '/tailnet') {
        const body = await readJson(req)
        const verified = await this.verifyTailnetCaller(req)
        const value = await this.store.handleTailnetJoin(body, { allowLoopback: isLocalRequest(req), verified })
        respond(res, 200, { ok: true, value })
        return
      }
      if (req.method === 'POST' && suffix === '/request') {
        const body = await readJson(req)
        const value = await this.store.handleJoin(body, { allowLoopback: isLocalRequest(req) })
        respond(res, 200, { ok: true, value })
        return
      }
      if (req.method === 'GET' && suffix === '/poll') {
        const requestId = url.searchParams.get('requestId') ?? ''
        const token = url.searchParams.get('token') ?? ''
        const value = await this.store.pollJoinRequest(requestId, token)
        respond(res, 200, { ok: true, value })
        return
      }
      if (req.method === 'POST' && (suffix === '/revoke' || suffix === '/update' || suffix === '/rekey'
        || suffix === '/verify' || suffix === '/sync-setup' || suffix === '/sync-policy' || suffix === '/ws-proof')) {
        await this.sealedControl(req, res, suffix)
        return
      }
      respond(res, 404, { ok: false, error: 'not found' })
    } catch (error) {
      respond(res, 400, { ok: false, error: error instanceof Error ? error.message : 'pairing request refused' })
    }
  }

  /**
   * Sliding-window limiter for the anonymous pairing routes. Ten requests per
   * minute per source address admits a join and its polls without turning the
   * route into a cheap online check for invite nonces. The source is
   * {@link rateLimitSource}: the socket address normally, or the last
   * `X-Forwarded-For` hop only when the direct peer is a loopback proxy.
   */
  private admit(source: string): boolean {
    const now = Date.now()
    const window = (this.requests.get(source) ?? []).filter(at => now - at < 60_000)
    if (window.length >= 10) {
      this.requests.set(source, window)
      return false
    }
    window.push(now)
    this.requests.set(source, window)
    return true
  }

  /** This host's advertised endpoints, filtered for the request's locality. */
  private localEndpointsFor(req: IncomingMessage): readonly ConnectionEndpoint[] {
    const current = this.advertised ?? this.advertisedEndpoints()
    return filterEndpoints(current, { allowLoopback: isLocalRequest(req) })
  }

  /**
   * Learn the sender's current addresses from a sealed message. Loopback is
   * accepted only from a direct loopback socket; a direct local-network socket
   * also yields a candidate address with the port named inside the seal.
   */
  private async learnSenderEndpoints(
    pairId: string,
    req: IncomingMessage,
    rawEndpoints: unknown,
    port: number | undefined,
  ): Promise<void> {
    const allowLoopback = isLocalRequest(req)
    const endpoints = Array.isArray(rawEndpoints)
      ? filterEndpoints(
        rawEndpoints.filter((entry): entry is ConnectionEndpoint =>
          entry !== null && typeof entry === 'object' && typeof (entry as ConnectionEndpoint).url === 'string'),
        { allowLoopback },
      )
      : []
    if (endpoints.length > 0) {
      await this.store.updateEndpoints(pairId, endpoints, undefined, { allowLoopback }).catch(() => undefined)
    }
    const remote = req.socket.remoteAddress
    if (remote === undefined || isLoopbackSocketAddress(remote) || hasForwardingHeader(req.headers)) return
    const candidatePort = port
    if (candidatePort === undefined) return
    const host = remote.includes(':') ? `[${remote}]` : remote
    await this.store.recordCandidate(pairId, `http://${host}:${String(candidatePort)}`).catch(() => undefined)
  }

  /**
   * Whether the caller is proven to be the same Tailscale user. Only a direct
   * tailnet socket qualifies: loopback (including `tailscale serve`) and any
   * request carrying a forwarding header are never proof, because a local
   * process can forge those headers. Tagged, shared, and other-user nodes fail
   * the check and fall back to the normal pending pairing request.
   */
  private async verifyTailnetCaller(req: IncomingMessage): Promise<boolean> {
    if (isLocalRequest(req)) return false
    if (hasForwardingHeader(req.headers)) return false
    const remote = req.socket.remoteAddress
    if (remote === undefined || !isTailnetAddress(remote)) return false
    const result = await this.tailnet.verifyCaller(remote)
    return result.verified
  }

  private async sealedControl(req: IncomingMessage, res: ServerResponse, suffix: string): Promise<void> {
    const pairId = req.headers['x-enpoi-pair-id']
    if (typeof pairId !== 'string') { respond(res, 401, { ok: false, error: 'peer authentication failed' }); return }
    const secret = this.store.secretFor(pairId)
    if (secret === undefined) { respond(res, 401, { ok: false, error: 'peer authentication failed' }); return }
    const raw = await readJson(req)
    const envelope = raw as Parameters<typeof open>[1]
    const aad = requestAad(req.method ?? 'POST', req.url ?? '', pairId)
    // Try the current key, then the unexpired grace key left by a half-applied
    // re-key, so the peer's acknowledgement path keeps working.
    let plaintext: Buffer | undefined
    for (const key of this.store.sealKeysForOpening(pairId)) {
      try { plaintext = open(key, envelope, aad); break } catch { /* try the next key */ }
    }
    if (plaintext === undefined) { respond(res, 401, { ok: false, error: 'peer authentication failed' }); return }
    if (!this.replay.accept(`${pairId}:${suffix}`, envelope.nonce, envelope.ts)) {
      respond(res, 409, { ok: false, error: 'sealed request replayed or expired' }); return
    }
    const value = JSON.parse(plaintext.toString('utf8')) as Record<string, unknown>
    const senderCompat = normalizeCompatDescriptor(value.compat)
    if (senderCompat !== undefined) await this.store.recordPeerCompat(pairId, senderCompat)
    await this.learnSenderEndpoints(pairId, req, value.endpoints, typeof value.port === 'number' ? value.port : undefined)
    if (suffix === '/verify') {
      // Sealed proof of possession: only the paired peer can open this
      // envelope, so echoing our own device id proves which peer answered.
      // `alias` is the name this host assigned to the caller — the caller
      // stores it as its `remoteAlias` and presents it on every later call.
      respond(res, 200, {
        ok: true,
        deviceId: this.store.identity().deviceId,
        ...(this.store.aliasFor(pairId) === undefined ? {} : { alias: this.store.aliasFor(pairId) }),
        compat: localCompatDescriptor(),
        endpoints: this.localEndpointsFor(req),
        ...(await this.plainListenerPort() === undefined ? {} : { port: await this.plainListenerPort() }),
      })
      return
    }
    if (suffix === '/sync-setup') {
      const categories = Array.isArray(value.categories)
        ? value.categories.filter((entry): entry is SyncCategoryId => typeof entry === 'string')
        : []
      const strategy = value.strategy === 'adopt-theirs' || value.strategy === 'send-mine' || value.strategy === 'merge'
        ? value.strategy
        : 'merge'
      const setup = await this.sync.applyPeerSetup(pairId, categories, strategy, {
        ...typeof value.decidedAt === 'number' ? { decidedAt: value.decidedAt } : {},
        ...typeof value.decidedBy === 'string' ? { decidedBy: value.decidedBy } : {},
        ...value.source === null || typeof value.source === 'string' ? { source: value.source } : {},
      })
      // Echo the shared winner so the sender converges on the same decision
      // and only one side runs the directed baseline.
      respond(res, 200, { ok: true, setup, endpoints: this.localEndpointsFor(req) })
      return
    }
    if (suffix === '/sync-policy') {
      // Mirroring a sync direction changes what this device sends/receives
      // (including provider keys and standing grants), so only a confirmed
      // full-access paired peer may drive it. Answer-only, shared, worker, and
      // USB-stick pairings are refused with the structured `peer/forbidden`.
      const view = this.store.listPairs().find(pair => pair.deviceId === pairId)
      if (view === undefined || !isFullAccessPairView(view)) {
        respond(res, 403, {
          ok: false,
          code: 'peer/forbidden',
          error: 'sync policy changes need a full-access (debug) pairing',
        })
        return
      }
      const category = typeof value.category === 'string' ? value.category : ''
      const mode = value.mode
      if (!SYNC_CATEGORIES.includes(category as SyncCategoryId)
        || (mode !== 'off' && mode !== 'send' && mode !== 'receive' && mode !== 'both')) {
        respond(res, 400, { ok: false, error: 'invalid sync policy update' })
        return
      }
      const policy = await this.sync.applyPeerPolicy(pairId, {
        category: category as SyncCategoryId,
        mode,
        ...typeof value.withKeys === 'boolean' ? { withKeys: value.withKeys } : {},
        ...typeof value.withGrants === 'boolean' ? { withGrants: value.withGrants } : {},
      })
      respond(res, 200, { ok: true, policy, endpoints: this.localEndpointsFor(req) })
      return
    }
    if (suffix === '/ws-proof') {
      const path = typeof value.path === 'string' && value.path.startsWith('/api/') ? value.path : '/api/remote.mux'
      const minted = this.mintWsProof(pairId, path)
      respond(res, 200, { ok: true, ...minted })
      return
    }
    if (suffix === '/revoke') {
      const removed = await this.store.removePair(pairId)
      if (removed) await this.syncEngine?.forgetPair(pairId)
    } else if (suffix === '/update' && Array.isArray(value.endpoints)) {
      const endpoints = value.endpoints.filter(isEndpoint)
      await this.store.updateEndpoints(
        pairId,
        endpoints,
        typeof value.remoteAlias === 'string' ? value.remoteAlias : undefined,
        { allowLoopback: isLocalRequest(req) },
      )
    } else if (suffix === '/rekey') {
      if (typeof value.sealKey !== 'string' || typeof value.outboundToken !== 'string' || typeof value.inboundToken !== 'string') {
        respond(res, 400, { ok: false }); return
      }
      // The payload is written from the SENDER's point of view: its outbound
      // bearer is what we must accept, its inbound bearer is what we present.
      // Storing them unswapped left both sides presenting the same token and
      // each rejecting the other ("peer authentication failed" after re-key).
      // The old set is retained for the grace window; the explicit ack tells
      // the initiator it may switch.
      const result = await this.store.applyIncomingRekey(pairId, {
        sealKey: value.sealKey,
        outboundToken: value.outboundToken,
        inboundToken: value.inboundToken,
      })
      respond(res, 200, { ok: true, ack: result.ack, endpoints: this.localEndpointsFor(req) })
      return
    }
    respond(res, 200, { ok: true, endpoints: this.localEndpointsFor(req) })
  }
}

/** Profile root holding user-added skills; config wins over the install default. */
function profileDirOf(config: ConnectionsConfig): string | undefined {
  if (config.profileDir !== undefined) return config.profileDir
  const fromEnv = process.env.DSH_PROFILE_DIR
  if (fromEnv !== undefined && fromEnv !== '') return fromEnv
  const name = process.env.DSH_PROFILE ?? 'web'
  const candidate = join(dirname(config.connectionsDir ?? defaultConnectionsDir()), 'profiles', name)
  return existsSync(candidate) ? candidate : undefined
}

function isEndpoint(value: unknown): value is ConnectionEndpoint {
  return value !== null && typeof value === 'object' && typeof (value as ConnectionEndpoint).url === 'string'
}

/** Read one admission header from Fetch `Headers` or a node:http header record. */
function admissionHeader(headers: unknown, name: string): string | undefined {
  if (headers === null || typeof headers !== 'object') return undefined
  const getter = (headers as { get?: unknown }).get
  if (typeof getter === 'function') {
    const value = (getter as (key: string) => unknown).call(headers, name)
    return typeof value === 'string' ? value : undefined
  }
  const value = (headers as Record<string, unknown>)[name]
  if (typeof value === 'string') return value
  if (Array.isArray(value) && typeof value[0] === 'string') return value[0]
  return undefined
}

/**
 * Per-source bucket key for the `/request` limiter. Trust rule: the socket
 * peer address is authoritative. `X-Forwarded-For` is consulted ONLY when the
 * direct socket peer is loopback (the local reverse proxy / Tailscale serve
 * forwarding to the loopback listener), and only its LAST hop — the entry the
 * local proxy appended — is used. A remote client connecting directly never
 * qualifies, so it cannot spoof its bucket; a genuine tailnet joiner behind a
 * loopback proxy gets its own bucket instead of sharing the proxy's.
 * @param req - incoming request.
 * @returns the limiter source key.
 */
export function rateLimitSource(req: Pick<IncomingMessage, 'socket' | 'headers'>): string {
  const remote = req.socket.remoteAddress ?? 'unknown'
  if (!isLoopbackSocketAddress(remote)) return remote
  const header = req.headers['x-forwarded-for']
  const raw = Array.isArray(header) ? header.at(-1) : header
  if (typeof raw !== 'string' || raw.trim() === '') return remote
  const hops = raw.split(',').map(hop => hop.trim()).filter(hop => hop !== '')
  const last = hops.at(-1)
  return last === undefined ? remote : last
}

/**
 * Whether a request's `Host` authority is loopback. Kept for display and
 * legacy callers; locality decisions use the socket and forwarding header.
 * @param host - the `Host` header, with or without a port / IPv6 brackets.
 * @returns true for loopback and absent authorities.
 */
export function isLoopbackAuthority(host: string | undefined): boolean {
  if (host === undefined || host === '') return true // CLI/internal: no Host header
  let hostname = host.trim().toLowerCase()
  const bracketed = /^\[([^\]]+)\](?::\d+)?$/u.exec(hostname)
  if (bracketed !== null) hostname = bracketed[1] ?? ''
  else hostname = hostname.replace(/:\d+$/u, '')
  if (hostname === 'localhost' || hostname === '::1') return true
  return /^127\./u.test(hostname)
}

/** Whether one pair view is an owner full-access device (never stick/worker/restricted). */
function isFullAccessPairView(view: PairView): boolean {
  return view.stick !== true
    && view.worker !== true
    && view.exposure === 'debug'
    && (view.sessionAccess ?? 'all') === 'all'
}

/**
 * The single routing decision for device-to-device traffic: refused when the
 * Remote switch is off *and* the request did not arrive directly on a loopback
 * socket without a forwarding header. The `Host` header is never trusted for
 * locality.
 * @param remoteEnabled - the "Remote connection" switch.
 * @param request - incoming request with socket and headers.
 * @returns true when the request must be refused.
 */
export function remoteGateRefuses(
  remoteEnabled: boolean,
  request: { readonly socket?: { readonly remoteAddress?: string | undefined } | undefined; readonly headers?: unknown },
): boolean {
  return !remoteEnabled && !isLocalRequest(request)
}

/**
 * Project the Phase-1 status addresses into failover endpoints. Reachable
 * rows only; the status seam already ranks tailnet → LAN → loopback.
 */
function endpointsFromStatus(status: ConnectionsStatus): readonly ConnectionEndpoint[] {
  const rows: ConnectionEndpoint[] = []
  for (const address of status.addresses) {
    // A served MagicDNS name is advertised even when this process cannot
    // resolve it: the peer on the tailnet is the one that must reach it. Other
    // unreachable rows are dropped.
    if (address.reachable === false && address.kind !== 'tailnet-dns') continue
    const url = stripSlash(address.url)
    rows.push({ url, kind: endpointKindOf(url) })
  }
  return rankEndpoints(rows)
}

function stripSlash(url: string): string {
  return url.replace(/\/+$/u, '')
}

/**
 * Classify one endpoint URL. `new URL('http://[::1]:3080').hostname` keeps the
 * brackets on every platform, so the IPv6 loopback comparison strips them;
 * otherwise an IPv6 loopback was advertised as a LAN endpoint.
 * @param url - endpoint URL.
 * @returns the endpoint kind.
 */
export function kindOf(url: string): ConnectionEndpoint['kind'] {
  return endpointKindOf(url)
}

function toView(view: PairView): ConnectionsPairView {
  // The UI lists every advertised endpoint with its reachability, so a failed
  // probe must not erase it. Reachable rows lead, then the rest keep kind order.
  const ordered = rankEndpoints(view.endpoints)
  const reachable = ordered.filter(endpoint => view.reachability?.[endpoint.url] === true)
  const rest = ordered.filter(endpoint => view.reachability?.[endpoint.url] !== true)
  const compat = assessCompat(view.peerCompat).compat
  return {
    ...view,
    endpoints: [...reachable, ...rest],
    ...view.peerCompat?.release === undefined ? {} : { peerRelease: view.peerCompat.release },
    compat,
  }
}

function fingerprintOf(x25519: string, ed25519: string): string {
  return fingerprint({ x25519, ed25519 })
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = []
  let bytes = 0
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk))
    bytes += buffer.byteLength
    if (bytes > 2 * 1024 * 1024) throw new Error('pairing body is too large')
    chunks.push(buffer)
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown
}

function respond(res: ServerResponse, status: number, value: object): void {
  if (res.destroyed) return
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' })
  res.end(JSON.stringify(value))
}

/** Write one CLI command for a running Host to drain. */
export async function enqueueConnectionCommand(connectionsDir: string, command: Record<string, unknown>): Promise<void> {
  const path = join(connectionsDir, 'commands.json')
  let existing: unknown[] = []
  try {
    const parsed = JSON.parse(await readFile(path, 'utf8')) as unknown
    if (Array.isArray(parsed)) existing = parsed
  } catch {
    existing = []
  }
  existing.push(command)
  await writeFileAtomic(path, `${JSON.stringify(existing)}\n`, { mode: 0o600, dirMode: 0o700 })
}

/** One Host's shared timer sweep, keyed by the connections directory. */
interface HostTimerState {
  readonly owners: Set<ConnectionsService>
  readonly timers: ReturnType<typeof setInterval>[]
}
const HOST_TIMERS = new Map<string, HostTimerState>()

/**
 * Start the endpoint-refresh and pair-health timers once per connections
 * directory. Every seat that mounts the plugin registers as an owner; the
 * first owner runs the sweep and the rest join it. When the last owner
 * unmounts the timers stop. This keeps a multi-seat composition from running
 * five probe loops against the same Host.
 */
function registerHostTimers(ctx: Context, service: ConnectionsService): void {
  const dir = service.store.connectionsDir
  let state = HOST_TIMERS.get(dir)
  if (state === undefined) {
    const owners = new Set<ConnectionsService>([service])
    const primary = (): ConnectionsService | undefined => owners.values().next().value
    const timers = [
      setInterval(() => {
        const owner = primary()
        // A timer must never take the Host down: a transient state lock
        // timeout during a long sync is retried on the next tick.
        if (owner && !owner.powerSleeping()) void owner.refreshAdvertised(true).catch(() => {})
      }, ENDPOINT_REFRESH_MS),
      setInterval(() => {
        const owner = primary()
        if (owner && !owner.powerSleeping()) void owner.probePairs().catch(() => {})
      }, HEALTH_PROBE_INTERVAL_MS),
    ]
    for (const timer of timers) timer.unref?.()
    state = { owners, timers }
    HOST_TIMERS.set(dir, state)
  } else {
    state.owners.add(service)
  }
  void service.refreshAdvertised(true)
  ctx.effect(() => () => {
    const current = HOST_TIMERS.get(dir)
    if (current === undefined) return
    current.owners.delete(service)
    if (current.owners.size === 0) {
      for (const timer of current.timers) clearInterval(timer)
      HOST_TIMERS.delete(dir)
    }
  }, 'connections: host timers')
}

/** One engine + reference count per connections directory (one per Host). */
interface SharedEngineEntry {
  readonly engine: ConnectionsSyncEngine
  refs: number
}

const SHARED_ENGINES = new Map<string, SharedEngineEntry>()

/**
 * Acquire the process-wide engine for one connections directory. The peer
 * plugin is composed once per agent seat; without sharing, every seat would own
 * a separate engine, timer, and run queue against the same state file.
 * @param key - the connections directory.
 * @param create - factory invoked only for the first owner.
 * @returns the shared engine.
 */
function acquireSharedEngine(key: string, create: () => ConnectionsSyncEngine): ConnectionsSyncEngine {
  const existing = SHARED_ENGINES.get(key)
  if (existing !== undefined) {
    existing.refs += 1
    return existing.engine
  }
  const engine = create()
  SHARED_ENGINES.set(key, { engine, refs: 1 })
  return engine
}

function releaseSharedEngine(key: string): void {
  const entry = SHARED_ENGINES.get(key)
  if (entry === undefined) return
  entry.refs -= 1
  if (entry.refs > 0) return
  entry.engine.dispose()
  SHARED_ENGINES.delete(key)
}

/** Stable plugin name. */
export const name = 'enpoi-connections'
/** No hard Host service dependency; routes attach when webServer exists. */
export const inject: string[] = []

/**
 * Delay between Host readiness and the first sync pass. Long enough for the
 * loader to finish the last plugin compositions that would otherwise be starved
 * by the scan, short enough that a paired Host still converges promptly.
 */
const SYNC_START_DELAY_MS = 250

/**
 * Start the periodic sync and the first pull only after the Host is ready and
 * the current composition has settled.
 *
 * The engine's first pass scans every sync category and, on a real home,
 * projects the settings document. Running that from `apply` competes with
 * plugin mounting and the Web-server bind: on the live 2.6 boot the event loop
 * was starved for minutes before the UI answered. When no `appReady` service
 * exists (CLI-only or test Host) start immediately as before.
 * @param ctx - Host context.
 * @param service - the mounted connections service.
 */
function startSyncWhenReady(ctx: Context, service: ConnectionsService): void {
  // Light sleep suspends periodic peer sync and cancels in-flight pair runs;
  // wake resumes with one catch-up pass.
  const on = typeof ctx.on === 'function'
    ? ctx.on.bind(ctx) as (event: string, listener: (...args: unknown[]) => void) => () => void
    : undefined
  const offSleep = on?.('power/sleep', () => { service.sync.suspend() })
  const offWake = on?.('power/wake', () => { service.sync.resume() })
  ctx.effect(() => () => { offSleep?.(); offWake?.() }, 'connections: power sleep seams')
  const ready = (ctx as unknown as { get(key: string): { onReady?(listener: () => void): () => void } | undefined }).get('appReady')
  const onReady = ready?.onReady
  if (onReady === undefined) {
    service.sync.start()
    return
  }
  ctx.effect(() => {
    let cancelled = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const off = onReady(() => {
      if (cancelled) return
      // One macrotask after readiness so the boot loader drains the remaining
      // composition work before the CPU-bound first scan begins.
      timer = setTimeout(() => {
        if (cancelled) return
        service.sync.start()
      }, SYNC_START_DELAY_MS)
      timer.unref?.()
    })
    return () => {
      cancelled = true
      off()
      if (timer !== undefined) clearTimeout(timer)
    }
  }, 'connections: deferred sync start')
}

/**
 * Mount the connections service.
 * @param ctx - Host context.
 * @param config - paths and advertised endpoints.
 */
export function apply(ctx: Context, config?: ConnectionsConfig): void {
  const service = new ConnectionsService(ctx, config ?? {})
  service.mount(ctx)
  startSyncWhenReady(ctx, service)
}

/** One JSON refusal for an exact fetch route. */
function routeJson(status: number, body: unknown): Response {
  return Response.json(body, { status, headers: { 'cache-control': 'no-store' } })
}
