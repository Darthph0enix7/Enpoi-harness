/**
 * Git reconciliation for recorder change rows (D3 §5). A commit is
 * `reachable` while it is an ancestor of HEAD, `reverted` when another commit
 * message references it as reverted, and `unknown` once it is unreachable
 * (rebased away or reset). Uses the local `git` executable with a timeout.
 * @module @deepseek-ai/dsh-context-store/git
 */

import { execFile } from 'node:child_process'

/** Reconciled state of one recorded commit. */
export type GitCommitState = 'reachable' | 'reverted' | 'unknown'

/** Reconciliation options. */
export interface ReconcileOptions {
  /** Per-command timeout; defaults to 15 s. */
  readonly timeoutMs?: number
  /** Git executable; defaults to `git`. */
  readonly gitExecutable?: string
}

interface GitResult {
  readonly code: number
  readonly stdout: string
  readonly stderr: string
}

function runGit(repoPath: string, args: readonly string[], options: ReconcileOptions): Promise<GitResult> {
  return new Promise((resolve, reject) => {
    execFile(
      options.gitExecutable ?? 'git',
      ['-C', repoPath, ...args],
      {
        timeout: options.timeoutMs ?? 15_000,
        maxBuffer: 16 * 1024 * 1024,
        windowsHide: true,
        encoding: 'utf8',
      },
      (error, stdout, stderr) => {
        if (error !== null && (error as NodeJS.ErrnoException).code === 'ENOENT') {
          reject(new Error(`git executable not found: ${options.gitExecutable ?? 'git'}`))
          return
        }
        const code = error === null
          ? 0
          : typeof (error as { code?: unknown }).code === 'number'
            ? (error as { code: number }).code
            : 1
        resolve({ code, stdout, stderr })
      },
    )
  })
}

/**
 * Reconcile one recorded commit against a repository's current history.
 * @param repoPath - repository working tree or bare repository path.
 * @param sha - recorded commit SHA, short or full.
 * @param options - timeout and executable overrides.
 * @returns reachable, reverted or unknown.
 */
export async function reconcileCommit(
  repoPath: string,
  sha: string,
  options: ReconcileOptions = {},
): Promise<GitCommitState> {
  const exists = await runGit(repoPath, ['rev-parse', '--verify', '--quiet', `${sha}^{commit}`], options)
  if (exists.code !== 0) return 'unknown'
  const resolved = exists.stdout.trim()
  const revert = await runGit(
    repoPath,
    ['log', '--all', '--format=%H', '--fixed-strings', `--grep=This reverts commit ${resolved}`],
    options,
  )
  const reverters = revert.stdout.split('\n').map(line => line.trim()).filter(line => line.length > 0 && line !== resolved)
  if (revert.code === 0 && reverters.length > 0) return 'reverted'
  const ancestor = await runGit(repoPath, ['merge-base', '--is-ancestor', resolved, 'HEAD'], options)
  if (ancestor.code === 0) return 'reachable'
  return 'unknown'
}

/**
 * Reconcile several commits against one repository.
 * @param repoPath - repository path.
 * @param shas - recorded commit SHAs.
 * @param options - timeout and executable overrides.
 * @returns state per input SHA, in input order.
 */
export async function reconcileCommits(
  repoPath: string,
  shas: readonly string[],
  options: ReconcileOptions = {},
): Promise<Array<{ sha: string; state: GitCommitState }>> {
  const out: Array<{ sha: string; state: GitCommitState }> = []
  for (const sha of shas) out.push({ sha, state: await reconcileCommit(repoPath, sha, options) })
  return out
}
