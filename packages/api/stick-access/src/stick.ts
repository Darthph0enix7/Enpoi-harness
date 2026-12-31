/**
 * Stick-side USB access client.
 *
 * Imports an owner invite, connects to the relay with the one-time ticket,
 * opens the `access` stream, reports the PC, and exposes the current state.
 * A grant is verified in memory only and never written to disk. The relay
 * receiver is attached only while a valid grant is present and only on links
 * to devices named in it; it detaches at once on revoke, expiry, or link end.
 *
 * @module @deepseek-ai/dsh-api-stick-access/stick
 */

import { randomBytes } from 'node:crypto'
import { createRequire } from 'node:module'
import { hostname, platform, release, userInfo } from 'node:os'
import { attachRelayReceiver, type RelayReceiverOptions } from '@deepseek-ai/dsh-api-relay/carrier'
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
import type { JsonObject, RelayLogEntry } from '@deepseek-ai/dsh-api-relay/protocol'
import {
  ACCESS_STREAM_KIND,
  encodeAccessHeader,
  readAccessMessages,
  sendStickAccessMessage,
  type AccessMessage,
  type AccessRequestHeader,
} from './access-protocol.ts'
import { decodeInvite, encodeStickCard, type StickInvite } from './card.ts'
import {
  computeEnrolHmac,
  enrolHmacInput,
  enrolRelayToken,
  relayHostOf,
  type StickEnrolment,
} from './enrol.ts'
import { comparisonCodeForLink } from './code.ts'
import { grantExpired, verifyGrant, type SignedGrant } from './grant.ts'
import { resolveMachineId, type MachineIdDeps, type MachineIdProvider } from './machine-id.ts'

/** Maximum timer delay accepted by Node; longer expiries re-arm. */
const MAX_TIMEOUT_MS = 2_147_000_000

/** Stick-side access state. */
export type StickAccessState = 'disconnected' | 'waiting' | 'approved' | 'refused' | 'revoked'

/** Current stick-side status. */
export interface StickAccessStatus {
  readonly state: StickAccessState
  /** Comparison code while waiting or approved; never sent over the wire. */
  readonly code?: string
  /** Reason for a revoked or disconnected state. */
  readonly reason?: string
  /** Last connection or enrolment error, kept for the page. */
  readonly lastError?: string
  /** Relay client state while a connection is attempted. */
  readonly relayState?: string
  /** Enrolment progress from `enrol.json`, when one is present. */
  readonly enrolment?: 'pending' | 'done' | 'failed'
  /** In-memory grant while approved; never persisted. */
  readonly grant?: SignedGrant
}

/** Stick-side change event. */
export type StickAccessClientEvent =
  | { readonly type: 'state'; readonly status: StickAccessStatus }
  | { readonly type: 'receiver-attached'; readonly deviceId: string }
  | { readonly type: 'receiver-detached'; readonly deviceId: string }
  | { readonly type: 'grant-rejected'; readonly reason: string }

/** Typed failure when the stick cannot open an approved stream. */
export class StickAccessOpenError extends Error {
  /** Stable machine-readable failure code. */
  readonly code: 'not-approved' | 'no-link' | 'invalid-kind'

  /**
   * @param code - stable failure code.
   * @param message - human-readable detail.
   */
  constructor(code: StickAccessOpenError['code'], message: string) {
    super(message)
    this.name = 'StickAccessOpenError'
    this.code = code
  }
}

/** PC facts reported by the stick. */
export interface StickPcInfo {
  readonly pcName?: string
  readonly system?: string
  readonly user?: string
  readonly softwareVersion?: string
}

/** Options for {@link StickAccessClient}. */
export interface StickAccessClientOptions {
  /** Stick identity used for relay sign-in and link handshakes. */
  readonly identity: LinkIdentity
  /** Owner invite text or decoded invite. */
  readonly invite?: string | StickInvite
  /** One-time enrolment from `enrol.json`; used instead of an invite. */
  readonly enrolment?: StickEnrolment
  /** Called once the relay accepted the enrolment and the owner confirmed the card. */
  readonly onEnrolmentDone?: () => void
  /** Called when enrolment fails terminally. */
  readonly onEnrolmentFailed?: (reason: string) => void
  /** Machine id provider; defaults to the OS reader hashed with the stick id. */
  readonly machineId?: MachineIdProvider
  /** OS seams for the default machine id reader. */
  readonly machineIdDeps?: MachineIdDeps
  /** PC facts; defaults to hostname, platform, user, and `0.0.0`. */
  readonly pcInfo?: StickPcInfo
  /** Clock; default `Date.now`. */
  readonly now?: () => number
  /** Change event sink. */
  readonly emit?: (event: StickAccessClientEvent) => void
  /** Relay log sink. */
  readonly log?: (entry: RelayLogEntry) => void
  /** Relay client overrides for tests. */
  readonly relayClient?: Partial<Pick<RelayClientOptions, 'reconnect' | 'heartbeatTimeoutMs' | 'signinTimeoutMs' | 'connectTimeoutMs' | 'rateLimitRetryMs' | 'protocol'>>
  /** Link limits override for tests. */
  readonly linkLimits?: Partial<LinkLimits>
  /** Receiver factory; defaults to `attachRelayReceiver` when `receiver` is set. */
  readonly attachReceiver?: (link: SecureLink, proof: string) => () => void
  /**
   * Called after a grant is verified and before the credential is sent. The
   * service registers the in-memory pairing with the same proof the receiver
   * will add to forwarded requests.
   */
  readonly onGrant?: (context: {
    readonly grant: SignedGrant
    readonly link: SecureLink
    readonly token: string
    readonly proof: string
  }) => void
  /** Called when the active grant ends for any reason. */
  readonly onGrantEnd?: (reason: string) => void
  /** Local receiver target used by the default `attachRelayReceiver`. */
  readonly receiver?: Omit<RelayReceiverOptions, 'link'>
  /** Initial delay before asking again after a lost link, in milliseconds; default 250. */
  readonly reaskDelayMs?: number
  /** Maximum re-ask delay, in milliseconds; default 30000. */
  readonly reaskMaxMs?: number
  /** Fraction of the re-ask delay removed at random; default 0.5. */
  readonly reaskJitter?: number
}

/**
 * All packages carry the release version, so this one's names the software on
 * the stick. Resolved by package name: the built entries sit at different depths.
 */
const { version: PACKAGE_VERSION } = createRequire(import.meta.url)('@deepseek-ai/dsh-api-stick-access/package.json') as { readonly version: string }

function defaultPcInfo(info: StickPcInfo | undefined): AccessRequestHeader {
  let user = 'unknown'
  try { user = userInfo().username } catch { /* no passwd entry */ }
  return {
    pcName: info?.pcName ?? hostname(),
    system: info?.system ?? `${platform()} ${release()}`,
    user: info?.user ?? user,
    machineId: null,
    softwareVersion: info?.softwareVersion ?? PACKAGE_VERSION,
  }
}

/**
 * Stick-side access client.
 */
export class StickAccessClient {
  private readonly identity: LinkIdentity
  private readonly inviteInput: string | StickInvite | undefined
  private enrolment: StickEnrolment | undefined
  private readonly onEnrolmentDone: (() => void) | undefined
  private readonly onEnrolmentFailed: ((reason: string) => void) | undefined
  private readonly machineIdProvider: MachineIdProvider
  private readonly pcInfo: StickPcInfo | undefined
  private readonly now: () => number
  private readonly emit: (event: StickAccessClientEvent) => void
  private readonly log: (entry: RelayLogEntry) => void
  private readonly relayClientOverrides: StickAccessClientOptions['relayClient']
  private readonly linkLimits: Partial<LinkLimits> | undefined
  private readonly attachReceiverFactory: ((link: SecureLink, proof: string) => () => void) | undefined
  private readonly onGrant: StickAccessClientOptions['onGrant']
  private readonly onGrantEnd: StickAccessClientOptions['onGrantEnd']
  private readonly receiverOptions: Omit<RelayReceiverOptions, 'link'> | undefined
  private readonly reaskInitialMs: number
  private readonly reaskMaxMs: number
  private readonly reaskJitter: number
  private reaskAttempt = 0
  private readonly stateHandlers = new Set<(status: StickAccessStatus) => void>()
  private readonly handledLinks = new WeakSet<SecureLink>()
  private invite: StickInvite | undefined
  private relayClient: RelayClient | undefined
  private linkManager: LinkManager | undefined
  private offLink: (() => void) | undefined
  private offState: (() => void) | undefined
  private currentLink: SecureLink | undefined
  private currentMachineId: string | null = null
  private currentCode: string | undefined
  private currentGrant: SignedGrant | undefined
  private credentialLink: SecureLink | undefined
  private userStopped = false
  private receiverDisposer: (() => void) | undefined
  private receiverLink: SecureLink | undefined
  private expiryTimer: NodeJS.Timeout | undefined
  private reaskTimer: NodeJS.Timeout | undefined
  private linkAttempt: Promise<void> | undefined
  private currentState: StickAccessState = 'disconnected'
  private currentReason: string | undefined
  private currentRelayState: string | undefined
  private enrolmentState: 'pending' | 'done' | 'failed' | undefined
  private terminal = false
  private started = false
  private stopped = false

  /**
   * @param options - stick identity, owner invite, PC facts, and receiver wiring.
   */
  constructor(options: StickAccessClientOptions) {
    this.identity = options.identity
    this.inviteInput = options.invite
    this.enrolment = options.enrolment
    this.onEnrolmentDone = options.onEnrolmentDone
    this.onEnrolmentFailed = options.onEnrolmentFailed
    this.machineIdProvider = options.machineId
      ?? (async () => await resolveMachineId(options.identity.deviceId, options.machineIdDeps))
    this.pcInfo = options.pcInfo
    this.now = options.now ?? Date.now
    this.emit = options.emit ?? (() => { /* events are opt-in */ })
    this.log = options.log ?? (() => { /* logging is opt-in */ })
    this.relayClientOverrides = options.relayClient
    this.linkLimits = options.linkLimits
    this.attachReceiverFactory = options.attachReceiver
    this.onGrant = options.onGrant
    this.onGrantEnd = options.onGrantEnd
    this.receiverOptions = options.receiver
    this.reaskInitialMs = options.reaskDelayMs ?? 250
    this.reaskMaxMs = options.reaskMaxMs ?? 30_000
    this.reaskJitter = options.reaskJitter ?? 0.5
  }

  /** The current encrypted link to the owner, when established. */
  get link(): SecureLink | undefined {
    return this.currentLink
  }

  /** Whether the relay client is signed in and ready. */
  get relayReady(): boolean {
    return this.relayClient?.state === 'ready'
  }

  /** The machine id reported on the current link, or null when unreadable. */
  get machineId(): string | null {
    return this.currentMachineId
  }

  /** Resolves when the relay client is signed in; rejects when it is not running. */
  async whenRelayReady(): Promise<void> {
    const client = this.relayClient
    if (client === undefined) throw new Error('relay is not running')
    await client.whenReady()
  }

  /** Current status. */
  status(): StickAccessStatus {
    const showCode = this.currentState === 'waiting' || this.currentState === 'approved'
    return {
      state: this.currentState,
      ...(this.currentCode === undefined || !showCode ? {} : { code: this.currentCode }),
      ...(this.currentReason === undefined ? {} : { reason: this.currentReason }),
      ...(this.currentReason === undefined ? {} : { lastError: this.currentReason }),
      ...(this.currentRelayState === undefined ? {} : { relayState: this.currentRelayState }),
      ...(this.enrolmentState === undefined ? {} : { enrolment: this.enrolmentState }),
      ...(this.currentGrant === undefined ? {} : { grant: this.currentGrant }),
    }
  }

  /**
   * Open a stream on the current approved link. Fails at once with a typed
   * error while access is not approved or the grant no longer applies.
   * @param kind - stream kind; `access` is reserved.
   * @param header - stream header object.
   * @param signal - optional cancellation.
   * @returns the opened stream.
   */
  openApproved(kind: string, header: JsonObject, signal?: AbortSignal): LinkStream {
    if (kind === ACCESS_STREAM_KIND) {
      throw new StickAccessOpenError('invalid-kind', 'the access stream kind cannot be opened this way')
    }
    if (this.currentState !== 'approved' || this.currentGrant === undefined || this.currentLink === undefined) {
      throw new StickAccessOpenError('not-approved', 'stick access is not approved')
    }
    if (grantExpired(this.currentGrant, this.now())) {
      throw new StickAccessOpenError('not-approved', 'the access grant has expired')
    }
    if (!this.currentGrant.devices.includes(this.currentLink.peer.deviceId)) {
      throw new StickAccessOpenError('not-approved', 'the access grant does not name this owner device')
    }
    try {
      return this.currentLink.open(kind, header, signal)
    } catch (error) {
      if (error instanceof LinkError && error.code === 'closed') {
        throw new StickAccessOpenError('no-link', 'the approved link is closed')
      }
      throw error
    }
  }

  /**
   * Subscribe to status changes.
   * @param handler - called with the new status.
   * @returns disposer.
   */
  onState(handler: (status: StickAccessStatus) => void): () => void {
    this.stateHandlers.add(handler)
    return () => { this.stateHandlers.delete(handler) }
  }

  /** Import the invite or enrolment and start connecting. */
  start(): void {
    if (this.started) return
    if (this.stopped) throw new Error('stick access client is stopped')
    this.started = true
    if (this.enrolment !== undefined) {
      const enrolment = this.enrolment
      if (enrolment.expiresAt <= this.now()) {
        this.enrolmentState = 'failed'
        this.terminal = true
        this.setState('disconnected', 'enrolment-expired')
        this.onEnrolmentFailed?.('enrolment-expired')
        return
      }
      this.invite = { version: 1, relayUrl: enrolment.relayUrl, owner: enrolment.owner }
      this.enrolmentState = 'pending'
    } else {
      if (this.inviteInput === undefined) throw new Error('stick access client needs an invite or an enrolment')
      this.invite = typeof this.inviteInput === 'string' ? decodeInvite(this.inviteInput) : this.inviteInput
    }
    this.startRelay()
    void this.ensureLink()
  }

  /** Stop the relay, close the link, and detach the receiver. */
  stop(): void {
    if (this.stopped) return
    this.stopped = true
    this.clearTimers()
    this.clearGrant('stopped')
    this.currentLink = undefined
    this.stopRelay()
    this.setState('disconnected', 'stopped')
  }

  /**
   * Stop remote use from the stick's own screen: end running remote commands,
   * close the link, and stay disconnected until {@link requestAgain} is called.
   */
  stopRemote(): void {
    if (this.stopped) return
    this.userStopped = true
    this.clearTimers()
    this.clearGrant('stopped')
    const link = this.currentLink
    this.currentLink = undefined
    this.stopRelay()
    try { link?.close('stopped') } catch { /* the link may already be closed */ }
    this.setState('disconnected', 'stopped')
  }

  /** Drop the one-time ticket from the in-memory invite after sign-in. */
  dropTicket(): void {
    const invite = this.invite
    if (invite === undefined || invite.ticket === undefined) return
    this.invite = {
      version: 1,
      relayUrl: invite.relayUrl,
      owner: invite.owner,
    }
  }

  /** Clear a terminal refused/revoked state and ask again; a request the owner still has stays as it is. */
  requestAgain(): void {
    if (this.stopped) return
    if (!this.terminal && !this.userStopped && this.currentLink !== undefined) return
    this.terminal = false
    this.userStopped = false
    this.currentReason = undefined
    this.currentGrant = undefined
    this.currentCode = undefined
    this.reaskAttempt = 0
    this.linkAttempt = undefined
    if (this.reaskTimer !== undefined) {
      clearTimeout(this.reaskTimer)
      this.reaskTimer = undefined
    }
    this.detachReceiver()
    if (this.relayClient === undefined) this.startRelay()
    void this.ensureLink()
  }

  private startRelay(): void {
    const invite = this.invite
    if (invite === undefined) return
    const enrolment = this.enrolment
    if (enrolment !== undefined && enrolment.expiresAt <= this.now()) {
      this.enrolmentState = 'failed'
      this.terminal = true
      this.setState('disconnected', 'enrolment-expired')
      this.onEnrolmentFailed?.('enrolment-expired')
      return
    }
    let enrol: { readonly token: string; readonly card: string; readonly hmac: string } | undefined
    if (enrolment !== undefined) {
      const card = encodeStickCard({
        version: 1,
        deviceId: this.identity.deviceId,
        name: this.identity.name,
        x25519: this.identity.keys.x25519Public,
        ed25519: this.identity.keys.ed25519Public,
      })
      const input = enrolHmacInput(relayHostOf(enrolment.relayUrl), enrolment.owner.deviceId, card)
      enrol = {
        token: enrolRelayToken(enrolment.secret),
        card,
        hmac: computeEnrolHmac(enrolment.secret, input),
      }
    }
    const client = new RelayClient({
      url: invite.relayUrl,
      identity: this.identity,
      ...(enrol !== undefined ? { enrol } : invite.ticket === undefined ? {} : { ticket: invite.ticket }),
      ...this.relayClientOverrides,
      log: this.log,
      now: this.now,
    })
    const owner: PeerIdentity = {
      deviceId: invite.owner.deviceId,
      name: invite.owner.name,
      ed25519Public: invite.owner.ed25519,
    }
    const manager = new LinkManager({
      client,
      local: this.identity,
      peer: deviceId => deviceId === owner.deviceId ? owner : undefined,
      ...(this.linkLimits === undefined ? {} : { limits: this.linkLimits }),
      log: this.log,
    })
    this.relayClient = client
    this.linkManager = manager
    this.offLink = manager.onLink((link) => { void this.handleLink(link) })
    this.offState = client.onState((state) => {
      if (this.relayClient !== client) return
      this.currentRelayState = state
      if (state !== 'ready') return
      this.reaskAttempt = 0
      if (this.reaskTimer !== undefined) {
        clearTimeout(this.reaskTimer)
        this.reaskTimer = undefined
      }
      if (enrolment !== undefined && this.enrolmentState === 'pending') {
        this.enrolmentState = 'done'
        this.enrolment = undefined
        try { this.onEnrolmentDone?.() } catch { /* the service reports its own failure */ }
      }
      void this.ensureLink()
    })
    void client.closed.then((reason) => {
      if (this.relayClient !== client) return
      if (this.stopped || this.terminal) return
      this.terminal = true
      this.clearGrant('relay-closed')
      if (enrolment !== undefined && this.enrolmentState === 'pending') {
        this.enrolmentState = 'failed'
        this.onEnrolmentFailed?.(reason)
      }
      this.stopRelay()
      this.setState('disconnected', reason)
    })
    client.start()
  }

  private stopRelay(): void {
    this.offLink?.()
    this.offLink = undefined
    this.offState?.()
    this.offState = undefined
    this.linkManager?.close()
    this.linkManager = undefined
    this.relayClient?.stop()
    this.relayClient = undefined
  }

  private async ensureLink(): Promise<void> {
    if (this.stopped || this.terminal || this.userStopped) return
    if (this.linkAttempt !== undefined) return this.linkAttempt
    const invite = this.invite
    const manager = this.linkManager
    if (invite === undefined || manager === undefined) return
    const attempt = (async () => {
      try {
        const link = await manager.linkTo(invite.owner.deviceId)
        await this.handleLink(link)
      } catch (error) {
        if (this.stopped || this.terminal) return
        this.setState('disconnected', error instanceof Error ? error.message : String(error))
        this.scheduleReask()
      }
    })()
    this.linkAttempt = attempt
    try {
      await attempt
    } finally {
      if (this.linkAttempt === attempt) this.linkAttempt = undefined
    }
  }

  private scheduleReask(): void {
    if (this.stopped || this.terminal || this.userStopped || this.reaskTimer !== undefined) return
    const base = Math.min(this.reaskMaxMs, this.reaskInitialMs * 2 ** Math.max(0, this.reaskAttempt))
    const delay = Math.max(0, Math.round(base * (1 - this.reaskJitter * Math.random())))
    this.reaskAttempt += 1
    this.reaskTimer = setTimeout(() => {
      this.reaskTimer = undefined
      void this.ensureLink()
    }, delay)
    this.reaskTimer.unref()
  }

  private async handleLink(link: SecureLink): Promise<void> {
    if (this.stopped || this.terminal) return
    if (this.handledLinks.has(link)) return
    const invite = this.invite
    if (invite === undefined || link.peer.deviceId !== invite.owner.deviceId) {
      link.close('unknown-owner')
      return
    }
    this.handledLinks.add(link)
    const previous = this.currentLink
    this.currentLink = link
    // Access never carries over: the owner answers every connection itself.
    this.clearGrant('replaced')
    this.clearExpiryTimer()
    previous?.close('replaced')
    void link.closed.then((reason) => { this.onLinkClosed(link, reason) })
    let machine: { readonly ok: true; readonly machineId: string } | { readonly ok: false; readonly reason: string }
    try {
      machine = await this.machineIdProvider()
    } catch (error) {
      machine = { ok: false, reason: error instanceof Error ? error.message : String(error) }
    }
    if (this.shouldStop() || this.currentLink !== link) return
    const machineId = machine.ok ? machine.machineId : null
    this.currentMachineId = machineId
    const base = defaultPcInfo(this.pcInfo)
    let header: ReturnType<typeof encodeAccessHeader>
    try {
      header = encodeAccessHeader({
        ...base,
        machineId,
        ...(machine.ok ? {} : { machineIdError: machine.reason }),
      })
    } catch {
      link.close('protocol')
      this.scheduleReask()
      return
    }
    const linkId = getLinkId(link)
    if (linkId === undefined) {
      link.close('protocol')
      this.scheduleReask()
      return
    }
    try {
      this.currentCode = comparisonCodeForLink(link, machineId)
    } catch {
      link.close('protocol')
      this.scheduleReask()
      return
    }
    let stream: LinkStream
    try {
      stream = link.open(ACCESS_STREAM_KIND, header)
    } catch {
      link.close('protocol')
      this.scheduleReask()
      return
    }
    this.reaskAttempt = 0
    this.setState('waiting')
    try {
      for await (const message of readAccessMessages(stream)) {
        if (this.shouldStop()) break
        const active = this.activeLink()
        if (active !== undefined && active !== link) break
        await this.handleMessage(link, stream, message)
        if (this.shouldStop()) break
      }
    } catch (error) {
      if (!this.shouldStop() && this.currentLink === link) {
        this.setState('disconnected', error instanceof Error ? error.message : String(error))
      }
    }
    if (!this.shouldStop() && this.currentLink === link) {
      this.clearGrant('stream-ended')
      this.setState('disconnected', 'stream-ended')
      link.close('access-ended')
      this.scheduleReask()
    }
  }

  private async handleMessage(link: SecureLink, streamOrMessage: LinkStream | AccessMessage, maybeMessage?: AccessMessage): Promise<void> {
    const stream = maybeMessage === undefined ? undefined : streamOrMessage as LinkStream
    const message = (maybeMessage === undefined ? streamOrMessage : maybeMessage) as AccessMessage
    switch (message.type) {
      case 'waiting':
        if (this.currentLink !== link) return
        this.setState('waiting')
        return
      case 'refused':
        this.terminal = true
        this.clearGrant('refused')
        this.stopRelay()
        this.setState('refused')
        return
      case 'revoked':
        this.terminal = true
        this.clearGrant(message.reason ?? 'revoked')
        this.clearExpiryTimer()
        this.stopRelay()
        this.setState('revoked', message.reason)
        return
      case 'approved': {
        const invite = this.invite
        // Only an end of access still counts once the link has closed.
        if (invite === undefined || this.currentLink !== link) return
        if (this.credentialLink === link) return
        try {
          const grant = verifyGrant(message.grant, invite.owner.ed25519, {
            stickId: this.identity.deviceId,
            machineId: this.currentMachineId,
            ownerDeviceId: invite.owner.deviceId,
          }, this.now())
          if (grantExpired(grant, this.now())) throw new Error('grant has expired')
          this.currentGrant = grant
          this.setState('approved')
          this.scheduleGrantExpiry(grant)
          if (!grant.devices.includes(link.peer.deviceId)) {
            this.detachReceiver()
            return
          }
          const token = randomBytes(32).toString('base64url')
          const proof = randomBytes(32).toString('base64url')
          this.attachReceiver(link, proof)
          // No receiver yet (the local web server is not up): do not hand the
          // owner a credential it cannot use. The service rebuilds the client
          // when the web server appears and the new link gets a new token.
          if (this.receiverDisposer === undefined) return
          this.onGrant?.({ grant, link, token, proof })
          this.credentialLink = link
          if (stream !== undefined) await sendStickAccessMessage(stream, { type: 'credential', token })
        } catch (error) {
          const reason = error instanceof Error ? error.message : String(error)
          this.clearGrant('grant-rejected')
          this.emit({ type: 'grant-rejected', reason })
          this.setState('waiting', reason)
        }
        return
      }
    }
  }

  private onLinkClosed(link: SecureLink, reason: string): void {
    if (this.currentLink !== link) return
    this.currentLink = undefined
    this.clearGrant(reason)
    this.clearExpiryTimer()
    if (this.stopped || this.terminal || this.userStopped) return
    if (reason === 'revoked' || reason === 'blocked' || reason === 'pair-removed' || reason === 'expired') {
      this.terminal = true
      this.stopRelay()
      this.setState('revoked', reason)
      return
    }
    this.setState('disconnected', reason)
    this.scheduleReask()
  }

  private attachReceiver(link: SecureLink, proof: string): void {
    if (this.receiverDisposer !== undefined && this.receiverLink === link) return
    this.detachReceiver()
    const factory = this.attachReceiverFactory
      ?? (this.receiverOptions === undefined
        ? undefined
        : (target: SecureLink, value: string) => attachRelayReceiver({ link: target, ...this.receiverOptions, proof: value }))
    if (factory === undefined) return
    this.receiverDisposer = factory(link, proof)
    this.receiverLink = link
    this.emit({ type: 'receiver-attached', deviceId: link.peer.deviceId })
  }

  private detachReceiver(): void {
    if (this.receiverDisposer === undefined) return
    const deviceId = this.receiverLink?.peer.deviceId
    const disposer = this.receiverDisposer
    this.receiverDisposer = undefined
    this.receiverLink = undefined
    try { disposer() } catch { /* receiver cleanup is best effort */ }
    if (deviceId !== undefined) this.emit({ type: 'receiver-detached', deviceId })
  }

  private scheduleGrantExpiry(grant: SignedGrant): void {
    this.clearExpiryTimer()
    if (grant.expiresAt === null) return
    this.armGrantExpiry(grant.grantId, grant.expiresAt)
  }

  private armGrantExpiry(grantId: string, expiresAt: number): void {
    const remaining = expiresAt - this.now()
    if (remaining <= 0) {
      this.expireGrant(grantId)
      return
    }
    const delay = Math.min(remaining, MAX_TIMEOUT_MS)
    this.expiryTimer = setTimeout(() => {
      this.expiryTimer = undefined
      if (this.currentGrant?.grantId !== grantId) return
      if (expiresAt > this.now()) {
        this.armGrantExpiry(grantId, expiresAt)
        return
      }
      this.expireGrant(grantId)
    }, delay)
    this.expiryTimer.unref()
  }

  private expireGrant(grantId: string): void {
    if (this.currentGrant?.grantId !== grantId) return
    this.clearGrant('expired')
    this.terminal = true
    this.stopRelay()
    this.setState('revoked', 'expired')
  }

  /** Clear the active grant, detach the receiver, and notify the service. */
  private clearGrant(reason: string): void {
    const hadGrant = this.currentGrant !== undefined || this.credentialLink !== undefined
    this.detachReceiver()
    this.currentGrant = undefined
    this.credentialLink = undefined
    if (hadGrant) this.onGrantEnd?.(reason)
  }

  private clearExpiryTimer(): void {
    if (this.expiryTimer !== undefined) {
      clearTimeout(this.expiryTimer)
      this.expiryTimer = undefined
    }
  }

  private clearTimers(): void {
    this.clearExpiryTimer()
    if (this.reaskTimer !== undefined) {
      clearTimeout(this.reaskTimer)
      this.reaskTimer = undefined
    }
  }

  private activeLink(): SecureLink | undefined {
    return this.currentLink
  }

  private shouldStop(): boolean {
    return this.stopped || this.terminal
  }

  private setState(state: StickAccessState, reason?: string): void {
    this.currentState = state
    this.currentReason = reason
    const status = this.status()
    this.emit({ type: 'state', status })
    for (const handler of [...this.stateHandlers]) {
      try { handler(status) } catch { /* one bad observer must not stop the rest */ }
    }
  }
}
