/**
 * Scoped Context v2 engine registration (`ctx.contextScopes`).
 *
 * A plugin registers an engine choice for sessions matching its own predicate.
 * The deployment `context.engine` remains the fallback. Rows are data, matched
 * per session at read time, and removed with the caller's effect.
 *
 * @module @deepseek-ai/dsh-compaction-basic/context-scopes
 */

import type { Context } from '@deepseek-ai/cordis'
import type { Session } from '@deepseek-ai/dsh-session'
import { resolveScopedEngine, type ContextEngineMode } from '@deepseek-ai/dsh-context-engine'

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Scoped engine choices; absent until `compaction-basic` loads. */
    contextScopes?: ContextScopeRegistry
  }
}

/** Read-only session projection a scope matches on. */
export interface ContextScopeSession {
  readonly id: string
  readonly cwd?: string
  readonly workspace?: string
  readonly preset?: string | null
  readonly tags: readonly string[]
  readonly origin?: string
}

/** One plugin-registered engine scope. */
export interface ContextEngineScope {
  readonly id: string
  readonly engine: ContextEngineMode
  readonly priority?: number
  match(session: ContextScopeSession): boolean
}

/** Structured workspace lookup, kept structural to avoid a package cycle. */
interface WorkspaceLookup {
  list(): readonly {
    readonly id: unknown
    readonly path: string
    readonly tags?: readonly string[]
    readonly sessionIds?: readonly unknown[]
  }[]
}

/** Structured preset lookup. */
interface PresetLookup {
  presetForSession?(session: Session): string | null
}

/** Scoped engine registry consumed by {@link contextV2Enabled}. */
export class ContextScopeRegistry {
  private readonly scopes: ContextEngineScope[] = []

  constructor(private readonly ctx: Context) {}

  /**
   * Contribute one engine scope for the caller's lifetime.
   * `ctx.effect(() => ctx.contextScopes.register(spec))` owns disposal.
   * @param scope - the scope predicate and engine.
   * @returns an idempotent disposer.
   */
  register(scope: ContextEngineScope): () => void {
    if (scope.id.trim() === '') throw new TypeError('context engine scope id must not be empty')
    this.scopes.push(scope)
    let disposed = false
    return () => {
      if (disposed) return
      disposed = true
      const index = this.scopes.indexOf(scope)
      if (index >= 0) this.scopes.splice(index, 1)
    }
  }

  /**
   * The scoped engine for one session, or `undefined` when no registered scope matches.
   * @param session - the live session.
   * @returns the matched engine.
   */
  engineFor(session: Session): ContextEngineMode | undefined {
    const view = this.scopeOf(session)
    const rows = this.scopes.filter((scope) => {
      try {
        return scope.match(view)
      } catch (error) {
        this.ctx.logger.warn(`context engine scope ${scope.id} match failed: ${String(error)}`)
        return false
      }
    })
    const first = rows[0]
    return first === undefined ? undefined : resolveScopedEngine(first.engine, rows)
  }

  private scopeOf(session: Session): ContextScopeSession {
    const header = session.header as {
      readonly cwd?: unknown
      readonly origin?: unknown
      readonly agentPreset?: unknown
    }
    let workspace: string | undefined
    let tags: readonly string[] = []
    try {
      const match = (this.ctx.get('workspaceRegistry') as WorkspaceLookup | undefined)?.list().find(entry =>
        (entry.sessionIds ?? []).some(id => String(id) === String(session.id))
        || entry.path === header.cwd)
      if (match !== undefined) {
        workspace = String(match.id)
        tags = match.tags ?? []
      }
    } catch {
      // A workspace read is best-effort; a fault must not change the engine.
    }
    const presets = this.ctx.get('agentPresets') as PresetLookup | undefined
    let preset: string | null | undefined
    try {
      preset = presets?.presetForSession?.(session)
    } catch {
      preset = undefined
    }
    return {
      id: String(session.id),
      ...typeof header.cwd === 'string' ? { cwd: header.cwd } : {},
      ...workspace === undefined ? {} : { workspace },
      ...preset === undefined ? {} : { preset },
      tags,
      ...typeof header.origin === 'string' ? { origin: header.origin } : {},
    }
  }
}
