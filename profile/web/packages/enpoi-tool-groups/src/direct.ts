/**
 * Direct tool-call surface for tools in on-demand groups.
 *
 * A hub-driven `tool.call` (enpoi-jarvis) must be able to invoke a tool that
 * lives in an on-demand group (for example the `peer` family on the Jarvis
 * seat) without attaching that group to a model session. This module is the
 * process-global registry each preset mount publishes: given an Agent it
 * answers the names the seat's catalog allows directly (static + enabled
 * on-demand groups the seat policy permits). Nothing here widens what the model
 * itself sees: the session's `tools.restrict({ deny })` filter stays installed,
 * and the direct call runs inside the tool registry's per-call admission token
 * (`tools.withToolAdmission`) so a concurrent model step never observes it.
 *
 * @module dsh-enpoi-tool-groups/direct
 */

/** One preset mount's direct-call handler. */
export interface ToolGroupsDirectHandler {
  /** Seat id this mount governs. */
  readonly seat: string
  /**
   * Names this seat's catalog allows for a direct tool call, or `undefined`
   * when the Agent is not governed by this mount.
   * @param agent - live Agent awaiting a direct call.
   */
  callable(agent: unknown): readonly string[] | undefined
}

/** Process-global registry: host root context → seat → handler. */
type DirectRegistry = WeakMap<object, Map<string, ToolGroupsDirectHandler>>

const REGISTRY_KEY = Symbol.for('dsh.enpoi.toolGroupsDirect')

/**
 * The registry for one Host root Context.
 * @param root - host root Context identity.
 * @returns the per-seat handler map (created on first use).
 */
export function directHandlers(root: object): Map<string, ToolGroupsDirectHandler> {
  const global = globalThis as Record<symbol, DirectRegistry | undefined>
  let registry = global[REGISTRY_KEY]
  if (registry === undefined) {
    registry = new WeakMap()
    global[REGISTRY_KEY] = registry
  }
  let seats = registry.get(root)
  if (seats === undefined) {
    seats = new Map()
    registry.set(root, seats)
  }
  return seats
}
