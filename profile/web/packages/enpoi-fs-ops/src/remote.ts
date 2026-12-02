/**
 * Owner-scoped `sidebarFiles` Host Remote namespace over the same fenced
 * `/sidebar/fsops` handlers the Web editor uses, so an outside owner client
 * (TUI, Jarvis worker) can browse and edit a Session workspace without a
 * private HTTP route. `tree`/`read`/`stat` are read-only; `write` is the one
 * mutation and reuses the Web editor's exact `fs.write` route (atomic
 * optimistic save, expected-sha conflict, force overwrite with a
 * content-addressed backup). It never bypasses the workspace containment or
 * the route's own guards.
 *
 * @module dsh-enpoi-fs-ops/remote
 */

import type { Context } from '@deepseek-ai/cordis'
import { Remote, RemoteError, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import { FsOpsError } from './errors.js'

declare module '@deepseek-ai/dsh-typert-protocol' {
  interface RemoteErrorDetailsMap {
    /** The addressed workspace path does not exist. */
    'fs/not-found': { readonly reason: string }
    /** The path resolves outside the Session workspace. */
    'fs/forbidden': { readonly reason: string }
    /** The path conflicts with an existing entry. */
    'fs/conflict': { readonly reason: string }
  }
}

/** One workspace directory listing request. */
export interface SidebarTreeRequest {
  readonly sessionId: string
  /** Directory to list; relative paths resolve from the Session cwd. Defaults to the cwd. */
  readonly path?: string
  /** Client-supplied cwd fallback while the Session has not hydrated yet. */
  readonly cwd?: string
}

/** One directory entry as the explorer tree renders it. */
export interface SidebarTreeEntry {
  readonly name: string
  readonly type: 'file' | 'directory' | 'other'
}

/** One bounded workspace directory listing. */
export interface SidebarTreeValue {
  readonly path: string
  readonly entries: readonly SidebarTreeEntry[]
  readonly truncated: boolean
}

/** One text read request. */
export interface SidebarReadRequest {
  readonly sessionId: string
  /** File path relative to the Session cwd or absolute. */
  readonly path: string
  readonly cwd?: string
}

/** One UTF-8 text read with the digest and metadata the editor change-watch uses. */
export interface SidebarReadValue {
  readonly content: string
  readonly sha256: string
  readonly mtimeMs: number
  readonly size: number
  readonly truncated: boolean
}

/** One file metadata request. */
export interface SidebarStatRequest {
  readonly sessionId: string
  readonly path: string
  readonly cwd?: string
}

/** One file metadata result. */
export interface SidebarStatValue {
  readonly ok: true
  readonly path: string
  readonly mtimeMs: number
  readonly size: number
  readonly isDir: boolean
}

/** One optimistic text write request (`fs.write`). */
export interface SidebarWriteRequest {
  readonly sessionId: string
  /** File path relative to the Session cwd or absolute. */
  readonly path: string
  /** The full replacement UTF-8 text. */
  readonly content: string
  /** Digest the on-disk file must still match; `null` makes the write create-only. */
  readonly expectedSha?: string | null
  /** Skip the digest check and overwrite whatever is on disk (bytes are backed up). */
  readonly force?: boolean
  /** Client-supplied cwd fallback while the Session has not hydrated yet. */
  readonly cwd?: string
}

/** One successful write acknowledgement. */
export interface SidebarWriteValue {
  readonly sha256: string
  readonly mtimeMs: number
  readonly size: number
  /** Content-addressed backup path of the replaced file, or null for a create. */
  readonly backup: string | null
}

/** Dispatch into one method of the `/sidebar/fsops` handler table. */
export type SidebarFsDispatch = (method: string, payload: unknown) => Promise<unknown>

/** Remote owner of `ctx.remote.sidebarFiles`. */
export class SidebarFilesService extends TypertRemoteService {
  /**
   * @param ctx - owning Host Context.
   * @param dispatch - the live `/sidebar/fsops` handler table bound to this plugin instance.
   */
  constructor(ctx: Context, private readonly dispatch: SidebarFsDispatch) {
    super(ctx, 'sidebarFilesRemote', { namespace: 'sidebarFiles' })
  }

  /**
   * List one Session-workspace directory, confined to that workspace root.
   * @param request - Session, optional directory, and optional cwd fallback.
   * @returns the direct children and whether the listing was cut.
   */
  @Remote('tree')
  tree(request: SidebarTreeRequest): Promise<SidebarTreeValue> {
    return this.run<SidebarTreeValue>('fs.tree', request)
  }

  /**
   * Read one UTF-8 text file in the Session workspace (up to the route's cap;
   * the digest always covers the complete file).
   * @param request - Session and file path.
   * @returns the text, digest, mtime, and size.
   */
  @Remote('read')
  read(request: SidebarReadRequest): Promise<SidebarReadValue> {
    return this.run<SidebarReadValue>('fs.read', request)
  }

  /**
   * Read one path's metadata for the external-change watcher.
   * @param request - Session and file path.
   * @returns mtime, size, and directory flag.
   */
  @Remote('stat')
  stat(request: SidebarStatRequest): Promise<SidebarStatValue> {
    return this.run<SidebarStatValue>('fs.stat', request)
  }

  /**
   * Save one UTF-8 text file in the Session workspace with the Web editor's
   * exact optimistic contract.
   *
   * @param request - Session, path, replacement text, and the optimistic fence.
   * @returns the new digest, mtime, size, and the pre-overwrite backup path.
   * @throws RemoteError `fs/forbidden` outside the workspace, `fs/conflict` when
   *   `expectedSha` no longer matches, and `gateway/bad-request` for an invalid
   *   payload (mirroring the `/sidebar/fsops` route's status codes).
   */
  @Remote('write')
  write(request: SidebarWriteRequest): Promise<SidebarWriteValue> {
    return this.run<SidebarWriteValue>('fs.write', request)
  }

  private async run<T>(method: string, payload: unknown): Promise<T> {
    try {
      return await this.dispatch(method, payload) as T
    } catch (error) {
      if (!(error instanceof FsOpsError)) throw error
      if (error.status === 404) throw new RemoteError('fs/not-found', error.message, { reason: error.code })
      if (error.status === 403) throw new RemoteError('fs/forbidden', error.message, { reason: error.code })
      if (error.status === 409) throw new RemoteError('fs/conflict', error.message, { reason: error.code })
      throw new RemoteError('gateway/bad-request', error.message, {})
    }
  }
}

/**
 * Mount the `sidebarFiles` namespace once for this plugin instance.
 * @param ctx - owning Host Context.
 * @param dispatch - handler table dispatcher.
 */
export function mountSidebarFilesRemote(ctx: Context, dispatch: SidebarFsDispatch): void {
  if (ctx.get('typert') === undefined) return
  ctx.plugin(SidebarFilesService, dispatch)
}
