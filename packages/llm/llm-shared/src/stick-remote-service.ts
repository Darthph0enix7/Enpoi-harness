/**
 * Stick-only Remote namespace for sharing with the owner device.
 *
 * The stick page and the terminal UI use these methods to read the sharing
 * state, sign in with the sharing password, and end the lease. The password
 * travels only inside the encrypted link and is never stored or logged.
 *
 * @module @deepseek-ai/dsh-llm-shared/stick-remote-service
 */

import type { Context } from '@deepseek-ai/cordis'
import { Remote, RemoteError, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import type { SharedModelStick } from './stick.ts'
import type { SharingStickStateView } from './remote-types.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Stick-only Remote namespace for sharing with the owner device. */
    llmSharedStick: SharedModelStickRemoteService
  }
}

/**
 * Host service exposing the stick-side sharing surface.
 */
export class SharedModelStickRemoteService extends TypertRemoteService {
  /**
   * @param ctx - owning Host context.
   * @param stick - stick-side shared model provider.
   */
  constructor(ctx: Context, private readonly stick: SharedModelStick) {
    super(ctx, 'llmSharedStick', { namespace: 'llmSharedStick' })
  }

  /**
   * Read the current sharing state.
   * @returns the safe stick-side sharing state.
   */
  @Remote
  async state(): Promise<SharingStickStateView> {
    this.requireOwner()
    return await Promise.resolve(this.stick.sharingState)
  }

  /**
   * Read the sharing state from the owner device.
   * @returns the new safe stick-side sharing state.
   */
  @Remote
  async refresh(): Promise<SharingStickStateView> {
    this.requireOwner()
    return await this.stick.refreshSharing()
  }

  /**
   * Sign in with the sharing password.
   * @param password - sharing password.
   * @returns the new safe stick-side sharing state.
   */
  @Remote
  async signIn(password: string): Promise<SharingStickStateView> {
    this.requireOwner()
    if (typeof password !== 'string' || password.length === 0) {
      throw new RemoteError('llm-shared-stick/invalid-request', 'A sharing password is required.', {})
    }
    return await this.stick.signIn(password)
  }

  /**
   * End the active sharing lease from the stick page or terminal UI.
   * @returns the new safe stick-side sharing state.
   */
  @Remote
  async endSharingLease(): Promise<SharingStickStateView> {
    this.requireOwner()
    this.stick.endLease('ended')
    return await Promise.resolve(this.stick.sharingState)
  }

  /**
   * End the sharing lease synchronously for the launcher's finish and removal
   * path. Safe without a link.
   * @param reason - why the lease ended.
   */
  endLease(reason: string): void {
    this.stick.endLease(reason)
  }

  /**
   * Report whether an agent turn is running on the stick.
   * @param running - true while an agent turn is running.
   */
  setTaskRunning(running: boolean): void {
    this.stick.setTaskRunning(running)
  }

  private requireOwner(): void {
    if (this.ctx.invocation?.peer.principal.kind !== 'owner') {
      throw new RemoteError('llm-shared-stick/owner-required', 'Only an authenticated owner can manage sharing on this stick.', {})
    }
  }
}
