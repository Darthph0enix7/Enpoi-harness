/**
 * Stick-side Host service wrapping {@link StickAccessClient}.
 *
 * Identity and invite live under DSH_HOME. The invite is persisted atomically
 * and its one-time ticket is dropped after the relay accepts the stick. No
 * grant is ever written to disk. Without an invite there is no relay client
 * and no network traffic. The relay receiver points at the stick's own local
 * web server and is attached only while a grant is valid.
 *
 * @module @deepseek-ai/dsh-api-stick-access/stick-service
 */

import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import Schema from '@deepseek-ai/schemastery'
import { writeFileAtomic } from '@deepseek-ai/dsh-atomic-write'
import { dshHomePath, resolveDshHome } from '@deepseek-ai/dsh-home-paths'
import {
  PEER_WIRE_DESCRIPTORS,
  PeerPairingsStore,
  generateDeviceKeys,
  sanitizeName,
  verifyRelayProof,
  type DeviceKeys,
  type PeerExecApprovalDecision,
  type PeerExecApprovalPage,
  type PeerExecApprovalRequest,
  type PeerPairing,
} from '@deepseek-ai/dsh-api-peer'
import { isBase64Url, isDeviceId, type RelayLogEntry } from '@deepseek-ai/dsh-api-relay/protocol'
import type { LinkIdentity, RelayClientOptions } from '@deepseek-ai/dsh-api-relay/link'
import { DEFAULT_ALLOWED_PATHS } from '@deepseek-ai/dsh-api-relay/carrier'
import { Remote, RemoteError, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import type {} from '@deepseek-ai/dsh-host-webserver'
import { decodeInvite, encodeInvite, encodeStickCard, type StickInvite } from './card.ts'
import { ENROL_FILE_NAME, decodeEnrolment, type StickEnrolment } from './enrol.ts'
import { machineIdProvider, type MachineIdProvider } from './machine-id.ts'
import type {
  PendingExecApprovalView,
  StickAccessStickStateView,
  StickApprovalAnswerRequest,
  StickApprovalAnswerView,
} from './remote-types.ts'
import { sanitizeApprovalText, sanitizeDisplayText } from './text.ts'
import { StickAccessClient, type StickAccessClientOptions, type StickPcInfo } from './stick.ts'

/** Config for the stick-side service. */
export interface StickAccessStickConfig {
  /** Directory for identity and invite; defaults to `$DSH_HOME/stick-access`. */
  readonly storeDir?: string
  /** Local receiver base URL; defaults to the mounted web server. */
  readonly receiverBaseUrl?: string
  /** PC facts reported to the owner. */
  readonly pcInfo?: StickPcInfo
  /** Machine id provider; defaults to the OS reader. */
  readonly machineId?: MachineIdProvider
  /** Relay client overrides for tests. */
  readonly relayClient?: Partial<Pick<RelayClientOptions, 'reconnect' | 'heartbeatTimeoutMs' | 'signinTimeoutMs' | 'connectTimeoutMs' | 'rateLimitRetryMs'>>
  /** Clock; default `Date.now`. */
  readonly now?: () => number
  /** Pairing store override for tests; defaults to the mounted peer service's store. */
  readonly pairings?: PeerPairingsStore
  /** The stick's whole data folder (the encrypted volume); defaults to DSH_HOME. */
  readonly dataDir?: string
}

/** Validated config. */
export const Config = Schema.object({
  storeDir: Schema.string(),
  receiverBaseUrl: Schema.string(),
  dataDir: Schema.string(),
})

interface IdentityDocument {
  readonly version: 1
  readonly deviceId: string
  readonly name: string
  readonly keys: DeviceKeys
}

declare module '@deepseek-ai/dsh-typert-protocol' {
  interface PrincipalMap {
    /** Relay-forwarded owner-device connection on the USB stick. */
    'stick-owner': { readonly kind: 'stick-owner'; readonly deviceId: string }
  }
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Stick-side USB access service. */
    stickAccessStick: StickAccessStickService
  }
  interface Events {
    /**
     * The stick-side client instance was replaced or removed.
     * @param client - the new client, or undefined when there is no invite.
     * @mode emit
     */
    'stick-access/client-changed'(client: StickAccessClient | undefined): void
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function keyField(value: unknown): string | undefined {
  return isBase64Url(value, 32) ? value : undefined
}

function parseIdentity(value: unknown): LinkIdentity | undefined {
  if (!isRecord(value) || value.version !== 1) return undefined
  if (!isDeviceId(value.deviceId)) return undefined
  if (typeof value.name !== 'string' || value.name.length === 0 || value.name.length > 64) return undefined
  if (!isRecord(value.keys)) return undefined
  const x25519Public = keyField(value.keys.x25519Public)
  const ed25519Public = keyField(value.keys.ed25519Public)
  const x25519Private = keyField(value.keys.x25519Private)
  const ed25519Private = keyField(value.keys.ed25519Private)
  if (x25519Public === undefined || ed25519Public === undefined || x25519Private === undefined || ed25519Private === undefined) {
    return undefined
  }
  return {
    deviceId: value.deviceId,
    name: value.name,
    keys: { x25519Public, ed25519Public, x25519Private, ed25519Private },
  }
}

interface PendingApprovalEntry {
  readonly view: PendingExecApprovalView
  readonly resolve: (decision: PeerExecApprovalDecision) => void
  readonly signal: AbortSignal
  readonly onAbort: () => void
}

/** The `peer.exec` endpoints the bridge uses; the relay principal may call only these and `peer.*`. */
const PEER_EXEC_ENDPOINTS = [
  'handshake', 'run', 'exec', 'answer', 'fsRead', 'fsWrite', 'fsList', 'fsStat', 'fsGlob', 'fsGrep', 'sysinfo',
] as const

/** Generous ceiling for one approval command/path; above it the request is refused, never shortened. */
const MAX_APPROVAL_TEXT_CHARS = 64 * 1024

/** Native-exec mode for a PC that has no stored choice of its own. */
const DEFAULT_MODE: 'allow' | 'ask' | 'off' = 'allow'

/**
 * Every filesystem root the PC exposes to native exec and files. The user's
 * home folder comes first because a command without a folder starts there.
 */
function allFilesystemRoots(): readonly string[] {
  const home = homedir()
  const start = existsSync(home) ? [home] : []
  if (process.platform !== 'win32') return [...start, '/']
  const roots: string[] = []
  for (let code = 65; code <= 90; code += 1) {
    const root = `${String.fromCharCode(code)}:\\`
    if (existsSync(root)) roots.push(root)
  }
  return [...start, ...(roots.length > 0 ? roots : ['C:\\'])]
}

/**
 * Stick-side Host service.
 */
export class StickAccessStickService extends TypertRemoteService {
  static Config = Config

  /** The current stick client, or undefined without an invite. */
  client: StickAccessClient | undefined

  private readonly config: StickAccessStickConfig
  private readonly storeDir: string
  private readonly identity: LinkIdentity
  private invite: StickInvite | undefined
  private enrolment: StickEnrolment | undefined
  private enrolmentState: 'pending' | 'done' | 'failed' | undefined
  private lastEnrolError: string | undefined
  private webServer: { readonly port?: number | undefined; readonly protocol?: string | undefined } | undefined
  private receiverBaseUrl: string | undefined
  private mode: 'allow' | 'ask' | 'off' = 'allow'
  /** The person at the PC chose the mode in this run; a stored mode never replaces it. */
  private modeChosen = false
  private resumeLink = false
  private modeNotSaved = false
  private machineId: string | null = null
  private readonly pendingApprovals = new Map<string, PendingApprovalEntry>()
  private currentAlias: string | undefined
  private currentProof: string | undefined
  private currentPairingDisposer: (() => void) | undefined
  private readonly pairingsOverride: PeerPairingsStore | undefined
  private readonly now: () => number
  private readonly dataDir: string
  private fallbackPairings: PeerPairingsStore | undefined

  /**
   * @param ctx - owning Host context.
   * @param config - store directory, receiver URL, and test seams.
   */
  constructor(ctx: Context, config: StickAccessStickConfig = {}) {
    super(ctx, 'stickAccessStick', { namespace: 'stickAccessStick' })
    this.config = config
    this.pairingsOverride = config.pairings
    this.now = config.now ?? Date.now
    this.dataDir = config.dataDir ?? resolveDshHome()
    this.storeDir = config.storeDir ?? dshHomePath('stick-access')
    this.identity = this.loadOrCreateIdentity()
    this.invite = this.loadInvite()
    // A freshly prepared stick moves to the new server; the old invite stays as fallback.
    this.enrolment = this.loadEnrolment()
    if (this.enrolment !== undefined) this.enrolmentState = 'pending'
    this.receiverBaseUrl = config.receiverBaseUrl ?? this.baseUrlFromWebServer()
    ctx.inject(['webServer'], (scope) => {
      this.webServer = scope.webServer
      const next = config.receiverBaseUrl ?? this.baseUrlFromWebServer()
      if (next === this.receiverBaseUrl) return
      this.receiverBaseUrl = next
      this.connect()
    })
    // Admit relay-forwarded requests at the browser-trust fence: the receiver
    // adds a random per-attachment proof header that no LAN or local page can
    // know. PeerService still verifies the bearer token and the same proof.
    ctx.inject(['connection', 'connection.authentication'], (scope) => {
      const connection = (scope as unknown as {
        connection?: { createPeer?: (options: unknown) => { dispose?: () => Promise<void> } }
      }).connection
      const authentication = (scope as unknown as {
        'connection.authentication'?: {
          register?: (provider: { authenticate: (request: unknown) => unknown }) => () => Promise<void>
        }
      })['connection.authentication']
      const register = authentication?.register
      if (connection?.createPeer === undefined || authentication === undefined || register === undefined) return
      const peer = connection.createPeer({
        principal: { kind: 'stick-owner', deviceId: this.identity.deviceId },
        interactions: 'none',
      })
      scope.effect(() => () => { void peer.dispose?.() }, 'stick-access-stick: relay proof admission')
      scope.effect(() => register.call(authentication, {
        authenticate: (request: unknown) => {
          const headers = (request as { headers?: Record<string, unknown> } | undefined)?.headers
          const proof = headers?.['x-enpoi-relay-proof']
          if (typeof proof !== 'string') return undefined
          return verifyRelayProof(this.currentProof, proof) ? peer : undefined
        },
      }), 'stick-access-stick: relay proof provider')
    })
    // The relay connection is not the owner page: it may call only the peer
    // and peer.exec endpoints the bridge needs, never terminal/session streams
    // or the stick's own management methods.
    ctx.inject(['remoteAccess'], (scope) => {
      const remoteAccess = (scope as unknown as {
        remoteAccess?: { registerPolicy?: (kind: string, policy: unknown) => () => void }
      }).remoteAccess
      const registerPolicy = remoteAccess?.registerPolicy
      if (remoteAccess === undefined || registerPolicy === undefined) return
      scope.effect(() => registerPolicy.call(remoteAccess, 'stick-owner', {
        bindings: () => {
          const actions = this.relayAllowedActions()
          return actions.length === 0
            ? []
            : [{ role: { name: 'stick-owner:relay', resource: 'global', actions }, resource: { kind: 'global' } }]
        },
        explain: () => 'stick-relay-endpoint',
      }), 'stick-access-stick: relay access policy')
    })
    const existingPage = (ctx as unknown as { get?: (key: string) => unknown }).get?.('peerExecApprovalPage') as
      | { readonly hostWideDefault?: boolean; setDelegate?: (delegate: PeerExecApprovalPage | undefined) => void }
      | undefined
    const stickPage: PeerExecApprovalPage = {
      stickPage: true,
      request: (request: PeerExecApprovalRequest, signal: AbortSignal) => this.requestApproval(request, signal),
    }
    // The stick's own page always wins over the normal-host default page; an
    // operator-provided custom page is still left alone. The host-wide page is
    // a delegating object so the stick can take over without re-registering.
    if (existingPage === undefined) {
      ctx.provide('peerExecApprovalPage', stickPage)
    } else if (existingPage.hostWideDefault === true && typeof existingPage.setDelegate === 'function') {
      existingPage.setDelegate(stickPage)
      ctx.effect(() => () => { existingPage.setDelegate?.(undefined) }, 'stick-access-stick: approval page delegate')
    }
    ctx.effect(() => () => { this.stopClient(true) }, 'stick-access-stick: client')
    void this.loadModeForThisPc()
    this.connect()
  }

  /**
   * The stick's own public card.
   * @returns `enpoi-stick:v1:` card text.
   */
  @Remote
  card(): string {
    this.requireOwner()
    return this.cardText()
  }

  /**
   * Read the stick state, code, and invite summary.
   * @returns the safe stick state view.
   */
  @Remote
  state(): StickAccessStickStateView {
    this.requireOwner()
    return this.stateView()
  }

  /**
   * Import an owner invite and start connecting.
   * @param invite - `enpoi-stick-invite:v1:` text.
   * @returns the new state.
   */
  @Remote
  async importInvite(invite: string): Promise<StickAccessStickStateView> {
    this.requireOwner()
    let decoded: StickInvite
    try {
      decoded = decodeInvite(invite)
    } catch (error) {
      throw new RemoteError('stick-access/invalid-invite', error instanceof Error ? error.message : String(error), {})
    }
    try {
      await this.persistInvite(decoded)
    } catch (error) {
      throw new RemoteError('stick-access/failed', error instanceof Error ? error.message : String(error), {})
    }
    this.stopClient(false)
    this.invite = decoded
    this.enrolment = undefined
    this.enrolmentState = undefined
    this.lastEnrolError = undefined
    try { rmSync(this.enrolPath(), { force: true }) } catch { /* the invite still wins */ }
    this.createClient(decoded)
    return this.stateView()
  }

  /**
   * Clear a terminal refused or revoked state and ask again.
   * @returns the new state.
   */
  @Remote
  askAgain(): StickAccessStickStateView {
    this.requireOwner()
    if (this.client === undefined) this.reconnect()
    else this.client.requestAgain()
    return this.stateView()
  }

  /**
   * Lower or raise native execution from the stick's own screen. The PC's
   * setting always wins; a change also applies to calls already waiting.
   * @param mode - `allow`, `ask`, or `off`.
   * @returns the new state.
   */
  @Remote
  setMode(mode: 'allow' | 'ask' | 'off'): StickAccessStickStateView {
    this.requireOwner()
    const requested: string = mode
    if (requested !== 'allow' && requested !== 'ask' && requested !== 'off') {
      throw new RemoteError('stick-access/invalid-mode', 'mode must be allow, ask, or off', {})
    }
    this.mode = requested
    this.modeChosen = true
    this.modeNotSaved = this.machineId === null || !this.saveMode(this.machineId, requested)
    const alias = this.currentAlias
    if (alias !== undefined) {
      const store = this.pairingsStore()
      const current = store.load().pairings.find(pairing => pairing.alias === alias)
      if (current !== undefined) {
        store.updateEphemeralPairing(alias, { exec: { ...current.exec, mode: requested } })
      }
      if (requested === 'off') {
        store.abortEphemeralExec(alias)
        this.settleAllApprovals('rejected')
      } else {
        store.resetEphemeralExec(alias)
        if (requested === 'allow') this.settleAllApprovals('allowed-once')
      }
    }
    return this.stateView()
  }

  /**
   * Stop remote use from the stick's screen: end running remote commands and
   * the link. Nothing reconnects until {@link askAgain} is called.
   * @returns the disconnected state.
   */
  @Remote
  stop(): StickAccessStickStateView {
    this.requireOwner()
    this.client?.stopRemote()
    this.removeEphemeralPairing()
    return this.stateView()
  }

  /**
   * List pending native-exec approvals for the stick's page.
   * @returns pending approval views.
   */
  @Remote
  listApprovals(): readonly PendingExecApprovalView[] {
    this.requireOwner()
    return this.listPendingApprovals()
  }

  /**
   * Answer one pending native-exec approval. First answer wins; a late answer
   * is refused without changing the settled decision.
   * @param request - ask id and outcome.
   * @returns whether this answer settled the ask.
   */
  @Remote
  answerApproval(request: StickApprovalAnswerRequest): StickApprovalAnswerView {
    this.requireOwner()
    const askId = typeof request.askId === 'string' ? request.askId : ''
    const outcome = request.outcome === 'allowed-once' ? 'allowed-once' : 'rejected'
    const accepted = this.settleApproval(askId, outcome)
    return { accepted, askId }
  }

  /**
   * Stop everything that must not outlive a pulled stick: close the owner
   * link, remove the in-memory pairing, and abort running remote commands.
   * Synchronous so the launcher can call it from its removal handler.
   */
  shutdownForRemoval(): void {
    const status = this.client?.status()
    // Stop, a refusal and a revoke must survive an abandoned finish.
    this.resumeLink = status !== undefined && status.reason !== 'stopped'
      && status.state !== 'refused' && status.state !== 'revoked'
    this.stopClient(false)
    this.removeEphemeralPairing()
    this.settleAllApprovals('unavailable')
  }

  /**
   * Reconnect the owner link after a finish attempt was abandoned because
   * saving failed. The invite is still stored, so a fresh client can start.
   */
  resumeAfterFailedFinish(): void {
    if (this.resumeLink) this.reconnect()
  }

  /** Start a client from the stored invite or enrolment when none is running. */
  reconnect(): void {
    if (this.client !== undefined) return
    this.connect()
  }

  private connect(): void {
    if (this.enrolment !== undefined) this.createClient(undefined, this.enrolment)
    else if (this.invite !== undefined) this.createClient(this.invite)
  }

  /**
   * Stop the relay client and remove the stored invite.
   * @returns the disconnected state.
   */
  @Remote
  disconnect(): StickAccessStickStateView {
    this.requireOwner()
    this.stopClient(true)
    this.invite = undefined
    this.enrolment = undefined
    this.enrolmentState = undefined
    this.lastEnrolError = undefined
    try {
      rmSync(this.invitePath(), { force: true })
      rmSync(this.enrolPath(), { force: true })
    } catch (error) {
      throw new RemoteError('stick-access/failed', error instanceof Error ? error.message : String(error), {})
    }
    return this.stateView()
  }

  private requireOwner(): void {
    if (this.ctx.invocation?.peer.principal.kind !== 'owner') {
      throw new RemoteError('stick-access/owner-required', 'Only an authenticated owner can manage this stick.', {})
    }
  }

  private cardText(): string {
    return encodeStickCard({
      version: 1,
      deviceId: this.identity.deviceId,
      name: this.identity.name,
      x25519: this.identity.keys.x25519Public,
      ed25519: this.identity.keys.ed25519Public,
    })
  }

  private stateView(): StickAccessStickStateView {
    const status = this.client?.status()
    const approved = status?.state === 'approved'
    const alias = this.currentAlias
    const lastError = status?.lastError ?? this.lastEnrolError
    return {
      hasInvite: this.invite !== undefined,
      ...(this.enrolment !== undefined || this.enrolmentState !== undefined ? { hasEnrolment: true as const } : {}),
      state: status?.state ?? 'disconnected',
      ...(status?.code === undefined ? {} : { code: status.code }),
      ...(status?.reason === undefined ? {} : { reason: status.reason }),
      ...(lastError === undefined ? {} : { lastError }),
      ...(status?.relayState === undefined ? {} : { relayState: status.relayState }),
      ...(this.enrolmentState === undefined ? {} : { enrolment: this.enrolmentState }),
      card: this.cardText(),
      ...(this.enrolment !== undefined
        ? { ownerName: this.enrolment.owner.name, relayUrl: this.enrolment.relayUrl }
        : this.invite !== undefined
          ? { ownerName: this.invite.owner.name, relayUrl: this.invite.relayUrl }
          : {}),
      ...(approved && this.invite !== undefined ? { connectedDevice: this.invite.owner.name } : {}),
      mode: this.mode,
      ...(this.modeNotSaved ? { modeNotSaved: true as const } : {}),
      runningCommands: alias === undefined ? 0 : this.runningCount(alias),
      pendingApprovals: this.pendingApprovals.size,
    }
  }

  /**
   * Count remote commands and pending approvals for the stick finish busy check.
   * @returns running remote commands plus unanswered approvals.
   */
  busyCount(): number {
    const alias = this.currentAlias
    return (alias === undefined ? 0 : this.runningCount(alias)) + this.pendingApprovals.size
  }

  private runningCount(alias: string): number {
    const service = (this.ctx as unknown as { get?: (key: string) => unknown }).get?.('peerExecService') as
      { runningCount?: (alias?: string) => number } | undefined
    try {
      return service?.runningCount?.(alias) ?? 0
    } catch {
      return 0
    }
  }

  private pairingsStore(): PeerPairingsStore {
    if (this.pairingsOverride !== undefined) return this.pairingsOverride
    const peer = (this.ctx as unknown as { get?: (key: string) => unknown }).get?.('peerService') as
      { pairings?: PeerPairingsStore } | undefined
    if (peer?.pairings !== undefined) return peer.pairings
    if (this.fallbackPairings === undefined) {
      // A test or standalone mount without a peer service still gets a store
      // for the in-memory pairing; nothing is written unless a binding is made.
      this.fallbackPairings = new PeerPairingsStore(join(this.storeDir, 'pairings.yaml'), join(this.storeDir, 'peer-state.json'), {
        pairsDir: join(this.storeDir, 'pairs'),
      })
    }
    return this.fallbackPairings
  }

  private handleGrant(context: {
    readonly grant: { readonly devices: readonly string[] }
    readonly token: string
    readonly proof: string
  }): void {
    const invite = this.invite
    if (invite === undefined) return
    const ownerName = invite.owner.name
    const ownerDeviceId = invite.owner.deviceId
    if (!context.grant.devices.includes(ownerDeviceId)) return
    this.syncModeForMachine(this.client?.machineId ?? null)
    const alias = sanitizeName(ownerName) || `owner-${ownerDeviceId.slice(0, 8)}`
    const tokenHash = `sha256$${createHash('sha256').update(context.token, 'utf8').digest('hex')}`
    const pairing = {
      alias,
      peer: ownerName,
      exposure: 'debug',
      debug: false,
      sessionAccess: 'all',
      create: {},
      allowedWorkspaces: ['*'],
      pairId: ownerDeviceId,
      approvedOwner: true,
      settings: 'allowed',
      tokenHash,
      exec: {
        mode: this.mode,
        workspaceRoots: allFilesystemRoots(),
        denyPaths: [this.dataDir],
      },
    } as unknown as PeerPairing
    this.removeEphemeralPairing()
    const store = this.pairingsStore()
    this.currentAlias = alias
    this.currentProof = context.proof
    this.currentPairingDisposer = store.addEphemeralPairing(pairing, { relayProof: context.proof })
  }

  private handleGrantEnd(): void {
    this.removeEphemeralPairing()
  }

  private removeEphemeralPairing(): void {
    const disposer = this.currentPairingDisposer
    this.currentPairingDisposer = undefined
    this.currentAlias = undefined
    this.currentProof = undefined
    if (disposer !== undefined) {
      try { disposer() } catch { /* removal is best effort */ }
    }
    this.settleAllApprovals('unavailable')
  }

  private requestApproval(request: PeerExecApprovalRequest, signal: AbortSignal): Promise<PeerExecApprovalDecision> {
    if (signal.aborted) return Promise.resolve('unavailable')
    const tooLarge = (value: string | undefined): boolean => value !== undefined && value.length > MAX_APPROVAL_TEXT_CHARS
    if (tooLarge(request.command) || tooLarge(request.path) || tooLarge(request.cwd) || tooLarge(request.reason)) {
      return Promise.resolve('too-large')
    }
    const askId = randomUUID()
    const view: PendingExecApprovalView = {
      askId,
      kind: request.kind,
      caller: sanitizeDisplayText(request.caller.name, 128),
      ...(request.command === undefined ? {} : { command: sanitizeApprovalText(request.command) }),
      ...(request.path === undefined ? {} : { path: sanitizeApprovalText(request.path) }),
      ...(request.cwd === undefined ? {} : { cwd: sanitizeApprovalText(request.cwd) }),
      reason: sanitizeApprovalText(request.reason),
      since: this.now(),
    }
    return new Promise<PeerExecApprovalDecision>((resolve) => {
      const onAbort = (): void => { this.settleApproval(askId, 'unavailable') }
      this.pendingApprovals.set(askId, { view, resolve, signal, onAbort })
      signal.addEventListener('abort', onAbort, { once: true })
      this.emitApprovals()
    })
  }

  private settleApproval(askId: string, decision: PeerExecApprovalDecision): boolean {
    const entry = this.pendingApprovals.get(askId)
    if (entry === undefined) return false
    this.pendingApprovals.delete(askId)
    entry.signal.removeEventListener('abort', entry.onAbort)
    entry.resolve(decision)
    this.emitApprovals()
    return true
  }

  private settleAllApprovals(decision: PeerExecApprovalDecision): void {
    for (const askId of [...this.pendingApprovals.keys()]) this.settleApproval(askId, decision)
  }

  private listPendingApprovals(): readonly PendingExecApprovalView[] {
    return [...this.pendingApprovals.values()].map(entry => entry.view)
  }

  private emitApprovals(): void {
    this.ctx.emit('stick-access/approval-changed', { pending: this.listPendingApprovals() })
  }

  private modesPath(): string {
    return join(this.storeDir, 'modes.json')
  }

  private loadModes(): { readonly modes: Readonly<Record<string, 'allow' | 'ask' | 'off'>>; readonly damaged: boolean } {
    try {
      const raw = readFileSync(this.modesPath(), 'utf8')
      const parsed: unknown = JSON.parse(raw)
      if (!isRecord(parsed) || parsed.version !== 1 || !isRecord(parsed.modes)) return { modes: {}, damaged: true }
      const modes: Record<string, 'allow' | 'ask' | 'off'> = {}
      for (const [key, value] of Object.entries(parsed.modes)) {
        if (value !== 'allow' && value !== 'ask' && value !== 'off') return { modes: {}, damaged: true }
        modes[key] = value
      }
      return { modes, damaged: false }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { modes: {}, damaged: false }
      return { modes: {}, damaged: true }
    }
  }

  /** Replace the mode file in one step. Returns whether the mode was saved. */
  private saveMode(machineId: string, mode: 'allow' | 'ask' | 'off'): boolean {
    const modes = { ...this.loadModes().modes, [machineId]: mode }
    const staged = `${this.modesPath()}.tmp`
    try {
      mkdirSync(this.storeDir, { recursive: true, mode: 0o700 })
      writeFileSync(staged, `${JSON.stringify({ version: 1, modes }, undefined, 2)}\n`, { mode: 0o600, flush: true })
      renameSync(staged, this.modesPath())
      return true
    } catch (error) {
      this.ctx.logger.warn(`stick-access: mode file could not be saved: ${error instanceof Error ? error.message : String(error)}`)
      return false
    }
  }

  /** Read the machine id at start, so the stored mode shows before any connection. */
  private async loadModeForThisPc(): Promise<void> {
    try {
      const read = this.config.machineId ?? machineIdProvider(this.identity.deviceId)
      const machine = await read()
      if (machine.ok) this.syncModeForMachine(machine.machineId)
    } catch (error) {
      this.ctx.logger.warn(`stick-access: machine id could not be read: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  private syncModeForMachine(machineId: string | null): void {
    if (machineId === null) return
    this.machineId = machineId
    if (this.modeChosen) {
      if (this.modeNotSaved) this.modeNotSaved = !this.saveMode(machineId, this.mode)
      return
    }
    const { modes, damaged } = this.loadModes()
    // A PC that has no stored choice gets the documented default, never the
    // mode that was chosen on the previous PC in this run.
    this.mode = damaged ? 'ask' : modes[machineId] ?? DEFAULT_MODE
    this.applyModeToPairing()
  }

  private applyModeToPairing(): void {
    const alias = this.currentAlias
    if (alias === undefined) return
    const store = this.pairingsStore()
    const current = store.load().pairings.find(pairing => pairing.alias === alias)
    if (current !== undefined) store.updateEphemeralPairing(alias, { exec: { ...current.exec, mode: this.mode } })
  }

  private relayAllowedActions(): readonly string[] {
    const peer = PEER_WIRE_DESCRIPTORS
      .map(descriptor => descriptor.method.replace('.', '/'))
      // Settings changes are allowed only while the stick's own mode is Allow;
      // reading stays allowed in every mode. The closed settingsSet change set
      // cannot alter the stick's access mode, approvals or permissions.
      .filter(action => action !== 'peer/settingsSet' || this.mode === 'allow')
    const exec = PEER_EXEC_ENDPOINTS.map(method => `peer.exec/${method}`)
    // Device info is read-only and lets the owner's device list show the
    // stick's build; update and restart stay refused on the stick itself.
    return [...peer, ...exec, 'peer.admin/info']
  }

  private identityPath(): string {
    return join(this.storeDir, 'identity.json')
  }

  private invitePath(): string {
    return join(this.storeDir, 'invite.txt')
  }

  private enrolPath(): string {
    return join(this.dataDir, ENROL_FILE_NAME)
  }

  private loadEnrolment(): StickEnrolment | undefined {
    try {
      const raw = readFileSync(this.enrolPath(), 'utf8')
      return decodeEnrolment(raw)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        this.lastEnrolError = error instanceof Error ? error.message : String(error)
        this.ctx.logger.warn(`stick-access: enrolment file could not be read: ${this.lastEnrolError}`)
      }
      return undefined
    }
  }

  private loadOrCreateIdentity(): LinkIdentity {
    try {
      const raw = readFileSync(this.identityPath(), 'utf8')
      const parsed = parseIdentity(JSON.parse(raw))
      if (parsed !== undefined) return parsed
      this.ctx.logger.warn('stick-access: identity file is invalid; creating a new stick identity')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        this.ctx.logger.warn(`stick-access: identity file could not be read: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    const identity: LinkIdentity = {
      deviceId: randomUUID(),
      // The stick moves between PCs, so it is not named after the first one.
      name: 'USB stick',
      keys: generateDeviceKeys(),
    }
    const document: IdentityDocument = { version: 1, deviceId: identity.deviceId, name: identity.name, keys: identity.keys }
    mkdirSync(this.storeDir, { recursive: true, mode: 0o700 })
    writeFileSync(this.identityPath(), `${JSON.stringify(document, undefined, 2)}\n`, { mode: 0o600 })
    return identity
  }

  private loadInvite(): StickInvite | undefined {
    try {
      const raw = readFileSync(this.invitePath(), 'utf8')
      return decodeInvite(raw)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        this.ctx.logger.warn(`stick-access: invite file could not be read: ${error instanceof Error ? error.message : String(error)}`)
      }
      return undefined
    }
  }

  private async persistInvite(invite: StickInvite): Promise<void> {
    await writeFileAtomic(this.invitePath(), encodeInvite(invite), { mode: 0o600, dirMode: 0o700 })
  }

  private baseUrlFromWebServer(): string | undefined {
    const server = this.webServer ?? this.ctx.get('webServer')
    if (server?.port === undefined) return undefined
    const protocol = server.protocol === 'https:' ? 'https' : 'http'
    return `${protocol}://127.0.0.1:${String(server.port)}`
  }

  private createClient(invite?: StickInvite, enrolment?: StickEnrolment): void {
    this.stopClient(false)
    const options = {
      identity: this.identity,
      ...(invite === undefined ? {} : { invite }),
      ...(enrolment === undefined ? {} : { enrolment }),
      ...(this.config.pcInfo === undefined ? {} : { pcInfo: this.config.pcInfo }),
      machineId: this.config.machineId ?? machineIdProvider(this.identity.deviceId),
      ...(this.config.now === undefined ? {} : { now: this.config.now }),
      ...(this.config.relayClient === undefined ? {} : { relayClient: this.config.relayClient }),
      ...(this.receiverBaseUrl === undefined ? {} : { receiver: { baseUrl: this.receiverBaseUrl, allowedPaths: [...DEFAULT_ALLOWED_PATHS, '/api/peer.admin/'] } }),
      onGrant: (context: Parameters<NonNullable<StickAccessClientOptions['onGrant']>>[0]) => { this.handleGrant(context) },
      onGrantEnd: () => { this.handleGrantEnd() },
      ...(enrolment === undefined ? {} : {
        onEnrolmentDone: () => { void this.handleEnrolmentDone(enrolment) },
        onEnrolmentFailed: (reason: string) => {
          this.enrolmentState = 'failed'
          this.lastEnrolError = reason
          // Not inside the client's own start or close callback.
          queueMicrotask(() => { this.fallBackToInvite(enrolment, reason) })
        },
      }),
      log: (entry: RelayLogEntry) => { this.ctx.logger.debug(`stick-access relay: ${entry.event}`) },
    }
    const client = new StickAccessClient(options)
    this.client = client
    client.onState((status) => {
      if (status.state === 'waiting' || status.state === 'approved') this.syncModeForMachine(client.machineId)
    })
    client.start()
    this.ctx.emit('stick-access/client-changed', client)
    void client.whenRelayReady().then(async () => {
      if (this.client !== client) return
      await this.dropTicket()
    }).catch(() => { /* relay unreachable or ticket expired */ })
  }

  private fallBackToInvite(enrolment: StickEnrolment, reason: string): void {
    if (this.enrolment !== enrolment || this.invite === undefined) return
    this.enrolment = undefined
    // An outdated relay may be updated later; every other refusal is final.
    if (reason !== 'update-required') {
      try { rmSync(this.enrolPath(), { force: true }) } catch { /* the next start tries again */ }
    }
    this.createClient(this.invite)
  }

  private async handleEnrolmentDone(enrolment: StickEnrolment): Promise<void> {
    const invite: StickInvite = { version: 1, relayUrl: enrolment.relayUrl, owner: enrolment.owner }
    this.invite = invite
    this.enrolment = undefined
    this.enrolmentState = 'done'
    this.lastEnrolError = undefined
    try {
      await this.persistInvite(invite)
    } catch (error) {
      // Keep enrol.json so the next start can still sign in and retry saving.
      this.lastEnrolError = `invite could not be saved after enrolment: ${error instanceof Error ? error.message : String(error)}`
      this.ctx.logger.warn(`stick-access: ${this.lastEnrolError}`)
      return
    }
    try { rmSync(this.enrolPath(), { force: true }) } catch (error) {
      this.ctx.logger.warn(`stick-access: enrolment file could not be removed: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  private stopClient(emit: boolean): void {
    const client = this.client
    if (client === undefined) return
    this.client = undefined
    client.stop()
    this.removeEphemeralPairing()
    if (emit) this.ctx.emit('stick-access/client-changed', undefined)
  }

  private async dropTicket(): Promise<void> {
    const invite = this.invite
    if (invite === undefined || invite.ticket === undefined) return
    const next: StickInvite = { version: 1, relayUrl: invite.relayUrl, owner: invite.owner }
    this.invite = next
    this.client?.dropTicket()
    try {
      await this.persistInvite(next)
    } catch (error) {
      this.ctx.logger.warn(`stick-access: invite ticket could not be removed: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
}
