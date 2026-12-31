/**
 * Owner-side USB stick access service.
 *
 * Registers sticks from their cards, runs the relay client and link manager
 * while a relay address is configured and "Remote connection" is on, accepts
 * only the `access` stream kind from a stick, keeps at most one pending request
 * per stick, and stores signed grants. It never attaches a relay receiver on a
 * link to a stick. Every per-stick mutation is serialized so approve, refuse,
 * revoke, block, registration, expiry, and auto-approve cannot interleave.
 *
 * @module @deepseek-ai/dsh-api-stick-access/owner
 */

import { readFileSync, statSync } from 'node:fs'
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
import { createRelayCarrier, DEFAULT_ALLOWED_PATHS, type CarrierWebSocket } from '@deepseek-ai/dsh-api-relay/carrier'
import { sanitizeName, uniqueAlias, type PairStore } from '@deepseek-ai/dsh-api-peer'
import {
  ACCESS_STREAM_KIND,
  parseAccessHeader,
  readStickAccessMessages,
  sendAccessMessage,
  type AccessMessage,
  type AccessRequestHeader,
} from './access-protocol.ts'
import {
  cardFingerprint,
  decodeStickCard,
  encodeInvite,
  encodeOwnerCard,
  type DeviceCard,
  type StickCard,
} from './card.ts'
import {
  ENROL_FILE_NAME,
  ENROL_TTL_MS,
  EnrolmentStore,
  decodeEnrolCard,
  encodeEnrolment,
  enrolHmacInput,
  hashEnrolSecret,
  newEnrolSecret,
  newEnrolmentId,
  relayHostOf,
  verifyEnrolHmac,
  type AcceptedEnrolmentStick,
  type EnrolmentRecord,
} from './enrol.ts'
import { comparisonCodeForLink } from './code.ts'
import {
  GrantStore,
  grantExpired,
  newGrantId,
  signGrant,
  verifyGrant,
  type GrantFields,
  type GrantPc,
  type SignedGrant,
} from './grant.ts'
import { sanitizeDisplayText } from './text.ts'

/** Maximum timer delay accepted by Node; longer expiries re-arm. */
const MAX_TIMEOUT_MS = 2_147_000_000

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

/** One stick the owner device can call while its link is approved. */
export interface StickCallTarget {
  /** Bridge-facing target name: the stick name cleaned and made unique. */
  readonly name: string
  /** Stick device id. */
  readonly deviceId: string
  /** Stick display name as registered. */
  readonly stickName: string
  /** Owner device name reported in the handshake. */
  readonly ownerName: string
  /** Whether the approved link and credential are currently present. */
  readonly online: boolean
  /** Alias the stick assigned to this owner device (wire target alias). */
  readonly alias: string
  /** Synthetic carrier endpoint; present when online. */
  readonly endpoint?: string
  /** Per-link bearer credential; present when online and never persisted. */
  readonly credential?: string
  /** Relay carrier fetch; present when online. */
  readonly fetch?: typeof fetch
  /** Relay carrier WebSocket; present when online. */
  readonly webSocket?: (url: string, headers?: Readonly<Record<string, string>>) => CarrierWebSocket
}

/** Handler for one approved stream kind on a link to a stick. */
export type ApprovedStreamHandler = (stream: LinkStream, grant: SignedGrant, link: SecureLink) => Promise<void>

/** One running stream served on an approved link. */
interface ApprovedStreamEntry {
  readonly kind: string
  readonly link: SecureLink
  readonly stream: LinkStream
}

/** Owner-side change event. */
export type StickAccessEvent =
  | { readonly type: 'stick-registered'; readonly stick: StickRecord }
  | { readonly type: 'stick-blocked'; readonly stickId: string }
  | { readonly type: 'request'; readonly request: PendingAccessRequest }
  | { readonly type: 'request-ended'; readonly stickId: string }
  | { readonly type: 'approved'; readonly grant: SignedGrant }
  | { readonly type: 'refused'; readonly stickId: string }
  | { readonly type: 'revoked'; readonly grant: SignedGrant; readonly reason: 'revoked' | 'expired' | 'blocked' | 'pair-removed' }
  | { readonly type: 'grant-expired'; readonly grant: SignedGrant }
  | { readonly type: 'target-state'; readonly stickId: string; readonly online: boolean; readonly targetName: string }
  | { readonly type: 'relay-state'; readonly running: boolean }
  | { readonly type: 'enrol-reused'; readonly message: string }
  | { readonly type: 'enrol-refused'; readonly message: string }

/** Options for {@link StickAccessOwner}. */
export interface StickAccessOwnerOptions {
  /** Pair store owning the owner identity and stick pair entries. */
  readonly pairStore: PairStore
  /** Directory for sticks and grants. */
  readonly storeDir: string
  /** Relay WebSocket URL; omitted keeps the relay stopped. */
  readonly relayUrl?: string
  /** "Remote connection" switch; default off. */
  readonly remoteEnabled?: () => boolean
  /** Clock; default `Date.now`. */
  readonly now?: () => number
  /** Change event sink. */
  readonly emit?: (event: StickAccessEvent) => void
  /** Relay log sink. */
  readonly log?: (entry: RelayLogEntry) => void
  /** Relay client overrides for tests. */
  readonly relayClient?: Partial<Pick<RelayClientOptions, 'reconnect' | 'heartbeatTimeoutMs' | 'signinTimeoutMs' | 'connectTimeoutMs' | 'rateLimitRetryMs' | 'protocol'>>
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
  /** Per-link bearer credential received from the stick; memory only. */
  credential?: string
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
  if (typeof value.name !== 'string') throw new Error('stick record has an invalid name')
  const name = sanitizeDisplayText(value.name, 64)
  if (name.length === 0) throw new Error('stick record has an invalid name')
  if (typeof value.x25519 !== 'string' || typeof value.ed25519 !== 'string' || typeof value.fingerprint !== 'string') {
    throw new Error('stick record has invalid keys')
  }
  if (typeof value.addedAt !== 'number' || !Number.isSafeInteger(value.addedAt)) {
    throw new Error('stick record has an invalid addedAt')
  }
  return {
    deviceId: value.deviceId,
    name,
    x25519: value.x25519,
    ed25519: value.ed25519,
    fingerprint: value.fingerprint,
    addedAt: value.addedAt,
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Owner-side stick access service.
 */
export class StickAccessOwner {
  private readonly pairStore: PairStore
  private readonly storeDir: string
  private relayAddress: string | undefined
  private readonly remoteEnabled: () => boolean
  private readonly now: () => number
  private readonly emit: (event: StickAccessEvent) => void
  private readonly log: (entry: RelayLogEntry) => void
  private readonly relayClientOverrides: StickAccessOwnerOptions['relayClient']
  private readonly linkLimits: Partial<LinkLimits> | undefined
  private readonly sticks = new Map<string, StickRecord>()
  private readonly blocked = new Set<string>()
  private readonly grants: GrantStore
  private readonly enrolments: EnrolmentStore
  private readonly sessions = new Map<string, AccessSession>()
  private readonly approvedHandlers = new Map<string, ApprovedStreamHandler>()
  private readonly approvedStreams = new Set<ApprovedStreamEntry>()
  private readonly activeLinks = new Set<SecureLink>()
  private readonly linkKindDisposers = new Map<SecureLink, Map<string, () => void>>()
  private readonly expiryTimers = new Map<string, NodeJS.Timeout>()
  private readonly stickLocks = new Map<string, Promise<void>>()
  private enrolLock: Promise<void> = Promise.resolve()
  private enrolExpiryTimer: NodeJS.Timeout | undefined
  private enrolError: string | undefined
  private readonly pendingRevocations = new Set<string>()
  /** Last target state sent to the browser for each stick. */
  private readonly targetStates = new Map<string, { readonly online: boolean; readonly targetName: string }>()
  /** Sticks whose pair entry this service is removing itself. */
  private readonly ownPairRemovals = new Set<string>()
  private readonly offPairEvent: () => void
  private relayClient: RelayClient | undefined
  private linkManager: LinkManager | undefined
  private offLink: (() => void) | undefined
  private offEnrolClaim: (() => void) | undefined
  private offRelayError: (() => void) | undefined
  private relayRunning = false
  private stopped = false
  private loaded = false
  private loadError: Error | undefined

  /**
   * @param options - pair store, store directory, relay URL, switch, and sinks.
   */
  constructor(options: StickAccessOwnerOptions) {
    this.pairStore = options.pairStore
    this.storeDir = options.storeDir
    this.relayAddress = options.relayUrl
    this.remoteEnabled = options.remoteEnabled ?? (() => false)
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
    this.enrolments = new EnrolmentStore({
      path: join(this.storeDir, 'enrolments.json'),
      now: this.now,
    })
    this.offPairEvent = this.pairStore.onEvent((event) => {
      if (event.type === 'pair-removed' && event.deviceId !== undefined && !this.ownPairRemovals.has(event.deviceId)) {
        void this.handlePairRemoved(event.deviceId).catch(() => { /* access was already cut */ })
      }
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
    this.pruneEnrolments()
    this.scheduleAllExpiry()
    this.scheduleEnrolExpiry()
    this.syncRelay()
  }

  /** Stop the relay, close links, and clear timers. */
  stop(): void {
    if (this.stopped) return
    this.stopped = true
    this.offPairEvent()
    this.stopRelay()
    this.clearExpiryTimers()
    if (this.enrolExpiryTimer !== undefined) {
      clearTimeout(this.enrolExpiryTimer)
      this.enrolExpiryTimer = undefined
    }
    this.closeAllSessions('stopped')
    this.cancelApprovedStreams(undefined, undefined, 'stopped')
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

  /** The configured relay address, or an empty string. */
  get relayUrl(): string {
    return this.relayAddress ?? ''
  }

  /** Last enrolment refusal or reuse report, when one happened. */
  get lastEnrolError(): string | undefined {
    return this.enrolError
  }

  /** Number of enrolment records still stored (active and accepted). */
  get enrolmentCount(): number {
    try {
      return this.enrolments.list().length
    } catch {
      return 0
    }
  }

  /**
   * Change the relay address at runtime. A changed address stops the current
   * relay connection and starts a new one when the switch is on.
   * @param url - relay WebSocket URL, or empty to stop.
   */
  setRelayUrl(url: string | undefined): void {
    const next = url === undefined || url === '' ? undefined : url
    if (next === this.relayAddress) return
    this.relayAddress = next
    if (this.relayRunning) this.stopRelay()
    this.syncRelay()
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

  /**
   * Serve one stream kind on links to sticks with a valid access grant. The
   * handler receives the stream and the current verified grant. Streams of
   * this kind are refused without a valid grant and cancelled when access ends.
   * @param kind - stream kind; `access` is reserved.
   * @param handler - called for each accepted stream.
   * @returns disposer that stops serving the kind and cancels its running streams.
   */
  serveApproved(kind: string, handler: ApprovedStreamHandler): () => void {
    if (kind === ACCESS_STREAM_KIND) throw new Error('the access stream kind cannot be served this way')
    if (!/^[a-z0-9][a-z0-9._-]{0,63}$/u.test(kind)) throw new Error('invalid stream kind')
    if (typeof handler !== 'function') throw new Error('handler must be a function')
    if (this.approvedHandlers.has(kind)) throw new Error(`stream kind ${kind} is already served`)
    this.approvedHandlers.set(kind, handler)
    for (const link of this.activeLinks) this.registerApprovedKind(link, kind)
    let disposed = false
    return () => {
      if (disposed) return
      disposed = true
      if (this.approvedHandlers.get(kind) !== handler) return
      this.approvedHandlers.delete(kind)
      for (const link of this.activeLinks) {
        const disposers = this.linkKindDisposers.get(link)
        const dispose = disposers?.get(kind)
        if (dispose !== undefined) {
          disposers?.delete(kind)
          try { dispose() } catch { /* the link may already be closed */ }
        }
      }
      this.cancelApprovedStreams(undefined, kind, 'handler-removed')
    }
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
    return await this.withStickLock(card.deviceId, async () => {
      if (card.deviceId === this.identity().deviceId) throw new Error('cannot register this device as a stick')
      const existing = this.sticks.get(card.deviceId)
      if (existing !== undefined && (existing.ed25519 !== card.ed25519 || existing.x25519 !== card.x25519)) {
        throw new Error('stick is already registered with different keys; block it first')
      }
      if (existing === undefined && this.grants.list().some(grant => grant.stickId === card.deviceId)) {
        throw new Error('stick has approvals; block it before registering new keys')
      }
      const existingPair = this.pairStore.listPairs().find(pair => pair.deviceId === card.deviceId)
      if (existingPair !== undefined && existingPair.stick !== true) {
        throw new Error('device is already paired as a normal device')
      }
      const record = await this.registerStickRecord(card, existing)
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
        const invite = encodeInvite({ version: 1, relayUrl: this.relayAddress ?? '', owner })
        return { stick: record, mode, invite }
      }
      try {
        const ticket = await client.requestTicket({ deviceId: record.deviceId, name: record.name, ed25519Public: record.ed25519 })
        const invite = encodeInvite({
          version: 1,
          relayUrl: this.relayAddress ?? '',
          ticket: ticket.ticket,
          expiresAt: ticket.expiresAt,
          owner,
        })
        return { stick: record, mode, invite }
      } catch (error) {
        if (!(error instanceof LinkError && error.message === 'already-exists')) throw error
        const invite = encodeInvite({ version: 1, relayUrl: this.relayAddress ?? '', owner })
        return { stick: record, mode, invite }
      }
    })
  }

  private async registerStickRecord(card: DeviceCard, existing?: StickRecord): Promise<StickRecord> {
    const record: StickRecord = {
      deviceId: card.deviceId,
      name: card.name,
      x25519: card.x25519,
      ed25519: card.ed25519,
      fingerprint: cardFingerprint(card),
      addedAt: existing?.addedAt ?? this.now(),
    }
    if (!this.pairStore.isStickPair(record.deviceId)) {
      await this.pairStore.writeStickPair({
        deviceId: record.deviceId,
        name: record.name,
        fingerprint: record.fingerprint,
      })
    }
    this.sticks.set(record.deviceId, record)
    this.blocked.delete(record.deviceId)
    await this.persistSticks()
    this.emit({ type: 'stick-registered', stick: record })
    return record
  }

  /**
   * Prepare a stick folder: register a one-time enrolment hash with the relay
   * and write `enrol.json` with the secret. The secret is never returned.
   * @param folder - stick data folder that receives `enrol.json`.
   * @returns the written path and expiry.
   */
  async prepareStick(folder: string): Promise<{ readonly path: string; readonly expiresAt: number }> {
    this.load()
    let isDirectory = false
    try {
      isDirectory = statSync(folder).isDirectory()
    } catch {
      isDirectory = false
    }
    if (!isDirectory) throw new Error(`stick folder is not a directory: ${folder}`)
    const client = this.requireRelay()
    if (client.protocol < 2) {
      throw new Error('The relay is too old for enrolment; update the relay first.')
    }
    const relayUrl = this.relayAddress ?? ''
    if (relayUrl === '') throw new Error('relay address is not configured')
    const now = this.now()
    const secret = newEnrolSecret()
    const hash = hashEnrolSecret(secret)
    const expiresAt = now + ENROL_TTL_MS
    try {
      await client.createEnrolment(hash, expiresAt)
    } catch (error) {
      if (error instanceof LinkError && error.message === 'update-required') {
        throw new Error('The relay is too old for enrolment; update the relay first.')
      }
      throw error
    }
    const record: EnrolmentRecord = {
      id: newEnrolmentId(),
      hash,
      relayUrl,
      ownerDeviceId: this.identity().deviceId,
      createdAt: now,
      expiresAt,
      secret,
    }
    await this.enrolments.add(record)
    const identity = this.identity()
    const path = join(folder, ENROL_FILE_NAME)
    try {
      await writeFileAtomic(path, encodeEnrolment({
        version: 1,
        relayUrl,
        owner: {
          version: 1,
          deviceId: identity.deviceId,
          name: identity.name,
          x25519: identity.keys.x25519Public,
          ed25519: identity.keys.ed25519Public,
        },
        secret,
        expiresAt,
      }), { mode: 0o600, dirMode: 0o700 })
    } catch (error) {
      await this.enrolments.remove(record.id).catch(() => { /* the record expires on its own */ })
      throw error
    }
    this.scheduleEnrolExpiry()
    return { path, expiresAt }
  }

  private withEnrolLock<T>(fn: () => Promise<T>): Promise<T> {
    const previous = this.enrolLock
    const next = previous.then(fn, fn)
    this.enrolLock = next.then(() => undefined, () => undefined)
    return next
  }

  private async handleEnrolClaim(claim: {
    readonly requestId: string
    readonly hash: string
    readonly deviceId: string
    readonly name: string
    readonly ed25519Public: string
    readonly card: string
    readonly hmac: string
  }): Promise<void> {
    await this.withEnrolLock(async () => {
      this.load()
      const client = this.relayClient
      if (client === undefined || client.state !== 'ready') return
      const now = this.now()
      const refuse = (code: string, message: string): void => {
        try { client.confirmEnrol(claim.requestId, false, code) } catch { /* the relay may be gone */ }
        this.log({ at: now, event: 'enrol-refused', deviceId: claim.deviceId, code })
        this.enrolError = message
        this.emit({ type: 'enrol-refused', message })
      }
      let card: DeviceCard
      try {
        card = decodeEnrolCard(claim.card)
      } catch {
        refuse('hmac-invalid', 'enrolment card is malformed')
        return
      }
      if (card.deviceId !== claim.deviceId || card.ed25519 !== claim.ed25519Public || card.name !== claim.name) {
        refuse('hmac-invalid', 'enrolment card does not match the sign-in')
        return
      }
      const record = this.enrolments.findByHash(claim.hash)
      if (record === undefined) {
        refuse('unknown', 'enrolment is unknown')
        return
      }
      if (record.expiresAt <= now) {
        await this.enrolments.remove(record.id).catch(() => { /* expiry is best effort */ })
        refuse('expired', 'enrolment has expired')
        return
      }
      if (record.ownerDeviceId !== this.identity().deviceId) {
        refuse('unknown', 'enrolment belongs to another owner')
        return
      }
      if (this.blocked.has(card.deviceId)) {
        await this.enrolments.remove(record.id).catch(() => { /* expiry is best effort */ })
        refuse('blocked', 'stick is blocked')
        return
      }
      const normalPair = this.pairStore.listPairs().some(pair => pair.deviceId === card.deviceId && pair.stick !== true)
      if (card.deviceId === this.identity().deviceId || normalPair) {
        refuse('enrol-refused', 'device is already paired as a normal device')
        return
      }
      if (record.accepted !== undefined) {
        const same = record.accepted.deviceId === card.deviceId
          && record.accepted.ed25519 === card.ed25519
          && record.accepted.x25519 === card.x25519
        if (!same) {
          refuse('used', 'enrolment was already used by another stick key')
          return
        }
        const existing = this.sticks.get(card.deviceId)
        if (existing !== undefined && (existing.ed25519 !== card.ed25519 || existing.x25519 !== card.x25519)) {
          refuse('used', 'stick is already registered with different keys')
          return
        }
        if (existing === undefined) await this.registerStickRecord(card)
        try { client.confirmEnrol(claim.requestId, true) } catch { /* the relay may be gone */ }
        return
      }
      if (record.secret === undefined) {
        refuse('unknown', 'enrolment has no secret')
        return
      }
      const input = enrolHmacInput(relayHostOf(record.relayUrl), record.ownerDeviceId, claim.card)
      if (!verifyEnrolHmac(record.secret, input, claim.hmac)) {
        refuse('hmac-invalid', 'enrolment HMAC does not verify')
        return
      }
      const existing = this.sticks.get(card.deviceId)
      if (existing !== undefined && (existing.ed25519 !== card.ed25519 || existing.x25519 !== card.x25519)) {
        refuse('used', 'stick is already registered with different keys')
        return
      }
      const accepted: AcceptedEnrolmentStick = {
        deviceId: card.deviceId,
        name: card.name,
        x25519: card.x25519,
        ed25519: card.ed25519,
        fingerprint: cardFingerprint(card),
        acceptedAt: now,
      }
      await this.registerStickRecord(card, existing)
      await this.enrolments.accept(record.id, accepted, now)
      try { client.confirmEnrol(claim.requestId, true) } catch { /* the relay may be gone */ }
      this.log({ at: now, event: 'enrol-confirmed', deviceId: card.deviceId })
    })
  }

  private handleEnrolReused(message: string): void {
    this.log({ at: this.now(), event: 'enrol-reused' })
    this.enrolError = message
    this.emit({ type: 'enrol-reused', message })
  }

  private pruneEnrolments(): void {
    try {
      const now = this.now()
      const expired = this.enrolments.list().filter(record => record.expiresAt <= now)
      if (expired.length === 0) return
      void this.enrolments.pruneExpired(now).catch(() => { /* expiry is retried on the next check */ })
    } catch {
      // A damaged enrolment store must not stop the owner service.
    }
  }

  private scheduleEnrolExpiry(): void {
    if (this.enrolExpiryTimer !== undefined) {
      clearTimeout(this.enrolExpiryTimer)
      this.enrolExpiryTimer = undefined
    }
    let earliest: number | undefined
    try {
      for (const record of this.enrolments.list()) {
        if (earliest === undefined || record.expiresAt < earliest) earliest = record.expiresAt
      }
    } catch {
      return
    }
    if (earliest === undefined) return
    const delay = Math.max(0, Math.min(earliest - this.now(), MAX_TIMEOUT_MS))
    this.enrolExpiryTimer = setTimeout(() => {
      this.enrolExpiryTimer = undefined
      this.pruneEnrolments()
      this.scheduleEnrolExpiry()
    }, delay)
    this.enrolExpiryTimer.unref()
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
   * Every stick that has an approval, with its bridge-facing target name and,
   * while its link is approved and the credential arrived, its carrier.
   * @returns call targets in stable order.
   */
  listCallTargets(): readonly StickCallTarget[] {
    this.load()
    const identity = this.identity()
    const ownerName = identity.name
    const wireAlias = sanitizeName(ownerName) || `owner-${identity.deviceId.slice(0, 8)}`
    const taken = new Set(
      this.pairStore.listPairs().filter(pair => pair.stick !== true).map(pair => pair.alias),
    )
    const approvedStickIds = new Set<string>()
    for (const grant of this.grants.list()) {
      if (!grantExpired(grant, this.now())) approvedStickIds.add(grant.stickId)
    }
    for (const session of this.sessions.values()) {
      if (session.status === 'approved') approvedStickIds.add(session.stickId)
    }
    const sticks = [...this.sticks.values()]
      .filter(stick => approvedStickIds.has(stick.deviceId) && !this.blocked.has(stick.deviceId))
      .sort((left, right) => left.addedAt - right.addedAt || left.deviceId.localeCompare(right.deviceId))
    const targets: StickCallTarget[] = []
    for (const stick of sticks) {
      const name = uniqueAlias(stick.name, taken, stick.deviceId)
      taken.add(name)
      const session = this.sessions.get(stick.deviceId)
      const grant = session?.grantId === undefined ? undefined : this.grants.get(session.grantId)
      const online = session !== undefined
        && session.status === 'approved'
        && session.credential !== undefined
        && grant !== undefined
        && !grantExpired(grant, this.now())
        && !this.blocked.has(stick.deviceId)
      const onlineSession = online ? session : undefined
      const credential = onlineSession?.credential
      if (onlineSession === undefined || credential === undefined) {
        targets.push({
          name,
          deviceId: stick.deviceId,
          stickName: stick.name,
          ownerName,
          online: false,
          alias: wireAlias,
        })
        continue
      }
      const link = onlineSession.link
      const carrier = createRelayCarrier({ link: () => Promise.resolve(link), allowedPaths: [...DEFAULT_ALLOWED_PATHS, '/api/peer.admin/'] })
      targets.push({
        name,
        deviceId: stick.deviceId,
        stickName: stick.name,
        ownerName,
        online: true,
        alias: wireAlias,
        endpoint: 'https://relay.invalid',
        credential,
        fetch: carrier.fetch,
        webSocket: carrier.webSocket,
      })
    }
    return targets
  }

  /**
   * Resolve one bridge-facing target name (or stick device id / display name).
   * @param name - requested target name.
   * @returns the target, online or offline, or undefined when unknown.
   */
  resolveCallTarget(name: string): StickCallTarget | undefined {
    const targets = this.listCallTargets()
    const exact = targets.find(target => target.name === name)
    if (exact !== undefined) return exact
    const byId = targets.find(target => target.deviceId === name)
    if (byId !== undefined) return byId
    const needle = name.toLowerCase()
    const byName = targets.filter(target => target.stickName.toLowerCase() === needle)
    return byName.length === 1 ? byName[0] : undefined
  }

  /**
   * What an approved PC reported about itself when it asked.
   * @param grantId - grant id.
   * @returns the display details, or undefined.
   */
  grantPc(grantId: string): GrantPc | undefined {
    this.load()
    return this.grants.pcOf(grantId)
  }

  /**
   * Send the safe target state for one stick when it changed. The payload
   * carries only the stick id, online flag, and call target name; the
   * credential, endpoint, and carrier never leave the Host.
   * @param stickId - stick device id.
   */
  private emitTargetState(stickId: string): void {
    const target = this.listCallTargets().find(entry => entry.deviceId === stickId)
    const state = {
      online: target?.online ?? false,
      targetName: target?.name ?? this.sticks.get(stickId)?.name ?? stickId,
    }
    const previous = this.targetStates.get(stickId)
    if (previous !== undefined && previous.online === state.online && previous.targetName === state.targetName) return
    this.targetStates.set(stickId, state)
    this.emit({ type: 'target-state', stickId, ...state })
  }

  /**
   * Approve the pending request for one stick.
   * @param stickId - stick device id.
   * @param options - the shown request's link id and optional absolute expiry.
   * @returns the signed grant.
   */
  async approve(
    stickId: string,
    options: { readonly linkId: string; readonly expiresAt?: number },
  ): Promise<SignedGrant> {
    this.load()
    const stick = this.sticks.get(stickId)
    if (stick === undefined || this.blocked.has(stickId)) {
      throw new Error('stick is not registered')
    }
    const session = this.sessions.get(stickId)
    if (session === undefined || session.status !== 'pending' || session.linkId !== options.linkId) {
      throw new Error('request is no longer current')
    }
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
    const persist = this.grants.addInMemory(grant, session.request).then(() => undefined, (error: unknown) => error)
    return await this.withStickLock(stickId, async () => {
      const cancel = async (message: string): Promise<never> => {
        this.pendingRevocations.delete(grant.grantId)
        await this.grants.remove(grant.grantId).catch(() => { /* memory already removed */ })
        throw new Error(message)
      }
      if (this.pendingRevocations.has(grant.grantId)) await cancel('grant was revoked while approving')
      if (this.sessions.get(stickId) !== session || this.blocked.has(stickId) || this.grants.get(grant.grantId) === undefined) {
        await cancel('request is no longer current')
      }
      const failure = await persist
      if (failure !== undefined) {
        await cancel(`grant ${grant.grantId} could not be saved: ${errorMessage(failure)}`)
      }
      try {
        await this.ensureStickPair(stickId)
      } catch (error) {
        await cancel(`stick pair entry could not be saved: ${errorMessage(error)}`)
      }
      if (this.pendingRevocations.has(grant.grantId)) await cancel('grant was revoked while approving')
      if (this.sessions.get(stickId) !== session || this.blocked.has(stickId) || this.grants.get(grant.grantId) === undefined) {
        await cancel('request is no longer current')
      }
      if (!this.pairStore.isStickPair(stickId)) {
        try {
          await this.pairStore.writeStickPair({ deviceId: stick.deviceId, name: stick.name, fingerprint: stick.fingerprint })
        } catch (error) {
          await cancel(`pair entry could not be restored: ${errorMessage(error)}`)
        }
      }
      if (this.pendingRevocations.has(grant.grantId)) await cancel('grant was revoked while approving')
      if (this.sessions.get(stickId) !== session || this.blocked.has(stickId) || this.grants.get(grant.grantId) === undefined) {
        await cancel('request is no longer current')
      }
      session.status = 'approved'
      session.grantId = grant.grantId
      this.scheduleExpiry(grant)
      await this.send(session, { type: 'approved', grant })
      this.emit({ type: 'approved', grant })
      return grant
    })
  }

  /**
   * Refuse the pending request for one stick.
   * @param stickId - stick device id.
   * @param options - the shown request's link id.
   */
  async refuse(stickId: string, options: { readonly linkId: string }): Promise<void> {
    this.load()
    await this.withStickLock(stickId, async () => {
      const session = this.sessions.get(stickId)
      if (session === undefined || session.status !== 'pending' || session.linkId !== options.linkId) {
        throw new Error('request is no longer current')
      }
      await this.send(session, { type: 'refused' })
      session.stream.end()
      this.sessions.delete(stickId)
      this.emit({ type: 'refused', stickId })
    })
  }

  /**
   * Revoke one grant: delete it, tell the matching live session, close its
   * link, and remove the stick pair entry when no other grant remains.
   * @param grantId - grant id.
   * @returns true when a grant was removed.
   */
  async revoke(grantId: string): Promise<boolean> {
    this.load()
    const initial = this.grants.get(grantId)
    if (initial === undefined) return false
    this.pendingRevocations.add(grantId)
    return await this.withStickLock(initial.stickId, async () => {
      const grant = this.grants.get(grantId)
      if (grant === undefined) {
        this.pendingRevocations.delete(grantId)
        return false
      }
      const removal = this.grants.remove(grantId).then(() => undefined, (error: unknown) => error)
      this.clearExpiryTimer(grantId)
      try {
        this.endGrantSession(grant, 'revoked')
        await this.removePairIfUnused(grant.stickId)
        this.emit({ type: 'revoked', grant, reason: 'revoked' })
      } finally {
        this.pendingRevocations.delete(grantId)
      }
      const failure = await removal
      if (failure !== undefined) {
        throw new Error(`grant ${grantId} was revoked and access was cut, but the grant store could not be saved: ${errorMessage(failure)}`)
      }
      return true
    })
  }

  /**
   * Block a stick: remove every grant, close its link, remove its pair entry,
   * and remove it from the relay.
   * @param stickId - stick device id.
   */
  async blockStick(stickId: string): Promise<void> {
    this.load()
    await this.withStickLock(stickId, async () => {
      const removed = this.grants.list().filter(grant => grant.stickId === stickId)
      const removal = this.grants.removeForStick(stickId).then(() => undefined, (error: unknown) => error)
      for (const grant of removed) this.clearExpiryTimer(grant.grantId)
      const session = this.sessions.get(stickId)
      if (session !== undefined) {
        this.cancelApprovedStreams(session.link, undefined, 'blocked')
        void this.send(session, { type: 'revoked', reason: 'blocked' })
        session.link.close('blocked')
        this.sessions.delete(stickId)
      }
      let pairError: unknown
      try {
        await this.removeStickPair(stickId)
      } catch (error) {
        pairError = error
      }
      this.sticks.delete(stickId)
      this.blocked.add(stickId)
      await this.persistSticks()
      try {
        for (const record of this.enrolments.list()) {
          if (record.accepted?.deviceId === stickId) await this.enrolments.remove(record.id)
        }
      } catch { /* a damaged enrolment store must not stop blocking */ }
      if (this.relayClient?.state === 'ready') {
        try { await this.relayClient.removeDevice(stickId) } catch { /* relay may already have dropped it */ }
      }
      for (const grant of removed) this.emit({ type: 'revoked', grant, reason: 'blocked' })
      this.emit({ type: 'stick-blocked', stickId })
      const failure = await removal
      if (failure !== undefined) {
        throw new Error(`stick ${stickId} was blocked and access was cut, but the grant store could not be saved: ${errorMessage(failure)}`)
      }
      if (pairError !== undefined) {
        throw pairError instanceof Error ? pairError : new Error(errorMessage(pairError))
      }
    })
  }

  /**
   * Remove expired grants and end their live sessions. Timers call this too.
   */
  async checkExpiry(): Promise<void> {
    this.load()
    const now = this.now()
    const expired = this.grants.list().filter(grant => grantExpired(grant, now))
    if (expired.length === 0) return
    const removal = this.grants.removeExpired(now).then(() => undefined, (error: unknown) => error)
    const byStick = new Map<string, SignedGrant[]>()
    for (const grant of expired) {
      const list = byStick.get(grant.stickId) ?? []
      list.push(grant)
      byStick.set(grant.stickId, list)
    }
    let pairError: unknown
    for (const [stickId, grants] of byStick) {
      await this.withStickLock(stickId, async () => {
        for (const grant of grants) {
          this.clearExpiryTimer(grant.grantId)
          this.endGrantSession(grant, 'expired')
          try {
            await this.removePairIfUnused(stickId)
          } catch (error) {
            pairError ??= error
          }
          this.emit({ type: 'grant-expired', grant })
          this.emit({ type: 'revoked', grant, reason: 'expired' })
        }
      })
    }
    const failure = await removal
    if (failure !== undefined) {
      throw new Error(`expired grants were removed and access was cut, but the grant store could not be saved: ${errorMessage(failure)}`)
    }
    if (pairError !== undefined) {
      throw pairError instanceof Error ? pairError : new Error(errorMessage(pairError))
    }
  }

  private async handlePairRemoved(stickId: string): Promise<void> {
    if (this.stopped) return
    await this.withStickLock(stickId, async () => {
      if (this.blocked.has(stickId)) return
      const grants = this.grants.list().filter(grant => grant.stickId === stickId)
      const session = this.sessions.get(stickId)
      if (grants.length === 0 && session === undefined) return
      const removal = grants.length > 0
        ? this.grants.removeForStick(stickId).then(() => undefined, (error: unknown) => error)
        : undefined
      for (const grant of grants) this.clearExpiryTimer(grant.grantId)
      if (session !== undefined) {
        this.cancelApprovedStreams(session.link, undefined, 'pair-removed')
        void this.send(session, { type: 'revoked', reason: 'pair-removed' })
        session.link.close('pair-removed')
        this.sessions.delete(stickId)
      }
      for (const grant of grants) this.emit({ type: 'revoked', grant, reason: 'pair-removed' })
      if (removal !== undefined) await removal
    })
  }

  private withStickLock<T>(stickId: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.stickLocks.get(stickId) ?? Promise.resolve()
    const next = previous.then(fn, fn)
    const tail = next.then(() => undefined, () => undefined)
    this.stickLocks.set(stickId, tail)
    void tail.finally(() => {
      if (this.stickLocks.get(stickId) === tail) this.stickLocks.delete(stickId)
    })
    return next
  }

  private load(): void {
    if (this.loadError !== undefined) throw this.loadError
    if (this.loaded) return
    try {
      this.grants.load()
      let raw: string
      try {
        raw = readFileSync(join(this.storeDir, 'sticks.json'), 'utf8')
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
          this.loaded = true
          return
        }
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
      this.loaded = true
    } catch (error) {
      this.loadError = error instanceof Error ? error : new Error(String(error))
      throw this.loadError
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

  private requireRelay(): RelayClient {
    if (this.relayClient === undefined || this.relayClient.state !== 'ready') {
      throw new Error('relay is not connected; enable Remote connection and configure a relay address')
    }
    return this.relayClient
  }

  private syncRelay(): void {
    const shouldRun = !this.stopped && this.relayAddress !== undefined && this.relayAddress !== '' && this.remoteEnabled()
    if (shouldRun && !this.relayRunning) this.startRelay()
    else if (!shouldRun && this.relayRunning) this.stopRelay()
  }

  private startRelay(): void {
    if (this.relayAddress === undefined || this.relayAddress === '') return
    const identity = this.identity()
    const client = new RelayClient({
      url: this.relayAddress,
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
    this.offEnrolClaim = client.onEnrolClaim((claim) => {
      void this.handleEnrolClaim(claim).catch(() => { /* a failed claim is reported by the relay */ })
    })
    this.offRelayError = client.onError((to, code, message) => {
      if (to === undefined && code === 'enrol-reused') this.handleEnrolReused(message)
    })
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
    this.offEnrolClaim?.()
    this.offEnrolClaim = undefined
    this.offRelayError?.()
    this.offRelayError = undefined
    this.linkManager?.close()
    this.linkManager = undefined
    this.relayClient?.stop()
    this.relayClient = undefined
    this.closeAllSessions('relay-stopped')
    this.cancelApprovedStreams(undefined, undefined, 'relay-stopped')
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
    this.activeLinks.add(link)
    link.onStream(ACCESS_STREAM_KIND, async (stream) => { await this.handleAccessStream(link, stream) })
    for (const kind of this.approvedHandlers.keys()) this.registerApprovedKind(link, kind)
    void link.closed.then(() => {
      this.activeLinks.delete(link)
      this.linkKindDisposers.delete(link)
      this.cancelApprovedStreams(link, undefined, 'link-closed')
      void this.handleLinkClosed(link)
    })
  }

  private registerApprovedKind(link: SecureLink, kind: string): void {
    let disposers = this.linkKindDisposers.get(link)
    if (disposers === undefined) {
      disposers = new Map()
      this.linkKindDisposers.set(link, disposers)
    }
    if (disposers.has(kind)) return
    const dispose = link.onStream(kind, async (stream) => { await this.handleApprovedStream(link, kind, stream) })
    disposers.set(kind, dispose)
  }

  private async handleApprovedStream(link: SecureLink, kind: string, stream: LinkStream): Promise<void> {
    const handler = this.approvedHandlers.get(kind)
    if (handler === undefined) {
      stream.cancel('unknown-kind')
      return
    }
    const stickId = link.peer.deviceId
    const session = this.sessions.get(stickId)
    if (session === undefined || session.link !== link || session.status !== 'approved'
      || session.grantId === undefined || this.blocked.has(stickId)) {
      stream.cancel('not-approved')
      return
    }
    const grant = this.grants.get(session.grantId)
    if (grant === undefined) {
      stream.cancel('not-approved')
      return
    }
    try {
      verifyGrant(grant, this.identity().keys.ed25519Public, {
        stickId,
        machineId: session.request.machineId,
        ownerDeviceId: this.identity().deviceId,
      }, this.now())
    } catch {
      stream.cancel('not-approved')
      return
    }
    const entry: ApprovedStreamEntry = { kind, link, stream }
    this.approvedStreams.add(entry)
    try {
      await handler(stream, grant, link)
    } catch {
      stream.cancel('handler-error')
    } finally {
      this.approvedStreams.delete(entry)
      try { stream.end() } catch { /* the stream may already be closed */ }
    }
  }

  private cancelApprovedStreams(link: SecureLink | undefined, kind: string | undefined, reason: string): void {
    for (const entry of [...this.approvedStreams]) {
      if (link !== undefined && entry.link !== link) continue
      if (kind !== undefined && entry.kind !== kind) continue
      this.approvedStreams.delete(entry)
      try { entry.stream.cancel(reason) } catch { /* the stream may already be closed */ }
    }
  }

  private async handleAccessStream(link: SecureLink, stream: LinkStream): Promise<void> {
    const stickId = link.peer.deviceId
    let request: AccessRequestHeader
    try {
      request = parseAccessHeader(stream.header)
    } catch {
      stream.cancel('malformed')
      return
    }
    const linkId = getLinkId(link)
    if (linkId === undefined) {
      stream.cancel('protocol')
      return
    }
    let code: string
    try {
      code = comparisonCodeForLink(link, request.machineId)
    } catch {
      stream.cancel('protocol')
      return
    }
    const session = await this.withStickLock(stickId, async () => {
      const stick = this.sticks.get(stickId)
      if (stick === undefined || this.blocked.has(stickId)) {
        stream.cancel('unknown-stick')
        return undefined
      }
      const existing = this.sessions.get(stickId)
      if (existing !== undefined) {
        if (existing.link === link) {
          stream.cancel('already-open')
          return undefined
        }
        existing.link.close('replaced')
        this.cancelApprovedStreams(existing.link, undefined, 'replaced')
        this.sessions.delete(stickId)
        if (existing.status === 'pending') this.emit({ type: 'request-ended', stickId })
        await this.dropEphemeralGrant(existing)
        this.emitTargetState(stickId)
      }
      const next: AccessSession = {
        stickId,
        link,
        stream,
        linkId,
        request,
        code,
        requestedAt: this.now(),
        status: 'pending',
      }
      if (request.machineId !== null && this.pairStore.isStickPair(stickId)) {
        const stored = this.grants.find(stickId, request.machineId)
        if (stored !== undefined && !this.pendingRevocations.has(stored.grantId)) {
          if (grantExpired(stored, this.now())) {
            const removal = this.grants.remove(stored.grantId)
            this.clearExpiryTimer(stored.grantId)
            this.emit({ type: 'grant-expired', grant: stored })
            try { await removal } catch { /* access is not granted */ }
          } else {
            try {
              verifyGrant(stored, this.identity().keys.ed25519Public, {
                stickId,
                machineId: request.machineId,
                ownerDeviceId: this.identity().deviceId,
              }, this.now())
              next.status = 'approved'
              next.grantId = stored.grantId
              this.sessions.set(stickId, next)
              this.scheduleExpiry(stored)
              if (this.sessions.get(stickId) === next && !this.blocked.has(stickId) && this.grants.get(stored.grantId) !== undefined) {
                await this.send(next, { type: 'approved', grant: stored })
                this.emit({ type: 'approved', grant: stored })
                return next
              }
              this.sessions.delete(stickId)
              return undefined
            } catch {
              const removal = this.grants.remove(stored.grantId)
              this.clearExpiryTimer(stored.grantId)
              try { await removal } catch { /* access is not granted */ }
            }
          }
        }
      }
      this.sessions.set(stickId, next)
      if (this.sessions.get(stickId) === next && !this.blocked.has(stickId)) {
        await this.send(next, { type: 'waiting' })
        this.emit({ type: 'request', request: this.pendingView(next) })
        return next
      }
      this.sessions.delete(stickId)
      return undefined
    })
    if (session !== undefined) await this.consumeStream(session)
  }

  private async consumeStream(session: AccessSession): Promise<void> {
    try {
      for await (const message of readStickAccessMessages(session.stream)) {
        if (this.sessions.get(session.stickId) !== session) continue
        if (session.status !== 'approved' || session.credential !== undefined) continue
        if (this.blocked.has(session.stickId)) continue
        session.credential = message.token
        this.emitTargetState(session.stickId)
      }
    } catch {
      // A cancelled or closed stream ends the request.
    }
    await this.withStickLock(session.stickId, async () => {
      if (this.sessions.get(session.stickId) !== session) return
      this.sessions.delete(session.stickId)
      this.cancelApprovedStreams(session.link, undefined, 'access-ended')
      if (session.status === 'pending') this.emit({ type: 'request-ended', stickId: session.stickId })
      await this.dropEphemeralGrant(session)
      this.emitTargetState(session.stickId)
    })
  }

  private async handleLinkClosed(link: SecureLink): Promise<void> {
    this.cancelApprovedStreams(link, undefined, 'link-closed')
    const stickIds = [...this.sessions.values()].filter(session => session.link === link).map(session => session.stickId)
    for (const stickId of stickIds) {
      await this.withStickLock(stickId, async () => {
        const session = this.sessions.get(stickId)
        if (session === undefined || session.link !== link) return
        this.sessions.delete(stickId)
        if (session.status === 'pending') this.emit({ type: 'request-ended', stickId })
        await this.dropEphemeralGrant(session)
        this.emitTargetState(stickId)
      })
    }
  }

  private async dropEphemeralGrant(session: AccessSession): Promise<void> {
    if (session.grantId === undefined) return
    const grant = this.grants.get(session.grantId)
    if (grant === undefined || grant.machineId !== null) return
    const removal = this.grants.remove(grant.grantId).then(() => undefined, (error: unknown) => error)
    this.clearExpiryTimer(grant.grantId)
    await removal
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

  private endGrantSession(grant: SignedGrant, reason: 'revoked' | 'expired' | 'blocked' | 'pair-removed'): void {
    const session = this.sessions.get(grant.stickId)
    if (session === undefined) return
    const matches = session.grantId === grant.grantId
      || (session.status === 'pending' && session.request.machineId === grant.machineId)
    if (!matches) return
    this.cancelApprovedStreams(session.link, undefined, reason)
    void this.send(session, { type: 'revoked', reason })
    session.link.close(reason)
    this.sessions.delete(grant.stickId)
  }

  private async removePairIfUnused(stickId: string): Promise<void> {
    const remaining = this.grants.list().some(grant => grant.stickId === stickId)
    if (!remaining) await this.removeStickPair(stickId)
  }

  /** Remove the pair entry without treating the resulting event as a removal by the user. */
  private async removeStickPair(stickId: string): Promise<void> {
    this.ownPairRemovals.add(stickId)
    try {
      await this.pairStore.removePair(stickId)
    } finally {
      this.ownPairRemovals.delete(stickId)
    }
  }

  /** Restore the pair entry an earlier revoke removed; known PCs reconnect only while it exists. */
  private async ensureStickPair(stickId: string): Promise<void> {
    const stick = this.sticks.get(stickId)
    if (stick === undefined || this.pairStore.isStickPair(stickId)) return
    await this.pairStore.writeStickPair({ deviceId: stick.deviceId, name: stick.name, fingerprint: stick.fingerprint })
  }

  private closeAllSessions(reason: string): void {
    for (const [stickId, session] of [...this.sessions]) {
      session.link.close(reason)
      this.cancelApprovedStreams(session.link, undefined, reason)
      this.sessions.delete(stickId)
      if (session.status === 'pending') this.emit({ type: 'request-ended', stickId })
      if (session.grantId !== undefined) {
        const grant = this.grants.get(session.grantId)
        if (grant !== undefined && grant.machineId === null) {
          void this.grants.remove(grant.grantId).catch(() => { /* access is already over */ })
          this.clearExpiryTimer(grant.grantId)
        }
      }
      this.emitTargetState(stickId)
    }
  }

  private scheduleAllExpiry(): void {
    for (const grant of this.grants.list()) this.scheduleExpiry(grant)
  }

  private scheduleExpiry(grant: SignedGrant): void {
    this.clearExpiryTimer(grant.grantId)
    if (grant.expiresAt === null) return
    this.armExpiry(grant.grantId, grant.expiresAt)
  }

  private armExpiry(grantId: string, expiresAt: number): void {
    const remaining = expiresAt - this.now()
    if (remaining <= 0) {
      void this.checkExpiry().catch(() => { /* expiry is retried on the next check */ })
      return
    }
    const delay = Math.min(remaining, MAX_TIMEOUT_MS)
    const timer = setTimeout(() => {
      this.expiryTimers.delete(grantId)
      const grant = this.grants.get(grantId)
      if (grant === undefined) return
      if (grant.expiresAt !== null && grant.expiresAt > this.now()) {
        this.armExpiry(grantId, grant.expiresAt)
        return
      }
      void this.checkExpiry().catch(() => { /* expiry is retried on the next check */ })
    }, delay)
    timer.unref()
    this.expiryTimers.set(grantId, timer)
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
