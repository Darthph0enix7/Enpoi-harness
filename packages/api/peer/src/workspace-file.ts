/**
 * Bounded, symlink-refusing reads of a presented file from a session workspace.
 *
 * Every path component is checked with `lstatSync` (so parent-directory aliases
 * are rejected), the real path must remain inside the canonical workspace
 * before and after the read, and the leaf is opened with `O_NOFOLLOW`. Any
 * read-time replacement is reported as a non-secret reason and no bytes are
 * returned.
 *
 * @module @deepseek-ai/dsh-api-peer/workspace-file
 */

import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from 'node:fs'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'

/** Non-secret reason a workspace file could not be safely read. */
export type WorkspaceFileReason = 'not-regular' | 'symlink' | 'too-large' | 'changed'
  | 'read-failed' | 'outside-workspace' | 'workspace-unavailable'

/** Whether `child` is `parent` or lies beneath it lexically. */
export function withinPath(child: string, parent: string): boolean {
  const rel = relative(parent, child)
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
}

/**
 * Read one file only from the canonical `workspaceRoot`.
 * @param path - presented file path; must be absolute and under the workspace.
 * @param workspaceRoot - canonical session working directory.
 * @param maxBytes - maximum file size accepted.
 * @returns the exact bytes, or a non-secret refusal reason.
 */
export function readWorkspaceFile(
  path: string,
  workspaceRoot: string | undefined,
  maxBytes: number,
): { readonly bytes: Buffer } | { readonly reason: WorkspaceFileReason } {
  if (workspaceRoot === undefined || workspaceRoot === '') return { reason: 'workspace-unavailable' }
  if (!isAbsolute(path)) return { reason: 'outside-workspace' }
  let root: string
  try { root = realpathSync(workspaceRoot) } catch { return { reason: 'workspace-unavailable' } }
  const resolved = resolve(path)
  if (!withinPath(resolved, root)) return { reason: 'outside-workspace' }
  const rel = relative(root, resolved)
  const parts = rel.split(sep).filter(segment => segment !== '')
  let current = root
  for (const [index, segment] of parts.entries()) {
    current = join(current, segment)
    let component
    try { component = lstatSync(current) } catch { return { reason: 'read-failed' } }
    if (component.isSymbolicLink()) return { reason: 'symlink' }
    if (index < parts.length - 1 && !component.isDirectory()) return { reason: 'outside-workspace' }
  }
  let realBefore: string
  try { realBefore = realpathSync(resolved) } catch { return { reason: 'read-failed' } }
  if (!withinPath(realBefore, root)) return { reason: 'outside-workspace' }
  let stat
  try { stat = lstatSync(resolved) } catch { return { reason: 'read-failed' } }
  if (stat.isSymbolicLink()) return { reason: 'symlink' }
  if (!stat.isFile()) return { reason: 'not-regular' }
  if (stat.size > maxBytes) return { reason: 'too-large' }
  let fd: number
  try {
    fd = openSync(resolved, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    return { reason: code === 'ELOOP' ? 'symlink' : 'read-failed' }
  }
  try {
    const before = fstatSync(fd)
    if (!before.isFile()) return { reason: 'not-regular' }
    if (before.size > maxBytes) return { reason: 'too-large' }
    const buffer = Buffer.allocUnsafe(before.size)
    let offset = 0
    while (offset < buffer.byteLength) {
      const read = readSync(fd, buffer, offset, buffer.byteLength - offset, offset)
      if (read === 0) break
      offset += read
    }
    const after = fstatSync(fd)
    let realAfter: string
    try { realAfter = realpathSync(resolved) } catch { return { reason: 'changed' } }
    if (realAfter !== realBefore || !withinPath(realAfter, root)) return { reason: 'changed' }
    if (offset !== before.size || after.size !== before.size || after.mtimeMs !== before.mtimeMs
      || after.ino !== before.ino) return { reason: 'changed' }
    return { bytes: buffer.subarray(0, offset) }
  } catch {
    return { reason: 'read-failed' }
  } finally {
    closeSync(fd)
  }
}
