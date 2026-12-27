/**
 * Owner-side USB stick access service.
 *
 * Registers sticks from their cards, runs the relay client and link manager
 * while a relay address is configured and "Remote connection" is on, accepts
 * only the `access` stream kind from a stick, keeps at most one pending request
 * per stick, and stores signed grants. It never attaches a relay receiver on a
 * link to a stick.
 *
 * @module @deepseek-ai/dsh-api-stick-access/owner
 */

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { writeFileAtomic } from '@deepseek-ai/dsh-atomic-write'
import {
  getLinkId,
  LinkError,
  LinkManager,
  RelayClient,
  type LinkIdentity,
  type LinkLimits,
  type LinkStream,
  type PeerIdentity,
  type RelayClientOptions,
  type SecureLink,
} from '@deepseek-ai/dsh-api-relay/link'
import { isDeviceId, type RelayLogEntry } from '@deepseek-ai/dsh-api-relay/protocol'
import type { PairStore } from '@deepseek-ai/dsh-api-peer'
import {
  ACCESS_STREAM_KIND,
  parseAccessHeader,
  sendAccessMessage,
  type AccessMessage,
  type AccessRequestHeader,
} from './access-protocol.ts'
import {
  cardFingerprint,
  decodeStickCard,
  encodeInvite,
  encodeOwnerCard,
  type StickCard,
} from './card.ts'
import { comparisonCodeForLink } from './code.ts'
import {
  GrantStore,
  grantExpired,
  newGrantId,
  signGrant,
  verifyGrant,
  type GrantFields,
  type SignedGrant,
} from './grant.ts'

/** One registered stick. */
export interface StickRecord {
  readonly deviceId: string
  readonly name: string
  readonly x25519: string
  readonly ed25519: string
  readonly fingerprint: string
  readonly addedAt: number
}

/** One pending access request shown to the owner. */
export interface PendingAccessRequest {
  readonly stickId: string
  readonly stickName: string
  readonly pcName: string
  readonly system: string
  readonly user: string
  readonly machineId: string | null
  readonly machineIdError?: string
  readonly softwareVersion: string
  readonly code: string
  readonly requestedAt: number
  readonly linkId: string
}

/** Owner-side change event. */
export type StickAccessEvent =
  | { readonly type: 'stick-registered'; readonly stick: StickRecord }
  | { readonly type: 'stick-blocked'; readonly stickId: string }
  | { readonly type: 'request'; readonly request: PendingAccessRequest }
  | { readonly type: 'request-ended'; readonly stickId: string }
  | { readonly type: 'approved'; readonly grant: SignedGrant }
  | { readonly type: 'refused'; readonly stickId: string }
  | { readonly type: 'revoked'; readonly grant: SignedGrant; readonly reason: 'revoked' | 'expired' | 'blocked' }
  | { readonly type: 'grant-expired'; readonly grant: SignedGrant }
  | { readonly type: 'relay-state'; readonly running: boolean }

/** Options for {@link StickAccessOwner}. */
export interface StickAccessOwnerOptions {
  /** Pair store owning the owner identity and stick pair entries. */
  readonly pairStore: PairStore
  /** Directory for sticks and grants. */
  readonly storeDir: string
  /** Relay WebSocket URL; omitted keeps the relay stopped. */
  readonly relayUrl?: string
  /** "Remote connection" switch; default always on. */
  readonly remoteEnabled?: () => boolean
  /** Clock; default `Date.now`. */
  readonly now?: () => number
  /** Change event sink. */
  readonly emit?: (event: StickAccessEvent) => void
  /** Relay log sink. */
  readonly log?: (entry: RelayLogEntry) => void
  /** Relay client overrides for tests. */
  readonly relayClient?: Partial<Pick<RelayClientOptions, 'reconnect' | 'heartbeatTimeoutMs' | 'signinTimeoutMs' | 'connectTimeoutMs' | 'rateLimitRetryMs'>>
  /** Link limits override for tests. */
  readonly linkLimits?: Partial<LinkLimits>
}

interface StickDocument {
  readonly version: 1
  readonly sticks: readonly StickRecord[]
  readonly blocked: readonly string[]
}

interface AccessSession {
  readonly stickId: string
  readonly link: SecureLink
  readonly stream: LinkStream
  readonly linkId: string
  readonly request: AccessRequestHeader
  readonly code: string
  readonly requestedAt: number
  status: 'pending' | 'approved'
  grantId?: string
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function parseStickRecord(value: unknown): StickRecord {
  if (!isRecord(value)) throw new Error('stick record must be an object')
  const allowed = new Set(['deviceId', 'name', 'x25519', 'ed25519', 'fingerprint', 'addedAt'])
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) throw new Error(`stick record has unknown field ${key}`)
  }
  if (!isDeviceId(value.deviceId)) throw new Error('stick record has an invalid deviceId')
  if (typeof value.name !== 'string' || value.name.length === 0 || value.name.length > 64) {
    throw new Error('stick record has an invalid name')
  }
  if (typeof value.x25519 !== 'string' || typeof value.ed25519 !== 'string' || typeof value.fingerprint !== 'string') {
    throw new Error('stick record has invalid keys')
  }
  if (typeof value.addedAt !== 'number' || !Number.isSafeInteger(value.addedAt)) {
    throw new Error('stick record has an invalid addedAt')
  }
  return {
    deviceId: value.deviceId,
    name: value.name,
    x25519: value.x25519,
    ed25519: value.ed25519,
    fingerprint: value.fingerprint,
    addedAt: value.addedAt,
  }
}

/**
 * Owner-side stick access service.
 */
export class StickAccessOwner {
  private readonly pairStore: PairStore
  private readonly storeDir: string
  private readonly relayUrl: string | undefined
  private readonly remoteEnabled: () => boolean
  private readonly now: () => number
  private readonly emit: (event: StickAccessEvent) => void
  private readonly log: (entry: RelayLogEntry) => void
  private readonly relayClientOverrides: StickAccessOwnerOptions['relayClient']
  private readonly linkLimits: Partial<LinkLimits> | undefined
  private readonly sticks = new Map<string, StickRecord>()
  private readonly blocked = new Set<string>()
  private readonly grants: GrantStore
  private readonly sessions = new Map<string, AccessSession>()
  private readonly expiryTimers = new Map<string, NodeJS.Timeout>()
  private relayClient: RelayClient | undefined
  private linkManager: LinkManager | undefined
  private offLink: (() => void) | undefined
  private relayRunning = false
  private stopped = false
  private loaded = false

  /**
   * @param options - pair store, store directory, relay URL, switch, and sinks.
   */
  constructor(options: StickAccessOwnerOptions) {
    this.pairStore = options.pairStore
    this.storeDir = options.storeDir
    this.relayUrl = options.relayUrl
    this.remoteEnabled = options.remoteEnabled ?? (() => true)
    this.now = options.now ?? Date.now
    this.emit = options.emit ?? (() => { /* events are opt-in */ })
    this.log = options.log ?? (() => { /* logging is opt-in */ })
    this.relayClientOverrides = options.relayClient
    this.linkLimits = options.linkLimits
    const identity = this.pairStore.identity()
    this.grants = new GrantStore({
      path: join(this.storeDir, 'grants.json'),
      owner: { deviceId: identity.deviceId, keys: identity.keys },
      now: this.now,
    })
  }

  /** Owner identity used for relay sign-in and grant signing. */
  private identity(): LinkIdentity {
    const identity = this.pairStore.identity()
    return { deviceId: identity.deviceId, name: identity.name, keys: identity.keys }
  }

  /** Load persisted sticks and grants and start the relay when allowed. */
  start(): void {
    if (this.stopped) throw new Error('stick access owner is stopped')
    this.load()
    this.scheduleAllExpiry()
    this.syncRelay()
  }

  /** Stop the relay, close links, and clear timers. */
  stop(): void {
    if (this.stopped) return
    this.stopped = true
    this.stopRelay()
    this.clearExpiryTimers()
    this.closeAllSessions('stopped')
  }

  /** Re-evaluate the relay switch; call after "Remote connection" changes. */
  refresh(): void {
    if (this.stopped) return
    this.load()
    this.syncRelay()
  }

  /** Whether the relay client is currently running. */
  get relayActive(): boolean {
    return this.relayRunning
  }

  /** Whether the relay client is signed in and ready. */
  get relayReady(): boolean {
    return this.relayClient?.state === 'ready'
  }

  /** Resolves when the relay client is signed in; rejects when it is not running. */
  async whenRelayReady(): Promise<void> {
    const client = this.relayClient
    if (client === undefined) throw new Error('relay is not running')
    await client.whenReady()
  }

  /**
   * Open or reuse the encrypted link to one registered stick. The owner device
   * uses this link to reach the PC; it never attaches a relay receiver.
   * @param stickId - stick device id.
   * @returns the established link.
   */
  async linkToStick(stickId: string): Promise<SecureLink> {
    this.load()
    if (this.sticks.get(stickId) === undefined || this.blocked.has(stickId)) {
      throw new Error('stick is not registered')
    }
    const manager = this.linkManager
    if (manager === undefined) throw new Error('relay is not running')
    return await manager.linkTo(stickId)
  }

  /** The owner's public card. */
  ownerCard(): string {
    const identity = this.identity()
    return encodeOwnerCard({
      version: 1,
      deviceId: identity.deviceId,
      name: identity.name,
      x25519: identity.keys.x25519Public,
      ed25519: identity.keys.ed25519Public,
    })
  }

  /**
   * Register a stick from its card and add it to the relay or create a ticket.
   * @param cardText - `enpoi-stick:v1:` card.
   * @param options - `add` registers directly; `ticket` returns an invite.
   * @returns the stored stick and, for `ticket`, the invite text.
   */
  async registerStick(
    cardText: string,
    options: { readonly mode?: 'add' | 'ticket' } = {},
  ): Promise<{ readonly stick: StickRecord; readonly mode: 'add' | 'ticket'; readonly invite?: string }> {
    this.load()
    const card: StickCard = decodeStickCard(cardText)
    if (card.deviceId === this.identity().deviceId) throw new Error('cannot register this device as a stick')
    const existingPair = this.pairStore.listPairs().find(pair => pair.deviceId === card.deviceId)
    if (existingPair !== undefined && existingPair.stick !== true) {
      throw new Error('device is already paired as a normal device')
    }
    const record: StickRecord = {
      deviceId: card.deviceId,
      name: card.name,
      x25519: card.x25519,
      ed25519: card.ed25519,
      fingerprint: cardFingerprint(card),
      addedAt: this.now(),
    }
    this.sticks.set(record.deviceId, record)
    this.blocked.delete(record.deviceId)
    await this.persistSticks()
    await this.ensureStickPair(record)
    this.emit({ type: 'stick-registered', stick: record })
    const mode = options.mode ?? 'add'
    const client = this.requireRelay()
    const owner = {
      version: 1 as const,
      deviceId: this.identity().deviceId,
      name: this.identity().name,
      x25519: this.identity().keys.x25519Public,
      ed25519: this.identity().keys.ed25519Public,
    }
    if (mode === 'add') {
      try {
        await client.addDevice({ deviceId: record.deviceId, name: record.name, ed25519Public: record.ed25519 })
      } catch (error) {
        if (!(error instanceof LinkError && error.message === 'already-exists')) throw error
      }
      const invite = encodeInvite({ version: 1, relayUrl: this.relayUrl ?? '', owner })
      return { stick: record, mode, invite }
    }
    try {
      const ticket = await client.requestTicket({ deviceId: record.deviceId, name: record.name, ed25519Public: record.ed25519 })
      const invite = encodeInvite({
        version: 1,
        relayUrl: this.relayUrl ?? '',
        ticket: ticket.ticket,
        expiresAt: ticket.expiresAt,
        owner,
      })
      return { stick: record, mode, invite }
    } catch (error) {
      if (!(error instanceof LinkError && error.message === 'already-exists')) throw error
      const invite = encodeInvite({ version: 1, relayUrl: this.relayUrl ?? '', owner })
      return { stick: record, mode, invite }
    }
  }

  /** Registered sticks. */
  listSticks(): readonly StickRecord[] {
    this.load()
    return [...this.sticks.values()]
  }

  /** Pending access requests, at most one per stick. */
  listPending(): readonly PendingAccessRequest[] {
    this.load()
    const pending: PendingAccessRequest[] = []
    for (const session of this.sessions.values()) {
      if (session.status !== 'pending') continue
      pending.push(this.pendingView(session))
    }
    return pending
  }

  /** Current grants, excluding expired ones. */
  listGrants(): readonly SignedGrant[] {
    this.load()
    const now = this.now()
    return this.grants.list().filter(grant => !grantExpired(grant, now))
  }

  /**
   * Approve the pending request for one stick.
   * @param stickId - stick device id.
   * @param options - optional absolute expiry timestamp.
   * @returns the signed grant.
   */
  async approve(stickId: string, options: { readonly expiresAt?: number } = {}): Promise<SignedGrant> {
    this.load()
    const session = this.sessions.get(stickId)
    if (session === undefined || session.status !== 'pending') throw new Error('no pending request for this stick')
    const now = this.now()
    if (options.expiresAt !== undefined && options.expiresAt <= now) throw new Error('grant expiry must be in the future')
    const fields: GrantFields = {
      version: 1,
      grantId: newGrantId(),
      stickId,
      machineId: session.request.machineId,
      ownerDeviceId: this.identity().deviceId,
      scope: 'access',
      devices: [this.identity().deviceId],
      models: [],
      issuedAt: now,
      expiresAt: options.expiresAt ?? null,
    }
    const grant = signGrant(fields, this.identity().keys)
    await this.grants.add(grant)
    this.scheduleExpiry(grant)
    session.status = 'approved'
    session.grantId = grant.grantId
    await this.send(session, { type: 'approved', grant })
    this.emit({ type: 'approved', grant })
    return grant
  }

  /**
   * Refuse the pending request for one stick.
   * @param stickId - stick device id.
   */
  async refuse(stickId: string): Promise<void> {
    this.load()
    const session = this.sessions.get(stickId)
    if (session === undefined || session.status !== 'pending') throw new Error('no pending request for this stick')
    await this.send(session, { type: 'refused' })
    session.stream.end()
    this.sessions.delete(stickId)
    this.emit({ type: 'refused', stickId })
  }

  /**
   * Revoke one grant: delete it, tell the matching live session, close its
   * link, and remove the stick pair entry when no other grant remains.
   * @param grantId - grant id.
   * @returns true when a grant was removed.
   */
  async revoke(grantId: string): Promise<boolean> {
    this.load()
    const grant = this.grants.get(grantId)
    if (grant === undefined) return false
    await this.grants.remove(grantId)
    this.clearExpiryTimer(grantId)
    await this.endGrantSession(grant, 'revoked')
    await this.removePairIfUnused(grant.stickId)
    this.emit({ type: 'revoked', grant, reason: 'revoked' })
    return true
  }

  /**
   * Block a stick: remove every grant, close its link, remove its pair entry,
   * and remove it from the relay.
   * @param stickId - stick device id.
   */
  async blockStick(stickId: string): Promise<void> {
    this.load()
    const removed = await this.grants.removeForStick(stickId)
    for (const grant of removed) this.clearExpiryTimer(grant.grantId)
    const session = this.sessions.get(stickId)
    if (session !== undefined) {
      await this.send(session, { type: 'revoked', reason: 'blocked' })
      session.link.close('blocked')
      this.sessions.delete(stickId)
    }
    await this.pairStore.removePair(stickId)
    this.sticks.delete(stickId)
    this.blocked.add(stickId)
    await this.persistSticks()
    if (this.relayClient?.state === 'ready') {
      try { await this.relayClient.removeDevice(stickId) } catch { /* relay may already have dropped it */ }
    }
    for (const grant of removed) this.emit({ type: 'revoked', grant, reason: 'blocked' })
    this.emit({ type: 'stick-blocked', stickId })
  }

  /**
   * Remove expired grants and end their live sessions. Timers call this too.
   */
  async checkExpiry(): Promise<void> {
    this.load()
    const expired = await this.grants.removeExpired(this.now())
    for (const grant of expired) {
      this.clearExpiryTimer(grant.grantId)
      await this.endGrantSession(grant, 'expired')
      await this.removePairIfUnused(grant.stickId)
      this.emit({ type: 'grant-expired', grant })
      this.emit({ type: 'revoked', grant, reason: 'expired' })
    }
  }

  private load(): void {
    if (this.loaded) return
    this.loaded = true
    this.grants.load()
    let raw: string
    try {
      raw = readFileSync(join(this.storeDir, 'sticks.json'), 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
      throw error
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch {
      throw new Error('stick store is not valid JSON')
    }
    if (!isRecord(parsed) || parsed.version !== 1 || !Array.isArray(parsed.sticks) || !Array.isArray(parsed.blocked)) {
      throw new Error('stick store must be {version: 1, sticks: [...], blocked: [...]}')
    }
    for (const entry of parsed.sticks) {
      const record = parseStickRecord(entry)
      this.sticks.set(record.deviceId, record)
    }
    for (const id of parsed.blocked) {
      if (typeof id !== 'string' || !isDeviceId(id)) throw new Error('stick store has an invalid blocked id')
      this.blocked.add(id)
    }
  }

  private async persistSticks(): Promise<void> {
    const document: StickDocument = {
      version: 1,
      sticks: [...this.sticks.values()],
      blocked: [...this.blocked],
    }
    await writeFileAtomic(join(this.storeDir, 'sticks.json'), `${JSON.stringify(document, undefined, 2)}\n`, {
      mode: 0o600,
      dirMode: 0o700,
    })
  }

  private async ensureStickPair(record: StickRecord): Promise<void> {
    if (this.pairStore.isStickPair(record.deviceId)) return
    const existing = this.pairStore.listPairs().find(pair => pair.deviceId === record.deviceId)
    if (existing !== undefined && existing.stick !== true) {
      throw new Error('device is already paired as a normal device')
    }
    await this.pairStore.writeStickPair({
      deviceId: record.deviceId,
      name: record.name,
      fingerprint: record.fingerprint,
    })
  }

  private requireRelay(): RelayClient {
    if (this.relayClient === undefined || this.relayClient.state !== 'ready') {
      throw new Error('relay is not connected; enable Remote connection and configure a relay address')
    }
    return this.relayClient
  }

  private syncRelay(): void {
    const shouldRun = !this.stopped && this.relayUrl !== undefined && this.relayUrl !== '' && this.remoteEnabled()
    if (shouldRun && !this.relayRunning) this.startRelay()
    else if (!shouldRun && this.relayRunning) this.stopRelay()
  }

  private startRelay(): void {
    if (this.relayUrl === undefined || this.relayUrl === '') return
    const identity = this.identity()
    const client = new RelayClient({
      url: this.relayUrl,
      identity,
      ...this.relayClientOverrides,
      log: this.log,
      now: this.now,
    })
    const manager = new LinkManager({
      client,
      local: identity,
      peer: deviceId => this.peerOf(deviceId),
      ...(this.linkLimits === undefined ? {} : { limits: this.linkLimits }),
      log: this.log,
    })
    this.relayClient = client
    this.linkManager = manager
    this.offLink = manager.onLink((link) => { this.handleLink(link) })
    this.relayRunning = true
    client.start()
    void client.whenReady().then(async () => {
      for (const stickId of this.blocked) {
        try { await client.removeDevice(stickId) } catch { /* already removed or not registered */ }
      }
    }).catch(() => { /* sign-in failure is reported by the relay client */ })
    this.emit({ type: 'relay-state', running: true })
  }

  private stopRelay(): void {
    if (!this.relayRunning) return
    this.relayRunning = false
    this.offLink?.()
    this.offLink = undefined
    this.linkManager?.close()
    this.linkManager = undefined
    this.relayClient?.stop()
    this.relayClient = undefined
    this.closeAllSessions('relay-stopped')
    this.emit({ type: 'relay-state', running: false })
  }

  private peerOf(deviceId: string): PeerIdentity | undefined {
    const stick = this.sticks.get(deviceId)
    if (stick === undefined || this.blocked.has(deviceId)) return undefined
    return { deviceId: stick.deviceId, name: stick.name, ed25519Public: stick.ed25519 }
  }

  private handleLink(link: SecureLink): void {
    const stick = this.sticks.get(link.peer.deviceId)
    if (stick === undefined || this.blocked.has(link.peer.deviceId)) {
      link.close('unknown-stick')
      return
    }
    link.onStream(ACCESS_STREAM_KIND, async (stream) => { await this.handleAccessStream(link, stream) })
    void link.closed.then(() => { this.onLinkClosed(link) })
  }

  private async handleAccessStream(link: SecureLink, stream: LinkStream): Promise<void> {
    const stickId = link.peer.deviceId
    const stick = this.sticks.get(stickId)
    if (stick === undefined || this.blocked.has(stickId)) {
      stream.cancel('unknown-stick')
      return
    }
    const existing = this.sessions.get(stickId)
    if (existing !== undefined) {
      if (existing.link === link) {
        stream.cancel('already-open')
        return
      }
      existing.link.close('replaced')
      this.sessions.delete(stickId)
    }
    let request: AccessRequestHeader
    try {
      request = parseAccessHeader(stream.header)
    } catch {
      stream.cancel('malformed')
      return
    }
    let code: string
    const linkId = getLinkId(link)
    if (linkId === undefined) {
      stream.cancel('protocol')
      return
    }
    try {
      code = comparisonCodeForLink(link, request.machineId)
    } catch {
      stream.cancel('protocol')
      return
    }
    const session: AccessSession = {
      stickId,
      link,
      stream,
      linkId,
      request,
      code,
      requestedAt: this.now(),
      status: 'pending',
    }
    const stored = this.grants.find(stickId, request.machineId)
    if (stored !== undefined) {
      if (grantExpired(stored, this.now())) {
        await this.grants.remove(stored.grantId)
        this.clearExpiryTimer(stored.grantId)
        this.emit({ type: 'grant-expired', grant: stored })
      } else {
        try {
          verifyGrant(stored, this.identity().keys.ed25519Public, {
            stickId,
            machineId: request.machineId,
            ownerDeviceId: this.identity().deviceId,
          }, this.now())
          await this.ensureStickPair(stick)
          session.status = 'approved'
          session.grantId = stored.grantId
          this.sessions.set(stickId, session)
          this.scheduleExpiry(stored)
          await this.send(session, { type: 'approved', grant: stored })
          this.emit({ type: 'approved', grant: stored })
          await this.consumeStream(session)
          return
        } catch {
          await this.grants.remove(stored.grantId)
          this.clearExpiryTimer(stored.grantId)
        }
      }
    }
    this.sessions.set(stickId, session)
    await this.send(session, { type: 'waiting' })
    this.emit({ type: 'request', request: this.pendingView(session) })
    await this.consumeStream(session)
  }

  private async consumeStream(session: AccessSession): Promise<void> {
    try {
      for await (const _chunk of session.stream) {
        // The stick sends no further messages after the header.
      }
    } catch {
      // A cancelled or closed stream ends the request.
    } finally {
      if (this.sessions.get(session.stickId) === session) {
        this.sessions.delete(session.stickId)
        if (session.status === 'pending') this.emit({ type: 'request-ended', stickId: session.stickId })
      }
    }
  }

  private onLinkClosed(link: SecureLink): void {
    for (const [stickId, session] of [...this.sessions]) {
      if (session.link !== link) continue
      this.sessions.delete(stickId)
      if (session.status === 'pending') this.emit({ type: 'request-ended', stickId })
    }
  }

  private pendingView(session: AccessSession): PendingAccessRequest {
    const stick = this.sticks.get(session.stickId)
    return {
      stickId: session.stickId,
      stickName: stick?.name ?? session.stickId,
      pcName: session.request.pcName,
      system: session.request.system,
      user: session.request.user,
      machineId: session.request.machineId,
      ...(session.request.machineIdError === undefined ? {} : { machineIdError: session.request.machineIdError }),
      softwareVersion: session.request.softwareVersion,
      code: session.code,
      requestedAt: session.requestedAt,
      linkId: session.linkId,
    }
  }

  private async send(session: AccessSession, message: AccessMessage): Promise<void> {
    try {
      await sendAccessMessage(session.stream, message)
    } catch {
      // The link may already be closing; the stored grant still applies on reconnect.
    }
  }

  private async endGrantSession(grant: SignedGrant, reason: 'revoked' | 'expired'): Promise<void> {
    const session = this.sessions.get(grant.stickId)
    if (session === undefined) return
    const matches = session.grantId === grant.grantId
      || (session.status === 'pending' && session.request.machineId === grant.machineId)
    if (!matches) return
    await this.send(session, { type: 'revoked', reason })
    session.link.close(reason)
    this.sessions.delete(grant.stickId)
  }

  private async removePairIfUnused(stickId: string): Promise<void> {
    const remaining = this.grants.list().some(grant => grant.stickId === stickId)
    if (!remaining) await this.pairStore.removePair(stickId)
  }

  private closeAllSessions(reason: string): void {
    for (const [stickId, session] of [...this.sessions]) {
      session.link.close(reason)
      this.sessions.delete(stickId)
      if (session.status === 'pending') this.emit({ type: 'request-ended', stickId })
    }
  }

  private scheduleAllExpiry(): void {
    for (const grant of this.grants.list()) this.scheduleExpiry(grant)
  }

  private scheduleExpiry(grant: SignedGrant): void {
    if (grant.expiresAt === null) return
    this.clearExpiryTimer(grant.grantId)
    const delay = Math.max(0, grant.expiresAt - this.now())
    const timer = setTimeout(() => {
      this.expiryTimers.delete(grant.grantId)
      void this.checkExpiry().catch(() => { /* expiry is retried on the next check */ })
    }, delay)
    timer.unref()
    this.expiryTimers.set(grant.grantId, timer)
  }

  private clearExpiryTimer(grantId: string): void {
    const timer = this.expiryTimers.get(grantId)
    if (timer !== undefined) {
      clearTimeout(timer)
      this.expiryTimers.delete(grantId)
    }
  }

  private clearExpiryTimers(): void {
    for (const timer of this.expiryTimers.values()) clearTimeout(timer)
    this.expiryTimers.clear()
  }
}
