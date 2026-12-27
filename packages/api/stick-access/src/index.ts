/**
 * USB stick access approval: stick cards, owner invites, signed access grants,
 * machine-id hashing, comparison codes, and the owner/stick services.
 *
 * @module @deepseek-ai/dsh-api-stick-access
 */

import { join } from 'node:path'
import { Context, Service } from '@deepseek-ai/cordis'
import Schema from '@deepseek-ai/schemastery'
import { dshHomePath } from '@deepseek-ai/dsh-home-paths'
import { PairStore, defaultConnectionsDir, defaultIdentityPath } from '@deepseek-ai/dsh-api-peer'
import type { ConnectionsStatus } from '@deepseek-ai/dsh-connections-contract/types'
import { StickAccessOwner, type StickAccessEvent } from './owner.ts'

export * from './access-protocol.ts'
export * from './card.ts'
export * from './code.ts'
export * from './grant.ts'
export * from './machine-id.ts'
export * from './owner.ts'
export * from './stick.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** USB stick access approval service. */
    stickAccess: StickAccessService
  }
  interface Events {
    /**
     * Stick access state changed: a stick was registered or blocked, a request
     * arrived or ended, or a grant was approved, refused, revoked, or expired.
     * @param event - the change.
     * @mode emit
     */
    'stick-access/changed'(event: StickAccessEvent): void
    /**
     * The Connections status changed; the stick access service re-evaluates
     * whether the relay should run.
     * @param status - the current Connections status.
     * @mode emit
     */
    'connections/status-changed'(status: ConnectionsStatus): void
  }
}

/** Service config for the stick access plugin. */
export interface StickAccessConfig {
  /** Relay WebSocket URL; omitted keeps the relay stopped. */
  readonly relayUrl?: string
  /** Directory for sticks and grants; defaults to `$DSH_HOME/stick-access`. */
  readonly storeDir?: string
  /** Connections state directory; defaults to `$DSH_HOME/connections`. */
  readonly connectionsDir?: string
  /** Connections identity path; defaults to `$DSH_HOME/connections/identity.json`. */
  readonly identityPath?: string
  /** Pair entries directory; defaults to `<connectionsDir>/pairs`. */
  readonly pairsDir?: string
}

/** Validated config. */
export const Config = Schema.object({
  relayUrl: Schema.string(),
  storeDir: Schema.string(),
  connectionsDir: Schema.string(),
  identityPath: Schema.string(),
  pairsDir: Schema.string(),
})

/**
 * Host service exposing the owner-side stick access approval surface.
 */
export class StickAccessService extends Service {
  static Config = Config

  /** Owner-side approval service. */
  readonly owner: StickAccessOwner

  /**
   * @param ctx - owning Host context.
   * @param config - relay URL and state paths.
   */
  constructor(ctx: Context, config: StickAccessConfig = {}) {
    super(ctx, 'stickAccess')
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
      ...(config.relayUrl === undefined ? {} : { relayUrl: config.relayUrl }),
      remoteEnabled,
      emit: (event) => { ctx.emit('stick-access/changed', event) },
      log: (entry) => { ctx.logger.debug(`stick-access relay: ${entry.event}`) },
    })
    ctx.effect(() => () => { this.owner.stop() }, 'stick-access: owner')
    ctx.on('connections/status-changed', () => { this.owner.refresh() })
    ctx.inject(['connections'], () => { this.owner.refresh() })
    this.owner.start()
  }
}

export default StickAccessService
