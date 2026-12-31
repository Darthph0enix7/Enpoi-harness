/**
 * Secret redaction for the recall index. The pattern logic matches
 * `enpoi-memory/src/secret-guard.ts` (the first eight credential shapes) and is
 * copied here because the profile package is not a workspace dependency of the
 * host tier. Redaction runs on the FTS text AND the embedding input before any
 * chunk reaches the store or the model.
 *
 * @module @deepseek-ai/dsh-context-recall/redact
 */

/** Key-like token shapes rejected before indexing. */
const SECRET_PATTERNS: readonly RegExp[] = [
  /\bsk-[A-Za-z0-9_-]{12,}/gu,
  /\bghp_[A-Za-z0-9]{16,}/gu,
  /\bgithub_pat_[A-Za-z0-9_]{16,}/gu,
  /\bAKIA[0-9A-Z]{16}\b/gu,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}/gu,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{5,}/gu,
  /\bBearer\s+\S{12,}/giu,
  /(?<=(?:api(?:_|-)?key|token|secret|password|passwd|authorization)"?\s*[=:]\s*"?)[^\s,;'"]{6,}/giu,
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY[A-Z0-9 ]*-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY[A-Z0-9 ]*-----|$)/gu,
]

/** Replacement marker written into indexed text. */
export const REDACTED = '[redacted]'

/**
 * Whether one text carries a credential-shaped token.
 * @param text - candidate text.
 * @returns true when any secret pattern matches.
 */
export function containsSecret(text: string): boolean {
  if (typeof text !== 'string' || text.length === 0) return false
  try {
    return SECRET_PATTERNS.some(pattern => pattern.test(text))
  } catch {
    return false
  }
}

/**
 * Replace every credential-shaped token with {@link REDACTED}. Deterministic
 * and pure; non-string input yields an empty string.
 * @param text - raw chunk text.
 * @returns redacted text safe to index and embed.
 */
export function redactSecrets(text: string): string {
  if (typeof text !== 'string' || text.length === 0) return ''
  let output = text
  for (const pattern of SECRET_PATTERNS) output = output.replace(pattern, REDACTED)
  return output
}
