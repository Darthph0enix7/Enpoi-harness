/**
 * Pure scoped Context v2 engine resolver (D14).
 *
 * A worker plugin may flip the engine for sessions matching a workspace,
 * preset, or tag while the deployment default stays legacy. This module is
 * pure; the registration service lives with the compaction consumer.
 *
 * @module @deepseek-ai/dsh-context-engine/scopes
 */

import type { ContextEngineMode } from './settings.ts'

/** One matched scope row, already filtered by the caller. */
export interface ContextEngineScopeRow {
  readonly engine: ContextEngineMode
  readonly priority?: number
}

/**
 * Resolve the engine for one session: the highest-priority matched row, else
 * the deployment default. A tie keeps the later row in caller order.
 * @param globalEngine - the deployment `context.engine` value.
 * @param rows - matched scope rows in registration order.
 * @returns the effective engine for this session.
 */
export function resolveScopedEngine(
  globalEngine: ContextEngineMode,
  rows: readonly ContextEngineScopeRow[],
): ContextEngineMode {
  let best: ContextEngineScopeRow | undefined
  for (const row of rows) {
    if (best === undefined || (row.priority ?? 0) >= (best.priority ?? 0)) best = row
  }
  return best?.engine ?? globalEngine
}
