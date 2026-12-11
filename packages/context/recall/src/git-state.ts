/**
 * Git-state reconciliation for change hits (D3 §7.3). The renderer marks a
 * recorded commit `in HEAD ✓`, `reverted`, or `unknown`; reconciliation shells
 * out to the context-store's {@link reconcileCommits} against the session's
 * workspace root and caches the result per repository HEAD sha, so a search
 * repeats no git work while HEAD is unchanged.
 *
 * @module @deepseek-ai/dsh-context-recall/git-state
 */

import { execFile } from 'node:child_process'
import { reconcileCommits, type GitCommitState } from '@deepseek-ai/dsh-context-store'

/** Resolves the current HEAD for a repository, or undefined when it is not one. */
export type HeadReader = (repoPath: string) => Promise<string | undefined>

/** Reconciles a batch of shas against one repository. */
export type CommitReconciler = (
  repoPath: string,
  shas: readonly string[],
) => Promise<Array<{ sha: string; state: GitCommitState }>>

/** Injection seams for tests; production uses git + reconcileCommits. */
export interface GitStateCacheOptions {
  readonly head?: HeadReader
  readonly reconcile?: CommitReconciler
  readonly timeoutMs?: number
}

interface Entry {
  head: string
  states: Map<string, GitCommitState>
}

/** Read `git rev-parse HEAD` with a bounded timeout. */
async function readHead(repoPath: string, timeoutMs: number): Promise<string | undefined> {
  return await new Promise((resolve) => {
    execFile(
      'git',
      ['-C', repoPath, 'rev-parse', 'HEAD'],
      { timeout: timeoutMs, windowsHide: true, encoding: 'utf8' },
      (error, stdout) => {
        if (error !== null) {
          resolve(undefined)
          return
        }
        const head = stdout.trim()
        resolve(head.length > 0 ? head : undefined)
      },
    )
  })
}

/**
 * Per-repository, per-HEAD commit-state cache.
 */
export class GitStateCache {
  private readonly entries = new Map<string, Entry>()
  private readonly head: HeadReader
  private readonly reconcile: CommitReconciler

  /**
   * @param options - injectable head reader/reconciler and git timeout.
   */
  constructor(options: GitStateCacheOptions = {}) {
    const timeoutMs = options.timeoutMs ?? 15_000
    this.head = options.head ?? (repoPath => readHead(repoPath, timeoutMs))
    this.reconcile = options.reconcile ?? (async (repoPath, shas) => await reconcileCommits(repoPath, shas, { timeoutMs }))
  }

  /**
   * Reconcile the requested shas, reusing cached states while HEAD matches.
   * @param repoPath - workspace root of the session.
   * @param shas - recorded commit SHAs on the hits.
   * @returns state per sha (absent when the repo/commit cannot be resolved).
   */
  async states(repoPath: string, shas: readonly string[]): Promise<Map<string, GitCommitState>> {
    const wanted = [...new Set(shas.filter(sha => sha.length > 0))]
    const result = new Map<string, GitCommitState>()
    if (wanted.length === 0) return result
    const head = await this.head(repoPath)
    if (head === undefined) return result
    let entry = this.entries.get(repoPath)
    if (entry === undefined || entry.head !== head) {
      entry = { head, states: new Map() }
      this.entries.set(repoPath, entry)
    }
    const missing = wanted.filter(sha => !entry.states.has(sha))
    if (missing.length > 0) {
      try {
        for (const row of await this.reconcile(repoPath, missing)) entry.states.set(row.sha, row.state)
      } catch {
        // A failing git invocation leaves the sha unrendered; search still works.
      }
    }
    for (const sha of wanted) {
      const state = entry.states.get(sha)
      if (state !== undefined) result.set(sha, state)
    }
    return result
  }
}

/** Render the D3 label for one resolved state. */
export function gitStateLabel(state: GitCommitState | undefined): string | undefined {
  if (state === 'reachable') return 'in HEAD ✓'
  if (state === 'reverted') return 'reverted'
  if (state === 'unknown') return 'unknown'
  return undefined
}
