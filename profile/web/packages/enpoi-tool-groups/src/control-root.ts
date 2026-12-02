/**
 * The Host root identity shared by the preset mounts that register per-seat
 * tool-group control handlers and the Host-plane `toolGroups` Remote service
 * that dispatches to them.
 *
 * @module dsh-enpoi-tool-groups/control-root
 */

import { Context } from '@deepseek-ai/cordis'

/**
 * Resolve the root Context object for the process-global control registry.
 * @param ctx - any Context in the Host tree.
 * @returns the root Context object.
 */
export function toolGroupControlRoot(ctx: Context): Context {
  return ((ctx as unknown as Record<symbol, Context | undefined>)[Context.root] ?? ctx) as Context
}
