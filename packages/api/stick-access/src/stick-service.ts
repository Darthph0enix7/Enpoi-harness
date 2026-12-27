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

import { randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { hostname } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import Schema from '@deepseek-ai/schemastery'
import { writeFileAtomic } from '@deepseek-ai/dsh-atomic-write'
import { dshHomePath } from '@deepseek-ai/dsh-home-paths'
import { generateDeviceKeys, type DeviceKeys } from '@deepseek-ai/dsh-api-peer'
import { isBase64Url, isDeviceId, type RelayLogEntry } from '@deepseek-ai/dsh-api-relay/protocol'
import type { LinkIdentity, RelayClientOptions } from '@deepseek-ai/dsh-api-relay/link'
import { Remote, RemoteError, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import type {} from '@deepseek-ai/dsh-host-webserver'
import { decodeInvite, encodeInvite, encodeStickCard, type StickInvite } from './card.ts'
import type { MachineIdProvider } from './machine-id.ts'
import type { StickAccessStickStateView } from './remote-types.ts'
import { StickAccessClient, type StickPcInfo } from './stick.ts'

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

  /**
   * @param ctx - owning Host context.
   * @param config - store directory, receiver URL, and test seams.
   */
  constructor(ctx: Context, config: StickAccessStickConfig = {}) {
    super(ctx, 'stickAccessStick', { namespace: 'stickAccessStick' })
    this.config = config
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
    ctx.effect(() => () => { this.stopClient(true) }, 'stick-access-stick: client')
    if (this.invite !== undefined) this.createClient(this.invite)
  }

  /**
   * The stick's own public card.
   * @returns `enpoi-stick:v1:` card text.
   */
  @Remote
  async card(): Promise<string> {
    this.requireOwner()
    return this.cardText()
  }

  /**
   * Read the stick state, code, and invite summary.
   * @returns the safe stick state view.
   */
  @Remote
  async state(): Promise<StickAccessStickStateView> {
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
  async askAgain(): Promise<StickAccessStickStateView> {
    this.requireOwner()
    this.client?.requestAgain()
    return this.stateView()
  }

  /**
   * Stop the relay client and remove the stored invite.
   * @returns the disconnected state.
   */
  @Remote
  async disconnect(): Promise<StickAccessStickStateView> {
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
    return {
      hasInvite: this.client !== undefined,
      state: status?.state ?? 'disconnected',
      ...(status?.code === undefined ? {} : { code: status.code }),
      ...(status?.reason === undefined ? {} : { reason: status.reason }),
      card: this.cardText(),
      ...(this.invite === undefined ? {} : { ownerName: this.invite.owner.name, relayUrl: this.invite.relayUrl }),
    }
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
      name: hostname() || 'USB stick',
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
