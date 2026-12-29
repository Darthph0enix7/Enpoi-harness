/**
 * Classify a transport failure by whether the request provably never left this
 * machine. Only a failure that proves no bytes were sent may be retried on
 * another path for an effectful call; anything ambiguous is `result-unknown`.
 *
 * @module @deepseek-ai/dsh-api-peer/connections/transport-error
 */

/** Codes that exist only before a request can be sent. */
const ALWAYS_UNSENT_CODES: ReadonlySet<string> = new Set([
  'ECONNREFUSED',
  'ENOTFOUND',
  'EAI_AGAIN',
  'UND_ERR_CONNECT_TIMEOUT',
  'ERR_TLS_CERT_ALTNAME_INVALID',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'CERT_HAS_EXPIRED',
  'ERR_TLS_HANDSHAKE_TIMEOUT',
  'ERR_SSL_WRONG_VERSION_NUMBER',
  'ERR_SSL_TLSV1_ALERT_UNKNOWN_CA',
])

/**
 * Codes that can also occur on an established connection. They prove the
 * request never left only when the error names the connect phase.
 */
const PHASE_SENSITIVE_CODES: ReadonlySet<string> = new Set([
  'ETIMEDOUT',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'EPROTO',
])

/** Whether one leaf error proves the request never left this machine. */
function leafProvablyUnsent(record: { readonly code?: unknown; readonly syscall?: unknown }): boolean {
  if (typeof record.code !== 'string' || record.code === '') return false
  if (ALWAYS_UNSENT_CODES.has(record.code)) return true
  if (PHASE_SENSITIVE_CODES.has(record.code)) return record.syscall === 'connect'
  return false
}

/**
 * Prove one error node and every nested attempt it carries. An AggregateError
 * is provably unsent only when every nested attempt proves it; an unknown
 * nested code makes the whole failure ambiguous.
 */
function prove(error: unknown, seen: Set<unknown>): boolean {
  if (error === null || typeof error !== 'object' || seen.has(error)) return false
  seen.add(error)
  const record = error as {
    readonly code?: unknown
    readonly syscall?: unknown
    readonly cause?: unknown
    readonly errors?: unknown
  }
  let proved = false
  // The caller wraps a transport failure in peer/target-unreachable; that
  // wrapper code is not a system error and must not hide the cause.
  const wrapper = record.code === 'peer/target-unreachable' && record.cause !== undefined
  if (record.code !== undefined && !wrapper) {
    if (!leafProvablyUnsent(record)) return false
    proved = true
  }
  if (Array.isArray(record.errors)) {
    if (record.errors.length === 0) return false
    for (const nested of record.errors) {
      if (!prove(nested, seen)) return false
    }
    proved = true
  }
  if (record.cause !== undefined) {
    if (!prove(record.cause, seen)) return false
    proved = true
  }
  return proved
}

/**
 * Whether a transport failure proves the request never left this machine.
 * Reads the error code through the cause chain, including undici's
 * AggregateError. Every observed attempt must prove it; an ambiguous or
 * unknown code anywhere returns false.
 * @param error - thrown transport failure.
 * @returns true only when every observed attempt proves no bytes were sent.
 */
export function transportFailureNeverSent(error: unknown): boolean {
  return prove(error, new Set())
}
