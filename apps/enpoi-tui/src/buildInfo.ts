/**
 * Build identity for the try-it launchers.
 *
 * The forwarded branch/commit/path make a stale binary obvious in the TUI
 * (`/version`, the footer corner) and in the launcher banner. Absent for an
 * ordinary packaged install, which has no worktree to name.
 *
 * @module dsh-tui/buildInfo
 */

export interface TuiBuildInfo {
  readonly branch: string
  readonly commit: string
  readonly path?: string
}

/** Environment the launchers set for the running TUI. */
export function tuiBuildInfo(env: NodeJS.ProcessEnv = process.env): TuiBuildInfo | undefined {
  const branch = env['DSH_TUI_BUILD_BRANCH']?.trim()
  const commit = env['DSH_TUI_BUILD_COMMIT']?.trim()
  if (branch === undefined || branch === '' || commit === undefined || commit === '') return undefined
  const path = env['DSH_TUI_BUILD_PATH']?.trim()
  return { branch, commit, ...(path === undefined || path === '' ? {} : { path }) }
}

/** Compact `branch commit` stamp, or undefined when not launched from a worktree. */
export function tuiBuildStamp(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const build = tuiBuildInfo(env)
  return build === undefined ? undefined : `${build.branch} ${build.commit}`
}
