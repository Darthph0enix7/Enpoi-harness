/**
 * USB stick access approval: stick cards, owner invites, signed access grants,
 * machine-id hashing, comparison codes, and the owner/stick services.
 *
 * @module @deepseek-ai/dsh-api-stick-access
 */

import { join } from 'node:path'
import { Context, type Volatile } from '@deepseek-ai/cordis'
import Schema from '@deepseek-ai/schemastery'
import { dshHomePath } from '@deepseek-ai/dsh-home-paths'
import { PairStore, defaultConnectionsDir, defaultIdentityPath } from '@deepseek-ai/dsh-api-peer'
import { Remote, RemoteError, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import type {} from '@deepseek-ai/dsh-host-connections'
import type {} from '@deepseek-ai/dsh-settings'
import type {} from '@deepseek-ai/dsh-settings/types'
import { isLoopbackHost } from './card.ts'
import { StickAccessOwner, type StickAccessEvent, type StickCallTarget } from './owner.ts'
import { toEventView, toGrantView, toPendingView, toStickView } from './remote-view.ts'
import type {
  GrantView,
  PendingRequestView,
  PrepareStickResultView,
  RegisterStickResultView,
  StickAccessEventView,
  StickAccessStatusView,
  StickView,
} from './remote-types.ts'

export * from './access-protocol.ts'
export * from './card.ts'
export * from './code.ts'
export * from './enrol.ts'
export * from './grant.ts'
export * from './machine-id.ts'
export * from './owner.ts'
export * from './remote-types.ts'
export * from './stick.ts'
export * from './stick-service.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** USB stick access approval service. */
    stickAccess: StickAccessService
  }
}

/** Service config for the stick access plugin. */
export interface StickAccessConfig {
  /** Relay WebSocket URL; empty keeps the relay stopped. */
  readonly relayUrl?: Volatile<string> | string
  /** Directory for sticks and grants; defaults to `$DSH_HOME/stick-access`. */
  readonly storeDir?: string
  /** Connections state directory; defaults to `$DSH_HOME/connections`. */
  readonly connectionsDir?: string
  /** Connections identity path; defaults to `$DSH_HOME/connections/identity.json`. */
  readonly identityPath?: string
  /** Pair entries directory; defaults to `<connectionsDir>/pairs`. */
  readonly pairsDir?: string
}

/** Profile row id of this plugin; the settings service names its namespace after it. */
const SETTINGS_NAMESPACE = 'stick-access'

/** Validated config. */
export const Config = Schema.object({
  // Volatile: `setRelayUrl` edits it through the settings service without a remount.
  relayUrl: Schema.string().default('').volatile(),
  storeDir: Schema.string(),
  connectionsDir: Schema.string(),
  identityPath: Schema.string(),
  pairsDir: Schema.string(),
})

/**
 * Host service exposing the owner-side stick access approval surface.
 */
export class StickAccessService extends TypertRemoteService {
  static Config = Config

  /** Owner-side approval service. */
  readonly owner: StickAccessOwner
  private readonly config: StickAccessConfig

  /**
   * @param ctx - owning Host context.
   * @param config - relay URL and state paths.
   */
  constructor(ctx: Context, config: StickAccessConfig = {}) {
    super(ctx, 'stickAccess', { namespace: 'stickAccess' })
    this.config = config
    const connectionsDir = config.connectionsDir ?? defaultConnectionsDir()
    const pairStore = new PairStore({
      connectionsDir,
      identityPath: config.identityPath ?? defaultIdentityPath(),
      pairsDir: config.pairsDir ?? join(connectionsDir, 'pairs'),
    })
    const remoteEnabled = (): boolean => {
      const connections = ctx.get('connections') as { isRemoteEnabled?: () => boolean } | undefined
      if (connections?.isRemoteEnabled === undefined) return false
      try { return connections.isRemoteEnabled() } catch { return false }
    }
    this.owner = new StickAccessOwner({
      pairStore,
      storeDir: config.storeDir ?? dshHomePath('stick-access'),
      relayUrl: this.configuredRelayUrl(),
      remoteEnabled,
      emit: (event) => { ctx.emit('stick-access/changed', this.eventView(event)) },
      log: (entry) => { ctx.logger.debug(`stick-access relay: ${entry.event}`) },
    })
    ctx.effect(() => () => { this.owner.stop() }, 'stick-access: owner')
    ctx.on('connections/status-changed', () => { this.owner.refresh() })
    ctx.inject(['connections'], () => { this.owner.refresh() })
    ctx.on('settings/document-updated', (ns) => {
      if (ns !== SETTINGS_NAMESPACE) return
      this.owner.setRelayUrl(this.configuredRelayUrl())
    })
    this.owner.start()
  }

  /**
   * Resolve one bridge-facing call target (the stick name cleaned and made
   * unique). In-process only: the result carries the relay carrier and the
   * per-link credential, so it is never exposed as a Remote method.
   * @param name - target name, stick device id, or stick display name.
   * @returns the target, online or offline, or undefined when unknown.
   */
  resolveCallTarget(name: string): StickCallTarget | undefined {
    return this.owner.resolveCallTarget(name)
  }

  /**
   * Every stick that has an approval, with its bridge-facing target name and
   * carrier while connected. In-process only; never a Remote method.
   * @returns call targets in stable order.
   */
  listCallTargets(): readonly StickCallTarget[] {
    return this.owner.listCallTargets()
  }

  /**
   * Read the owner status and relay state.
   * @returns relay state and counts.
   */
  @Remote
  async status(): Promise<StickAccessStatusView> {
    this.requireOwner()
    return await this.call(() => {
      const sticks = this.owner.listSticks()
      const pending = this.owner.listPending()
      const grants = this.owner.listGrants()
      return {
        relayUrl: this.owner.relayUrl,
        relayActive: this.owner.relayActive,
        relayReady: this.owner.relayReady,
        stickCount: sticks.length,
        pendingCount: pending.length,
        grantCount: grants.length,
        enrolmentCount: this.owner.enrolmentCount,
        ...(this.owner.lastEnrolError === undefined ? {} : { lastEnrolError: this.owner.lastEnrolError }),
      }
    })
  }

  /**
   * Read the configured relay address.
   * @returns the relay WebSocket URL, or an empty string.
   */
  @Remote
  getRelayUrl(): string {
    this.requireOwner()
    return this.owner.relayUrl
  }

  /**
   * Change the relay address at runtime and persist it as a setting.
   * @param url - relay WebSocket URL, or empty to stop the relay.
   * @returns the updated status.
   */
  @Remote
  async setRelayUrl(url: string): Promise<StickAccessStatusView> {
    this.requireOwner()
    const trimmed = url.trim()
    if (trimmed !== '') {
      let parsed: URL
      try {
        parsed = new URL(trimmed)
      } catch {
        throw new RemoteError('stick-access/invalid-relay-url', 'Enter a relay address starting with ws:// or wss://.', {})
      }
      if (parsed.protocol !== 'ws:' && parsed.protocol !== 'wss:') {
        throw new RemoteError('stick-access/invalid-relay-url', 'Enter a relay address starting with ws:// or wss://.', {})
      }
      if (parsed.protocol === 'ws:' && !isLoopbackHost(parsed.hostname)) {
        throw new RemoteError('stick-access/invalid-relay-url', 'Plain ws:// is allowed only for loopback addresses.', {})
      }
    }
    await this.call(async () => {
      const settings = this.ctx.get('settings')
      if (settings !== undefined) {
        const view = settings.describeNamespace(SETTINGS_NAMESPACE)
        await settings.mutate(SETTINGS_NAMESPACE, [{ op: 'set', path: ['relayUrl'], value: trimmed }], view?.revision)
      }
      this.owner.setRelayUrl(trimmed)
    })
    return await this.status()
  }

  /**
   * List registered sticks without keys.
   * @returns safe stick views.
   */
  @Remote
  async listSticks(): Promise<readonly StickView[]> {
    this.requireOwner()
    return await this.call(() => this.owner.listSticks().map(toStickView))
  }

  /**
   * List pending access requests.
   * @returns safe pending request views.
   */
  @Remote
  async listPending(): Promise<readonly PendingRequestView[]> {
    this.requireOwner()
    return await this.call(() => this.owner.listPending().map(toPendingView))
  }

  /**
   * List approved PCs without signatures.
   * @returns safe grant views.
   */
  @Remote
  async listGrants(): Promise<readonly GrantView[]> {
    this.requireOwner()
    return await this.call(() => {
      const names = new Map(this.owner.listSticks().map(stick => [stick.deviceId, stick.name]))
      return this.owner.listGrants().map(grant => toGrantView(
        grant, names.get(grant.stickId) ?? grant.stickId, this.owner.grantPc(grant.grantId), this.grantTarget(grant.stickId)))
    })
  }

  /**
   * Register a stick from its card.
   * @param request - card text and `add` or `ticket` mode.
   * @returns the stick view and, for both modes, the invite text.
   */
  @Remote
  async registerStick(request: { readonly card: string; readonly mode: 'add' | 'ticket' }): Promise<RegisterStickResultView> {
    this.requireOwner()
    return await this.call(async () => {
      const result = await this.owner.registerStick(request.card, { mode: request.mode })
      return {
        stick: toStickView(result.stick),
        mode: result.mode,
        ...(result.invite === undefined ? {} : { invite: result.invite }),
      }
    })
  }

  /**
   * Prepare a stick folder: register a one-time enrolment with the relay and
   * write `enrol.json`. The secret is never returned.
   * @param request - folder that receives `enrol.json`.
   * @returns the written path and expiry.
   */
  @Remote
  async prepareStick(request: { readonly folder: string }): Promise<PrepareStickResultView> {
    this.requireOwner()
    return await this.call(async () => {
      const folder = typeof request.folder === 'string' ? request.folder.trim() : ''
      if (folder === '') throw new RemoteError('stick-access/failed', 'Enter a stick folder path.', {})
      return await this.owner.prepareStick(folder)
    })
  }

  /**
   * Approve the displayed request.
   * @param request - stick, displayed link id, and optional expiry.
   * @returns the safe grant view.
   */
  @Remote
  async approve(request: { readonly stickId: string; readonly linkId: string; readonly expiresAt?: number }): Promise<GrantView> {
    this.requireOwner()
    return await this.call(async () => {
      const grant = await this.owner.approve(request.stickId, {
        linkId: request.linkId,
        ...(request.expiresAt === undefined ? {} : { expiresAt: request.expiresAt }),
      })
      return toGrantView(grant, this.stickName(grant.stickId), this.owner.grantPc(grant.grantId), this.grantTarget(grant.stickId))
    })
  }

  /**
   * Refuse the displayed request.
   * @param request - stick and displayed link id.
   */
  @Remote
  async refuse(request: { readonly stickId: string; readonly linkId: string }): Promise<void> {
    this.requireOwner()
    await this.call(() => this.owner.refuse(request.stickId, { linkId: request.linkId }))
  }

  /**
   * Revoke one approved PC.
   * @param grantId - grant id.
   * @returns true when a grant was removed.
   */
  @Remote
  async revoke(grantId: string): Promise<boolean> {
    this.requireOwner()
    return await this.call(() => this.owner.revoke(grantId))
  }

  /**
   * Block a stick and remove it from the relay.
   * @param stickId - stick device id.
   */
  @Remote
  async block(stickId: string): Promise<void> {
    this.requireOwner()
    await this.call(() => this.owner.blockStick(stickId))
  }

  private requireOwner(): void {
    if (this.ctx.invocation?.peer.principal.kind !== 'owner') {
      throw new RemoteError('stick-access/owner-required', 'Only an authenticated owner can manage USB sticks.', {})
    }
  }

  private async call<T>(fn: () => Promise<T> | T): Promise<T> {
    try {
      return await fn()
    } catch (error) {
      if (error instanceof RemoteError) throw error
      const message = error instanceof Error ? error.message : String(error)
      if (message === 'request is no longer current') {
        throw new RemoteError('stick-access/stale-request', message, {})
      }
      throw new RemoteError('stick-access/failed', message, {})
    }
  }

  /** The live config value; a settings write updates it in place. */
  private configuredRelayUrl(): string {
    const value = this.config.relayUrl
    return (typeof value === 'object' ? value.get() : value) ?? ''
  }

  private stickName(stickId: string): string {
    try {
      return this.owner.listSticks().find(stick => stick.deviceId === stickId)?.name ?? stickId
    } catch {
      return stickId
    }
  }

  private eventView(event: StickAccessEvent): StickAccessEventView {
    return toEventView(
      event,
      stickId => this.stickName(stickId),
      grantId => this.owner.grantPc(grantId),
      stickId => this.grantTarget(stickId),
    )
  }

  /** Safe call target state for one stick; never the credential, endpoint, or carrier. */
  private grantTarget(stickId: string): { readonly online: boolean; readonly name: string } | undefined {
    try {
      const target = this.owner.listCallTargets().find(entry => entry.deviceId === stickId)
      return target === undefined ? undefined : { online: target.online, name: target.name }
    } catch {
      return undefined
    }
  }
}

export default StickAccessService
