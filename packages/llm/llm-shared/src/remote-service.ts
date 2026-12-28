/**
 * Owner-only Remote namespace for model sharing permissions.
 *
 * The browser names a grant, provider, model, and optional daily token limit.
 * The Host takes the stick and machine id from the stored grant, checks that
 * the grant is current and the model is offerable, and refuses to leave a
 * usable permission behind when the grant disappears while saving.
 *
 * @module @deepseek-ai/dsh-llm-shared/remote-service
 */

import type { Context } from '@deepseek-ai/cordis'
import { Remote, RemoteError, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import type { SignedGrant } from '@deepseek-ai/dsh-api-stick-access'
import type {} from '@deepseek-ai/dsh-api-stick-access'
import type { SharedModelBroker } from './owner.ts'
import { ModelPermissionStoreError } from './permissions.ts'
import type { ModelPermission, OfferableModel } from './protocol.ts'
import type {
  ModelPermissionView,
  OfferableModelView,
  SetModelPermissionRequest,
} from './remote-types.ts'
import { toOfferableModelView, toPermissionView } from './remote-view.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Owner-only Remote namespace for shared model permissions. */
    llmSharedRemote: SharedModelRemoteService
  }
}

/** Options for {@link SharedModelRemoteService}. */
export interface SharedModelRemoteServiceOptions {
  /** Clock; default `Date.now`. */
  readonly now?: () => number
}

function validateRequest(request: SetModelPermissionRequest): SetModelPermissionRequest {
  const candidate: unknown = request
  if (candidate === null || typeof candidate !== 'object') {
    throw new RemoteError('llm-shared/invalid-request', 'A model permission request is required.', {})
  }
  const { grantId, provider, model, dailyTokenLimit } = candidate as SetModelPermissionRequest
  if (typeof grantId !== 'string' || grantId.length === 0) {
    throw new RemoteError('llm-shared/invalid-request', 'A grant id is required.', {})
  }
  if (typeof provider !== 'string' || provider.length === 0) {
    throw new RemoteError('llm-shared/invalid-request', 'A provider is required.', {})
  }
  if (typeof model !== 'string' || model.length === 0) {
    throw new RemoteError('llm-shared/invalid-request', 'A model is required.', {})
  }
  if (dailyTokenLimit !== undefined && dailyTokenLimit !== null) {
    if (typeof dailyTokenLimit !== 'number' || !Number.isSafeInteger(dailyTokenLimit) || dailyTokenLimit <= 0) {
      throw new RemoteError('llm-shared/invalid-limit', 'The daily token limit must be a positive whole number.', {})
    }
  }
  return {
    grantId,
    provider,
    model,
    ...dailyTokenLimit === undefined ? {} : { dailyTokenLimit },
  }
}

/**
 * Host service exposing the owner-side model permission surface.
 */
export class SharedModelRemoteService extends TypertRemoteService {
  private readonly now: () => number

  /**
   * @param ctx - owning Host context.
   * @param broker - owner-side shared model broker.
   * @param options - clock override for tests.
   */
  constructor(
    ctx: Context,
    private readonly broker: SharedModelBroker,
    options: SharedModelRemoteServiceOptions = {},
  ) {
    super(ctx, 'llmSharedRemote', { namespace: 'llmShared' })
    this.now = options.now ?? Date.now
  }

  /**
   * List stored model permissions. Throws a typed error when the file is damaged.
   * @returns safe permission views.
   */
  @Remote
  listPermissions(): Promise<readonly ModelPermissionView[]> {
    try {
      this.requireOwner()
      return Promise.resolve(this.broker.listPermissions().map(toPermissionView))
    } catch (error) {
      return Promise.reject(this.mapError(error))
    }
  }

  /**
   * List models the owner device can permit for an approved PC.
   * @returns safe model views without provider configuration.
   */
  @Remote
  async listOfferableModels(): Promise<readonly OfferableModelView[]> {
    this.requireOwner()
    try {
      return (await this.broker.listOfferableModels()).map(toOfferableModelView)
    } catch (error) {
      throw this.mapError(error)
    }
  }

  /**
   * Permit one model for an approved PC.
   * @param request - grant, provider, model, and optional daily token limit.
   * @returns the stored permission view.
   */
  @Remote
  async setPermission(request: SetModelPermissionRequest): Promise<ModelPermissionView> {
    this.requireOwner()
    const input = validateRequest(request)
    const grant = this.requireGrant(input.grantId)
    await this.requireOfferable(input.provider, input.model)
    let permission: ModelPermission
    try {
      permission = await this.broker.setPermission({
        grantId: grant.grantId,
        stickId: grant.stickId,
        machineId: grant.machineId,
        provider: input.provider,
        model: input.model,
        dailyTokenLimit: input.dailyTokenLimit ?? null,
      })
    } catch (error) {
      throw this.mapError(error)
    }
    // The grant may have been revoked or expired while the permission was being saved.
    if (!this.grantStillValid(grant.grantId)) {
      try {
        await this.broker.removePermission(permission.id)
      } catch {
        // The broker withdraws the permission in memory before attempting the write.
      }
      throw new RemoteError('llm-shared/grant-not-found', 'This PC is no longer approved.', {})
    }
    return toPermissionView(permission)
  }

  /**
   * Remove one model permission.
   * @param id - permission id.
   * @returns true when a permission was removed.
   */
  @Remote
  async removePermission(id: string): Promise<boolean> {
    this.requireOwner()
    if (typeof id !== 'string' || id.length === 0) {
      throw new RemoteError('llm-shared/invalid-request', 'A permission id is required.', {})
    }
    try {
      return await this.broker.removePermission(id)
    } catch (error) {
      throw this.mapError(error)
    }
  }

  private requireOwner(): void {
    if (this.ctx.invocation?.peer.principal.kind !== 'owner') {
      throw new RemoteError('llm-shared/owner-required', 'Only an authenticated owner can manage shared models.', {})
    }
  }

  private requireGrant(grantId: string): SignedGrant {
    const grant = this.listGrants().find(entry => entry.grantId === grantId)
    if (grant === undefined || (grant.expiresAt !== null && grant.expiresAt <= this.now())) {
      throw new RemoteError('llm-shared/grant-not-found', 'This PC is no longer approved.', {})
    }
    return grant
  }

  private grantStillValid(grantId: string): boolean {
    try {
      const grant = this.listGrants().find(entry => entry.grantId === grantId)
      return grant !== undefined && (grant.expiresAt === null || grant.expiresAt > this.now())
    } catch {
      return false
    }
  }

  private listGrants(): readonly SignedGrant[] {
    const stickAccess = this.ctx.get('stickAccess')
    if (stickAccess === undefined) return []
    try {
      return stickAccess.owner.listGrants()
    } catch {
      throw new RemoteError('llm-shared/failed', 'The access grants could not be read.', {})
    }
  }

  private async requireOfferable(provider: string, model: string): Promise<void> {
    let offerable: readonly OfferableModel[]
    try {
      offerable = await this.broker.listOfferableModels(provider)
    } catch (error) {
      throw this.mapError(error)
    }
    if (!offerable.some(entry => entry.provider === provider && entry.model === model)) {
      throw new RemoteError('llm-shared/model-not-offerable', 'That model is not available to share.', {})
    }
  }

  private mapError(error: unknown): RemoteError {
    if (error instanceof RemoteError) return error as RemoteError
    if (error instanceof ModelPermissionStoreError) {
      return new RemoteError('llm-shared/permissions-damaged', 'The model permission file is damaged.', {})
    }
    const message = error instanceof Error ? error.message : String(error)
    if (message.includes('already permitted')) {
      return new RemoteError('llm-shared/failed', 'That model is already permitted through another provider.', {})
    }
    return new RemoteError('llm-shared/failed', 'The model permission action failed.', {})
  }
}
