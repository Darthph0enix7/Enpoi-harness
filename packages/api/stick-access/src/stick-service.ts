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
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import Schema from '@deepseek-ai/schemastery'
import { writeFileAtomic } from '@deepseek-ai/dsh-atomic-write'
import { dshHomePath, resolveDshHome } from '@deepseek-ai/dsh-home-paths'
import {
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
import { Remote, RemoteError, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import type {} from '@deepseek-ai/dsh-host-webserver'
import { decodeInvite, encodeInvite, encodeStickCard, type StickInvite } from './card.ts'
import type { MachineIdProvider } from './machine-id.ts'
import type {
  PendingExecApprovalView,
  StickAccessStickStateView,
  StickApprovalAnswerRequest,
  StickApprovalAnswerView,
} from './remote-types.ts'
import { sanitizeDisplayText } from './text.ts'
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
}

/** Validated config. */
export const Config = Schema.object({
  storeDir: Schema.string(),
  receiverBaseUrl: Schema.string(),
})

interface IdentityDocument {
  readonly version: 1
  readonly deviceId: string
  readonly name: string
  readonly keys: DeviceKeys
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

/** Every filesystem root the PC exposes to native exec and files. */
function allFilesystemRoots(): readonly string[] {
  if (process.platform !== 'win32') return ['/']
  const roots: string[] = []
  for (let code = 65; code <= 90; code += 1) {
    const root = `${String.fromCharCode(code)}:\\`
    if (existsSync(root)) roots.push(root)
  }
  return roots.length > 0 ? roots : ['C:\\']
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
  private webServer: { readonly port?: number | undefined; readonly protocol?: string | undefined } | undefined
  private receiverBaseUrl: string | undefined
  private mode: 'allow' | 'ask' | 'off' = 'allow'
  private readonly pendingApprovals = new Map<string, PendingApprovalEntry>()
  private currentAlias: string | undefined
  private currentProof: string | undefined
  private currentPairingDisposer: (() => void) | undefined
  private readonly pairingsOverride: PeerPairingsStore | undefined
  private readonly now: () => number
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
    this.storeDir = config.storeDir ?? dshHomePath('stick-access')
    this.identity = this.loadOrCreateIdentity()
    this.invite = this.loadInvite()
    this.receiverBaseUrl = config.receiverBaseUrl ?? this.baseUrlFromWebServer()
    ctx.inject(['webServer'], (scope) => {
      this.webServer = scope.webServer
      const next = config.receiverBaseUrl ?? this.baseUrlFromWebServer()
      if (next === this.receiverBaseUrl) return
      this.receiverBaseUrl = next
      if (this.invite !== undefined) this.createClient(this.invite)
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
      if (connection?.createPeer === undefined || register === undefined) return
      const peer = connection.createPeer({ principal: { kind: 'owner' }, interactions: 'none' })
      scope.effect(() => () => { void peer.dispose?.() }, 'stick-access-stick: relay proof admission')
      scope.effect(() => register({
        authenticate: (request: unknown) => {
          const headers = (request as { headers?: Record<string, unknown> } | undefined)?.headers
          const proof = headers?.['x-enpoi-relay-proof']
          if (typeof proof !== 'string') return undefined
          return verifyRelayProof(this.currentProof, proof) ? peer : undefined
        },
      }), 'stick-access-stick: relay proof provider')
    })
    const existingPage = (ctx as unknown as { get?: (key: string) => unknown }).get?.('peerExecApprovalPage')
    if (existingPage === undefined) {
      ctx.provide('peerExecApprovalPage', {
        request: (request: PeerExecApprovalRequest, signal: AbortSignal) => this.requestApproval(request, signal),
      } satisfies PeerExecApprovalPage)
    }
    ctx.effect(() => () => { this.stopClient(true) }, 'stick-access-stick: client')
    if (this.invite !== undefined) this.createClient(this.invite)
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
    this.client?.requestAgain()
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
    const alias = this.currentAlias
    if (alias !== undefined) {
      const store = this.pairingsStore()
      const current = store.load().pairings.find(pairing => pairing.alias === alias)
      if (current !== undefined) {
        store.updateEphemeralPairing(alias, { exec: { ...current.exec, mode } })
      }
      if (mode === 'off') {
        store.abortEphemeralExec(alias)
        this.settleAllApprovals('rejected')
      } else {
        store.resetEphemeralExec(alias)
        if (mode === 'allow') this.settleAllApprovals('allowed-once')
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
   * Stop the relay client and remove the stored invite.
   * @returns the disconnected state.
   */
  @Remote
  disconnect(): StickAccessStickStateView {
    this.requireOwner()
    this.stopClient(true)
    this.invite = undefined
    try {
      rmSync(this.invitePath(), { force: true })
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
    return {
      hasInvite: this.client !== undefined,
      state: status?.state ?? 'disconnected',
      ...(status?.code === undefined ? {} : { code: status.code }),
      ...(status?.reason === undefined ? {} : { reason: status.reason }),
      card: this.cardText(),
      ...(this.invite === undefined ? {} : { ownerName: this.invite.owner.name, relayUrl: this.invite.relayUrl }),
      ...(approved && this.invite !== undefined ? { connectedDevice: this.invite.owner.name } : {}),
      mode: this.mode,
      runningCommands: alias === undefined ? 0 : this.runningCount(alias),
      pendingApprovals: this.pendingApprovals.size,
    }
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
      tokenHash,
      exec: {
        mode: this.mode,
        workspaceRoots: allFilesystemRoots(),
        denyPaths: [resolveDshHome()],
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
    const askId = randomUUID()
    const view: PendingExecApprovalView = {
      askId,
      kind: request.kind,
      caller: sanitizeDisplayText(request.caller.name, 128),
      ...(request.command === undefined ? {} : { command: sanitizeDisplayText(request.command, 4096) }),
      ...(request.path === undefined ? {} : { path: sanitizeDisplayText(request.path, 1024) }),
      ...(request.cwd === undefined ? {} : { cwd: sanitizeDisplayText(request.cwd, 1024) }),
      reason: sanitizeDisplayText(request.reason, 1024),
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

  private identityPath(): string {
    return join(this.storeDir, 'identity.json')
  }

  private invitePath(): string {
    return join(this.storeDir, 'invite.txt')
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

  private createClient(invite: StickInvite): void {
    this.stopClient(false)
    const options = {
      identity: this.identity,
      invite,
      ...(this.config.pcInfo === undefined ? {} : { pcInfo: this.config.pcInfo }),
      ...(this.config.machineId === undefined ? {} : { machineId: this.config.machineId }),
      ...(this.config.now === undefined ? {} : { now: this.config.now }),
      ...(this.config.relayClient === undefined ? {} : { relayClient: this.config.relayClient }),
      ...(this.receiverBaseUrl === undefined ? {} : { receiver: { baseUrl: this.receiverBaseUrl } }),
      onGrant: (context: Parameters<NonNullable<StickAccessClientOptions['onGrant']>>[0]) => { this.handleGrant(context) },
      onGrantEnd: () => { this.handleGrantEnd() },
      log: (entry: RelayLogEntry) => { this.ctx.logger.debug(`stick-access relay: ${entry.event}`) },
    }
    const client = new StickAccessClient(options)
    this.client = client
    client.start()
    this.ctx.emit('stick-access/client-changed', client)
    void client.whenRelayReady().then(async () => {
      if (this.client !== client) return
      await this.dropTicket()
    }).catch(() => { /* relay unreachable or ticket expired */ })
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
