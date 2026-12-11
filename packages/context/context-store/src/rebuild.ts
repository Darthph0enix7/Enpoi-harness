/**
 * Standalone rebuild entry point: open one project store and replay an event
 * stream into it (D3 §8 `dsh context rebuild`).
 * @module @deepseek-ai/dsh-context-store/rebuild
 */

import type { SessionEvent } from '@deepseek-ai/dsh-session'
import type { RebuildSignal } from './schema.ts'
import { openContextStore, type ContextStore, type RebuildStats } from './store.ts'

/** Inputs for {@link rebuildProjectFromEvents}. */
export interface RebuildProjectRequest {
  /** Harness home directory. */
  readonly dshHome: string
  /** Project to rebuild. */
  readonly projectId: string
  /** Session events, typically the project's related session logs. */
  readonly events: AsyncIterable<SessionEvent> | Iterable<SessionEvent>
  /** Storage cap. */
  readonly maxProjectBytes?: number
  /** Corruption callback, forwarded from the opener. */
  readonly onRebuild?: (signal: RebuildSignal) => void
}

/** Rebuild result; the caller owns the returned handle and must close it. */
export interface RebuildProjectResult {
  readonly store: ContextStore
  readonly stats: RebuildStats
}

/**
 * Open a project store and re-materialize all `context/*` rows.
 * @param request - home, project id and event stream.
 * @returns the open store plus materialized counts.
 */
export async function rebuildProjectFromEvents(request: RebuildProjectRequest): Promise<RebuildProjectResult> {
  const store = await openContextStore({
    dshHome: request.dshHome,
    projectId: request.projectId,
    ...request.maxProjectBytes === undefined ? {} : { maxProjectBytes: request.maxProjectBytes },
    ...request.onRebuild === undefined ? {} : { onRebuild: request.onRebuild },
  })
  const stats = await store.rebuildFromEvents(request.events)
  return { store, stats }
}
