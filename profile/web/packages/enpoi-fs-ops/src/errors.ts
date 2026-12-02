/**
 * Route-shaped failure shared by the fenced `/sidebar/fsops` HTTP handlers and
 * the `sidebarFiles` Remote mirror (reads and the optimistic write).
 *
 * @module dsh-enpoi-fs-ops/errors
 */

/** One API failure with its wire code and HTTP status. */
export class FsOpsError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status = 400,
  ) {
    super(message)
  }
}
