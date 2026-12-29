/**
 * Classify a transport failure by whether the request provably never left this
 * machine. Only a failure that proves no bytes were sent may be retried on
 * another path for an effectful call; anything ambiguous is `result-unknown`.
 *
 * @module @deepseek-ai/dsh-api-peer/connections/transport-error
 */

/** Error codes that prove the connection was never established. */
const NEVER_SENT_CODES: ReadonlySet<string> = new Set([
  'ECONNREFUSED',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'ENOTFOUND',
  'EAI_AGAIN',
  'ETIMEDOUT',
  'UND_ERR_CONNECT_TIMEOUT',
  'ERR_TLS_CERT_ALTNAME_INVALID',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'CERT_HAS_EXPIRED',
  'ERR_TLS_HANDSHAKE_TIMEOUT',
  'ERR_SSL_WRONG_VERSION_NUMBER',
  'ERR_SSL_TLSV1_ALERT_UNKNOWN_CA',
  'EPROTO',
])

/** Error codes that leave it unclear whether bytes reached the peer. */
const AMBIGUOUS_CODES: ReadonlySet<string> = new Set([
  'ECONNRESET',
  'EPIPE',
  'UND_ERR_SOCKET',
  'UND_ERR_CLOSED',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
  'UND_ERR_ABORTED',
  'ABORT_ERR',
  'ERR_STREAM_PREMATURE_CLOSE',
])

/** Collect every error code reachable through `cause` and AggregateError. */
function collectCodes(error: unknown, seen: Set<unknown>, out: string[]): void {
  if (error === null || typeof error !== 'object' || seen.has(error)) return
  seen.add(error)
  const record = error as { readonly code?: unknown; readonly cause?: unknown; readonly errors?: unknown }
  if (typeof record.code === 'string' && record.code !== '') out.push(record.code)
  if (record.cause !== undefined) collectCodes(record.cause, seen, out)
  if (Array.isArray(record.errors)) {
    for (const nested of record.errors) collectCodes(nested, seen, out)
  }
}

/**
 * Whether a transport failure proves the request never left this machine.
 * Reads the error code through the cause chain, including undici's
 * AggregateError. An ambiguous code anywhere in the chain returns false.
 * @param error - thrown transport failure.
 * @returns true only when every observed code proves no bytes were sent.
 */
export function transportFailureNeverSent(error: unknown): boolean {
  const codes: string[] = []
  collectCodes(error, new Set(), codes)
  if (codes.length === 0) return false
  if (codes.some(code => AMBIGUOUS_CODES.has(code))) return false
  return codes.some(code => NEVER_SENT_CODES.has(code))
}
