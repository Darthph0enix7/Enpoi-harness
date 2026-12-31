/**
 * Shared models between a verified owner device and a USB stick.
 *
 * The root entry point is the owner broker plugin; the `./stick` entry point
 * is the stick provider plugin. This barrel also re-exports the wire protocol
 * and both sides' classes.
 *
 * @module @deepseek-ai/dsh-llm-shared
 */

import type { Context } from '@deepseek-ai/cordis'
import Schema from '@deepseek-ai/schemastery'
import { SharedModelBroker, type SharedModelBrokerConfig } from './owner.ts'
import { SharedModelRemoteService } from './remote-service.ts'

export * from './protocol.ts'
export * from './permissions.ts'
export * from './sharing.ts'
export * from './lease.ts'
export * from './remote-types.ts'
export * from './remote-view.ts'
export {
  SharedModelBroker,
  type ApprovedStreamHost,
  type SharedModelBrokerConfig,
  type SharedModelBrokerOptions,
  type SharedModelEvent,
} from './owner.ts'
export {
  SharedModelRemoteService,
  type SharedModelRemoteServiceOptions,
} from './remote-service.ts'
export { SharedModelStickRemoteService } from './stick-remote-service.ts'
export {
  SharedModelAdapter,
  SharedModelStick,
  type SharedModelAdapterOptions,
  type SharedModelStickEvent,
  type SharedModelStickOptions,
  type StickClientService,
} from './stick.ts'

/** Required services. */
export const inject = ['llm']

/** Validated owner broker config. */
export const Config = Schema.object({
  storePath: Schema.string(),
})

/**
 * Install the owner-side shared model broker.
 * @param ctx - owning Host context.
 * @param config - permission store path.
 */
export function apply(ctx: Context, config: SharedModelBrokerConfig = {}): void {
  const broker = new SharedModelBroker(ctx, config)
  new SharedModelRemoteService(ctx, broker)
}
