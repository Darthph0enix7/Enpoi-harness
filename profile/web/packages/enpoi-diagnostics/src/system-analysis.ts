/**
 * `systemAnalysis` — the owner Typert Remote namespace over the first-run
 * system-analysis singleton.
 *
 * The browser drives that run over the private `/system-analysis/*` routes.
 * An outside owner client (the Enpoi TUI `/setup` screen) cannot use those
 * routes, so this service forwards the SAME runner the routes use: one
 * singleton, one scratch workspace, one stored profile, one decision. The
 * runner is published as the `firstRunAnalysis` Host service by
 * `packages/host/first-run/src/analysis.ts`; when that plugin is not mounted
 * (a profile overlay disables it) every method answers
 * `system-analysis/unavailable` and the client renders "not available here"
 * instead of a stuck failure.
 *
 * Owner-only by construction: a Typert Remote is reachable by the owner and by
 * a Peer only through an explicit `RemoteAccess` grant.
 *
 * @module dsh-enpoi-diagnostics/system-analysis
 */

import type { Context } from '@deepseek-ai/cordis'
import { Remote, RemoteError, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'

declare module '@deepseek-ai/dsh-typert-protocol' {
  interface RemoteErrorDetailsMap {
    /** The first-run analysis plugin is not mounted on this Host. */
    'system-analysis/unavailable': { readonly reason: string }
  }
}

/** One analysis run as the browser routes report it. */
export interface SystemAnalysisJobView {
  state: 'idle' | 'running' | 'succeeded' | 'failed'
  stage: string
  stageIndex: number
  stageCount: number
  pct: number
  startedAt?: number
  finishedAt?: number
  error?: string
  contextPath?: string
  hasProfile: boolean
  decision: 'seen' | 'accepted' | 'rejected' | null
}

/** The stored-document read. */
export interface SystemAnalysisContextValue {
  /** The profile document, or null before a successful run. */
  readonly text: string | null
}

/** The subset of the Host runner this Remote forwards. */
interface AnalysisRunnerFace {
  status: () => SystemAnalysisJobView
  start: () => SystemAnalysisJobView
  context: () => string | null
  accept: () => SystemAnalysisJobView
  reject: () => SystemAnalysisJobView
  seen: () => SystemAnalysisJobView
}

/** Wire namespace this service owns. */
export const SYSTEM_ANALYSIS_NAMESPACE = 'systemAnalysis'

/** Remote owner of `ctx.remote.systemAnalysis`. */
export class SystemAnalysisService extends TypertRemoteService {
  /** The runner is read from the Host context on every call, never captured. */
  static inject: string[] = []

  /**
   * @param ctx - owning Host context (the Service and Gateway bindings are installed by the base).
   */
  constructor(ctx: Context) {
    super(ctx, SYSTEM_ANALYSIS_NAMESPACE)
  }

  /**
   * The live runner, or a typed refusal when the plugin is not mounted.
   * @returns the runner published by `first-run-analysis`.
   * @throws RemoteError `system-analysis/unavailable` when nothing published it.
   */
  private runner(): AnalysisRunnerFace {
    const runner = this.ctx.get('firstRunAnalysis') as AnalysisRunnerFace | undefined
    if (runner === undefined) {
      throw new RemoteError(
        'system-analysis/unavailable',
        'the first-run analysis plugin is not mounted on this Host',
        { reason: 'not-mounted' },
      )
    }
    return runner
  }

  /**
   * The current run view without changing it.
   * @returns the job view (idle when no run was ever started).
   */
  @Remote('status')
  status(): SystemAnalysisJobView {
    return this.runner().status()
  }

  /**
   * Start the singleton investigation (or return the live/settled view).
   * @returns the job view immediately after the request.
   */
  @Remote('start')
  start(): SystemAnalysisJobView {
    return this.runner().start()
  }

  /**
   * Read the stored profile document.
   * @returns the document text, or null before a successful run.
   */
  @Remote('context')
  context(): SystemAnalysisContextValue {
    return { text: this.runner().context() }
  }

  /**
   * Keep the stored document and record the acceptance.
   * @returns the settled job view.
   */
  @Remote('accept')
  accept(): SystemAnalysisJobView {
    return this.runner().accept()
  }

  /**
   * Remove the stored document and record the rejection.
   * @returns the settled job view.
   */
  @Remote('reject')
  reject(): SystemAnalysisJobView {
    return this.runner().reject()
  }

  /**
   * Record the one-time `seen` marker for an undecided stored profile.
   * @returns the settled job view.
   */
  @Remote('seen')
  seen(): SystemAnalysisJobView {
    return this.runner().seen()
  }
}
