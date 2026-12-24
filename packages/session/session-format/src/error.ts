/** Error raised when a durable Session artifact cannot be restored or migrated losslessly. */
export class SessionFormatError extends Error {
  override readonly name: string = 'SessionFormatError'
  /** Seq of the event the reader refused, when one event caused the refusal. */
  eventSeq?: number
}

/**
 * Record which event a validation failure belongs to, keeping an inner location.
 * @param error - failure raised while one event was checked.
 * @param seq - that event's seq.
 * @returns the same error value, ready to rethrow.
 */
export function atSessionFormatEvent(error: unknown, seq: number): unknown {
  if (error instanceof SessionFormatError) error.eventSeq ??= seq
  return error
}

/** A readable artifact whose released source policy has no supported migration. */
export class SessionFormatUnsupportedMigrationError extends SessionFormatError {
  override readonly name = 'SessionFormatUnsupportedMigrationError'
}
