/**
 * Direct tool-call surface for tools in on-demand groups.
 *
 * A hub-driven `tool.call` (enpoi-jarvis) must be able to invoke a tool that
 * lives in an on-demand group (for example the `peer` family on the Jarvis
 * seat) without attaching that group to a model session. This module is the
 * process-global registry each preset mount publishes: given an Agent it
 * answers the names the seat's catalog allows directly (static + enabled
 * on-demand groups the seat policy permits), and it can lift the mount's
 * presentation restriction for the duration of one direct call, restoring it
 * afterwards. Nothing here widens what the model itself sees: the session's
 * `tools.restrict({ deny })` filter is only suspended inside `withDirect`.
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
  /**
   * Run one direct call with the mount's presentation restriction lifted for
   * the Agent, restoring it in a finally block.
   * @param agent - Agent the call executes as.
   * @param fn - the direct execution body.
   */
  withDirect<T>(agent: unknown, fn: () => Promise<T>): Promise<T>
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
