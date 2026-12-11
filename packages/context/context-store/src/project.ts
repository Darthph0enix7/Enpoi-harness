/**
 * Project identity for the context store. A session's project is its
 * workspace-registry id; sessions without a workspace use the per-session
 * pseudo-project `session-<id>` (D3 §8).
 * @module @deepseek-ai/dsh-context-store/project
 */

import type { ContextStore } from './store.ts'

/** A project store id: a workspace registry id or `session-<sessionId>`. */
export type ProjectId = string

/** Raised when a project id cannot be mapped to a safe directory name. */
export class InvalidProjectIdError extends Error {
  /** @param id - the offending project id. */
  constructor(id: string) {
    super(`invalid context project id: ${JSON.stringify(id)}`)
    this.name = 'InvalidProjectIdError'
  }
}

/** Validate a project id for use as one path segment. */
export function assertValidProjectId(id: string): void {
  if (id.length === 0 || id === '.' || id === '..' || /[/\\\0]/u.test(id)) throw new InvalidProjectIdError(id)
}

/** The pseudo-project used before a session is attached to a workspace. */
export function sessionProjectId(sessionId: string): ProjectId {
  return `session-${sessionId}`
}

/**
 * Resolve the project store id for one session.
 * @param workspaceId - the workspace registry id, when the session has one.
 * @param sessionId - the session id.
 * @returns the workspace id, or the `session-<id>` pseudo-project.
 */
export function resolveProjectId(workspaceId: string | undefined, sessionId: string): ProjectId {
  const id = workspaceId === undefined || workspaceId.length === 0 ? sessionProjectId(sessionId) : workspaceId
  assertValidProjectId(id)
  return id
}

/**
 * Move every row of one session from its pseudo-project to a newly attached
 * workspace project. Called when a session later gains a workspace.
 * @param source - open store holding the pseudo-project rows.
 * @param target - open store for the workspace project.
 * @param sessionId - session to migrate.
 * @returns number of moved ledger entries.
 */
export async function migrateSessionProject(
  source: ContextStore,
  target: ContextStore,
  sessionId: string,
): Promise<number> {
  if (source === target || source.projectId === target.projectId) return 0
  const moved = await source.copySessionTo(target, sessionId)
  await source.deleteSession(sessionId)
  return moved
}
