/**
 * Host service and anonymous pairing routes for symmetric device pairs.
 *
 * The service exposes the `connections` Remote namespace (`pairs.list`,
 * `pairs.invite`, …) to Web, TUI, and CLI. The anonymous HTTP routes under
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
import { dirname, join } from 'node:path'
import { writeFileAtomic } from '@deepseek-ai/dsh-atomic-write'
import {
  fingerprint,
  open,
  rankEndpoints,
  ReplayWindow,
  requestAad,
  seal,
} from './crypto.ts'
import { readFile, rm } from 'node:fs/promises'
import type {
  ConnectionEndpoint,
  ConnectionsEvent,
  ConnectionsPairView,
  PendingJoin,
} from '../types.ts'
import { PairStore, type PairView } from './store.ts'
import { defaultConnectionsDir, defaultIdentityPath } from './identity.ts'
import { prepareSealedRequest, isSealedRequest } from './transport.ts'
import { ConnectionsSyncEngine, type SyncBundles, type SyncCredentials, type SyncSettings } from './sync/engine.ts'
import type {
  SyncCategoryId,
  SyncConflict,
  SyncLogEntry,
  SyncManifest,
  SyncMode,
  SyncPendingDeletion,
  SyncPinRow,
  SyncPullRequest,
  SyncPullValue,
  SyncPushRequest,
  SyncPushValue,
  SyncStatusValue,
} from './sync/types.ts'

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
}

/** Validated config. */
export const Config = Schema.object({
  connectionsDir: Schema.string(),
  identityPath: Schema.string(),
  pairsDir: Schema.string(),
  endpoints: Schema.array(Schema.string()).default([]),
  profileDir: Schema.string(),
  skillsRoot: Schema.string(),
})

/** Host service backing the `connections` Remote namespace. */
export class ConnectionsService extends TypertRemoteService {
  /** The filesystem pair store. */
  readonly store: PairStore
  private readonly replay = new ReplayWindow()
  private readonly listeners = new Set<(event: ConnectionsEvent) => void>()
  private readonly config: ConnectionsConfig
  private advertised: readonly ConnectionEndpoint[] | undefined
  private readonly requests = new Map<string, number[]>()
  private syncEngine: ConnectionsSyncEngine | undefined

  /**
   * @param ctx - owning Host context.
   * @param config - paths and advertised endpoints.
   */
  constructor(ctx: Context, config: ConnectionsConfig = {}) {
    super(ctx, 'connectionsService', { namespace: 'connections' })
    this.config = config
    this.store = new PairStore({
      connectionsDir: config.connectionsDir ?? defaultConnectionsDir(),
      identityPath: config.identityPath ?? defaultIdentityPath(),
      pairsDir: config.pairsDir ?? join(config.connectionsDir ?? defaultConnectionsDir(), 'pairs'),
      endpoints: () => this.advertisedEndpoints(),
      emit: (event) => {
        this.publish(event)
        if (event.type === 'pair-accepted' && event.deviceId !== undefined) {
          this.syncEngine?.onPairAccepted(event.deviceId)
        }
      },
    })
    this.syncEngine = new ConnectionsSyncEngine({
      connectionsDir: this.store.connectionsDir,
      store: this.store,
      settings: () => ctx.get('settings') as unknown as SyncSettings | undefined,
      credentials: () => (ctx as unknown as { get(key: string): unknown }).get('credentials') as SyncCredentials | undefined,
      skills: {
        ...profileDirOf(config) === undefined ? {} : { profileRoot: profileDirOf(config) },
        userRoot: config.skillsRoot ?? join(dirname(this.store.connectionsDir), 'skills'),
      },
      ...config.skillsRoot === undefined ? {} : { skillsRoot: config.skillsRoot },
      bundles: () => (ctx as unknown as { get(key: string): unknown }).get('pluginManager') as SyncBundles | undefined,
      log: (level: SyncLogEntry['level'], message: string) => {
        const line = `connections-sync: ${message}`
        if (level === 'error') ctx.logger.error(line)
        else if (level === 'warn') ctx.logger.warn(line)
        else ctx.logger.info(line)
      },
    })
    ;(ctx.on as unknown as (event: string, listener: (arg: never) => void) => void).call(
      ctx, 'settings/document-updated', ((ns: string) => { this.syncEngine?.onSettingsUpdated(ns) }) as never,
    )
    ;(ctx.on as unknown as (event: string, listener: (arg: never) => void) => void).call(
      ctx, 'credentials/record-updated', ((key: string) => { this.syncEngine?.onCredentialUpdated(String(key)) }) as never,
    )
    ctx.effect(() => () => { this.syncEngine?.dispose() }, 'connections: sync engine')
  }

  /** The selective-sync engine (state, merge, peer serving). */
  get sync(): ConnectionsSyncEngine {
    if (this.syncEngine === undefined) throw new Error('connections sync engine is not initialized')
    return this.syncEngine
  }

  /** Endpoints this Host advertises; config wins, then the environment. */
  advertisedEndpoints(): readonly ConnectionEndpoint[] {
    if (this.advertised !== undefined) return this.advertised
    const urls = this.config.endpoints ?? []
    if (urls.length > 0) return urls.map(url => ({ url, kind: kindOf(url) }))
    const env = process.env.DSH_CONNECTIONS_ENDPOINTS?.split(',').map(value => value.trim()).filter(Boolean) ?? []
    return env.map(url => ({ url, kind: kindOf(url) }))
  }

  private publish(event: ConnectionsEvent): void {
    for (const listener of this.listeners) {
      try { listener(event) } catch { /* one bad observer must not stop the rest */ }
    }
  }

  /** Identity, advertised endpoints, and paired devices. */
  @Remote('pairs.list')
  list(): {
    deviceId: string
    deviceName: string
    fingerprint: string
    endpoints: readonly ConnectionEndpoint[]
    pairs: readonly ConnectionsPairView[]
  } {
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

  /** Pending join confirmations. */
  @Remote('pairs.pending')
  pending(): readonly PendingJoin[] {
    return this.store.listPending().map(entry => ({
      ...entry,
      // Poll tokens are bearer secrets for the joiner; never project them to
      // an owner client.
      pollToken: '',
    }))
  }

  /** Create a single-use invite token. */
  @Remote('pairs.invite')
  async invite(): Promise<{ token: string; expiresAt: number }> {
    return await this.store.createInvite()
  }

  /** Post a join to the invite's host and return the pending request facts. */
  @Remote('pairs.join')
  async join(request: { token: string; endpoints?: readonly ConnectionEndpoint[] }): Promise<{
    requestId: string
    pollToken: string
    expiresAt: number
    hostName: string
    hostFingerprint: string
  }> {
    if (typeof request.token !== 'string') throw new RemoteError('gateway/bad-request', 'join requires a token', {})
    return await this.store.join(request.token, request.endpoints)
  }

  /** Poll one join; callers repeat until the status settles. */
  @Remote('pairs.joinPoll')
  async joinPoll(request: { endpoint: string; requestId: string; pollToken: string }): Promise<{
    status: 'pending' | 'accepted' | 'denied' | 'expired'
    pair?: ConnectionsPairView
  }> {
    const result = await this.store.pollJoin(request.endpoint, request.requestId, request.pollToken)
    return { status: result.status, ...(result.view === undefined ? {} : { pair: toView(result.view) }) }
  }

  /** Accept one pending join and write the local pair entry. */
  @Remote('pairs.accept')
  async accept(request: { requestId: string }): Promise<{ pair?: ConnectionsPairView }> {
    const result = await this.store.answerJoin(request.requestId, true)
    return result === undefined ? {} : { pair: toView(result.view) }
  }

  /** Deny one pending join. */
  @Remote('pairs.deny')
  async deny(request: { requestId: string }): Promise<{ ok: true }> {
    await this.store.answerJoin(request.requestId, false)
    return { ok: true }
  }

  /** Remove one pair locally, immediately. */
  @Remote('pairs.remove')
  async remove(request: { deviceId: string }): Promise<{ removed: boolean }> {
    const removed = await this.store.removePair(request.deviceId)
    return { removed }
  }

  /** Rename one pair's local alias. */
  @Remote('pairs.rename')
  async rename(request: { deviceId: string; name: string }): Promise<{ pair: ConnectionsPairView }> {
    return { pair: toView(await this.store.renamePair(request.deviceId, request.name)) }
  }

  /**
   * Rotate one pair's sealing key and both directional bearers. The new
   * material is sent to the peer sealed with the old key; a peer that cannot
   * be reached keeps failing closed until the operator re-pairs.
   */
  @Remote('pairs.rekey')
  async rekey(request: { deviceId: string }): Promise<{ pair: ConnectionsPairView; notified: boolean }> {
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
    await this.store.rewriteSecrets(request.deviceId, newSecrets)
    const view = this.store.listPairs().find(pair => pair.deviceId === request.deviceId)
    if (view === undefined) throw new RemoteError('gateway/internal', 'pair disappeared after re-key', {})
    return { pair: toView(view), notified }
  }

  /**
   * Replace the advertised endpoint list and push it to every paired device.
   * The sender's new list is stored before the pushes start, so a peer that is
   * unreachable simply keeps the previous list until the next change.
   */
  @Remote('pairs.advertise')
  async advertise(request: { endpoints: readonly ConnectionEndpoint[] }): Promise<{ updated: number }> {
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

  /** Per-pair sync matrix, pins, conflicts/pending counts, and the last log rows. */
  @Remote('sync.status')
  syncStatus(): SyncStatusValue {
    return this.sync.status()
  }

  /** Set one pair/category direction. */
  @Remote('sync.setMode')
  async syncSetMode(request: { deviceId: string; category: SyncCategoryId; mode: SyncMode }): Promise<SyncStatusValue> {
    await this.sync.setMode(request.deviceId, request.category, request.mode)
    return this.sync.status()
  }

  /** Enable/disable provider key transfer for one pair. */
  @Remote('sync.setKeys')
  async syncSetKeys(request: { deviceId: string; enabled: boolean }): Promise<SyncStatusValue> {
    await this.sync.setKeys(request.deviceId, request.enabled)
    return this.sync.status()
  }

  /** Enable/disable standing permission grants for one pair. */
  @Remote('sync.setGrants')
  async syncSetGrants(request: { deviceId: string; enabled: boolean }): Promise<SyncStatusValue> {
    await this.sync.setGrants(request.deviceId, request.enabled)
    return this.sync.status()
  }

  /** Pin one item locally ("this device only"). */
  @Remote('sync.pin')
  async syncPin(request: { category: SyncCategoryId; itemId: string }): Promise<readonly SyncPinRow[]> {
    await this.sync.pin(request.category, request.itemId)
    return this.sync.listPins()
  }

  /** Remove one local pin. */
  @Remote('sync.unpin')
  async syncUnpin(request: { category: SyncCategoryId; itemId: string }): Promise<readonly SyncPinRow[]> {
    await this.sync.unpin(request.category, request.itemId)
    return this.sync.listPins()
  }

  /** Every local pin (expandable per-category UI lists). */
  @Remote('sync.pins')
  syncPins(): readonly SyncPinRow[] {
    return this.sync.listPins()
  }

  /** Open conflicts. */
  @Remote('sync.conflicts')
  syncConflicts(request?: { deviceId?: string }): readonly SyncConflict[] {
    return this.sync.listConflicts(request?.deviceId)
  }

  /** Resolve one conflict. */
  @Remote('sync.resolve')
  async syncResolve(request: { deviceId: string; id: string; choice: 'mine' | 'theirs' | 'both' }): Promise<SyncStatusValue> {
    await this.sync.resolveConflict(request.deviceId, request.id, request.choice)
    return this.sync.status()
  }

  /** Pending deletions awaiting Apply/Keep. */
  @Remote('sync.pending')
  syncPending(request?: { deviceId?: string }): readonly SyncPendingDeletion[] {
    return this.sync.listPending(request?.deviceId)
  }

  /** Apply one pending deletion. */
  @Remote('sync.applyDeletion')
  async syncApplyDeletion(request: { deviceId: string; id: string }): Promise<SyncStatusValue> {
    await this.sync.applyDeletion(request.deviceId, request.id)
    return this.sync.status()
  }

  /** Keep one pending deletion (pins the item). */
  @Remote('sync.keepDeletion')
  async syncKeepDeletion(request: { deviceId: string; id: string }): Promise<SyncStatusValue> {
    await this.sync.keepDeletion(request.deviceId, request.id)
    return this.sync.status()
  }

  /** Pull then push now (one pair, or all when `deviceId` is omitted). */
  @Remote('sync.now')
  async syncNow(request?: { deviceId?: string }): Promise<SyncStatusValue> {
    return await this.sync.syncNow(request?.deviceId)
  }

  /** Last 50 sync log rows. */
  @Remote('sync.log')
  syncLog(): readonly SyncLogEntry[] {
    return this.sync.listLog()
  }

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

  private async notifyEndpoints(view: PairView, sealKey: string): Promise<boolean> {
    const endpoint = view.endpoints[0]?.url
    if (endpoint === undefined) return false
    const identity = this.store.identity()
    const path = '/api/connections/pair/update'
    const body = seal(
      sealKey,
      JSON.stringify({ endpoints: this.advertisedEndpoints() }),
      requestAad('POST', path, identity.deviceId),
    )
    const response = await fetch(`${endpoint.replace(/\/$/u, '')}${path}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-enpoi-pair-id': identity.deviceId,
        'x-enpoi-pair-sealed': '1',
      },
      body: JSON.stringify(body),
    })
    return response.ok
  }

  /** Live pair events for Web/TUI. */
  @Remote({ name: 'pairs.watch', mode: 'stream' })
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
    const endpoint = view?.endpoints[0]?.url
    if (endpoint === undefined) return false
    const path = '/api/connections/pair/rekey'
    const body = seal(oldSealKey, JSON.stringify(next), requestAad('POST', path, deviceId))
    const response = await fetch(`${endpoint.replace(/\/$/u, '')}/api/connections/pair/rekey`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-enpoi-pair-id': deviceId, 'x-enpoi-pair-sealed': '1' },
      body: JSON.stringify(body),
    })
    return response.ok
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
    ) => void).call(ctx, 'connection/request', async (req, _res, next) => {
      if (!req.url?.startsWith('/api/peer/') || !isSealedRequest(req)) {
        await next()
        return
      }
      await prepareSealedRequest(req, _res, this.store, this.replay)
      await next()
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
        else if (record.op === 'remove' && typeof record.deviceId === 'string') await this.store.removePair(record.deviceId)
        else if (record.op === 'rename' && typeof record.deviceId === 'string' && typeof record.name === 'string') {
          await this.store.renamePair(record.deviceId, record.name)
        } else if (record.op === 'rekey' && typeof record.deviceId === 'string') {
          await this.rekey({ deviceId: record.deviceId })
        } else if (record.op === 'sync-now') {
          await this.sync.syncNow(typeof record.deviceId === 'string' ? record.deviceId : undefined)
        } else if (record.op === 'sync-set' && typeof record.deviceId === 'string'
          && typeof record.category === 'string' && typeof record.mode === 'string') {
          await this.sync.setMode(record.deviceId, record.category as SyncCategoryId, record.mode as SyncMode)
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
    if (!this.admit(req.socket.remoteAddress ?? 'unknown')) {
      respond(res, 429, { ok: false, error: 'too many pairing requests' })
      return
    }
    try {
      if (req.method === 'POST' && suffix === '/request') {
        const body = await readJson(req)
        const value = await this.store.handleJoin(body)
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
      if (req.method === 'POST' && (suffix === '/revoke' || suffix === '/update' || suffix === '/rekey')) {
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
   * route into a cheap online check for invite nonces.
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

  private async sealedControl(req: IncomingMessage, res: ServerResponse, suffix: string): Promise<void> {
    const pairId = req.headers['x-enpoi-pair-id']
    if (typeof pairId !== 'string') { respond(res, 400, { ok: false }); return }
    const secret = this.store.secretFor(pairId)
    if (secret === undefined) { respond(res, 404, { ok: false }); return }
    const raw = await readJson(req)
    const envelope = raw as Parameters<typeof open>[1]
    const aad = requestAad(req.method ?? 'POST', req.url ?? '', pairId)
    const plaintext = open(secret.sealKey, envelope, aad)
    if (!this.replay.accept(`${pairId}:${suffix}`, envelope.nonce, envelope.ts)) {
      respond(res, 409, { ok: false, error: 'sealed request replayed or expired' }); return
    }
    const value = JSON.parse(plaintext.toString('utf8')) as Record<string, unknown>
    if (suffix === '/revoke') {
      await this.store.removePair(pairId)
    } else if (suffix === '/update' && Array.isArray(value.endpoints)) {
      const endpoints = value.endpoints.filter(isEndpoint)
      await this.store.updateEndpoints(pairId, endpoints)
    } else if (suffix === '/rekey') {
      if (typeof value.sealKey !== 'string' || typeof value.outboundToken !== 'string' || typeof value.inboundToken !== 'string') {
        respond(res, 400, { ok: false }); return
      }
      await this.store.rewriteSecrets(pairId, {
        sealKey: value.sealKey,
        outboundToken: value.outboundToken,
        inboundToken: value.inboundToken,
      })
    }
    respond(res, 200, { ok: true })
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

function kindOf(url: string): ConnectionEndpoint['kind'] {
  if (/^https:\/\//u.test(url)) return 'tailnet'
  try {
    const host = new URL(url).hostname
    if (host === 'localhost' || host.startsWith('127.') || host === '::1') return 'loopback'
  } catch {
    return 'last-known'
  }
  return 'lan'
}

function toView(view: PairView): ConnectionsPairView {
  return { ...view, endpoints: rankEndpoints(view.endpoints, view.reachability) }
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

/** Stable plugin name. */
export const name = 'enpoi-connections'
/** No hard Host service dependency; routes attach when webServer exists. */
export const inject: string[] = []

/**
 * Mount the connections service.
 * @param ctx - Host context.
 * @param config - paths and advertised endpoints.
 */
export function apply(ctx: Context, config?: ConnectionsConfig): void {
  const service = new ConnectionsService(ctx, config ?? {})
  service.mount(ctx)
  service.sync.start()
}
