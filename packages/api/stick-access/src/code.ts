/**
 * Short comparison code shown on both sides of an access request.
 *
 * Both sides derive it from the link id and the machine id with a domain
 * prefix; it is never sent over the wire. A new link gives a new code. The
 * alphabet omits look-alike characters (I, O, 0, 1).
 *
 * @module @deepseek-ai/dsh-api-stick-access/code
 */

import { createHash } from 'node:crypto'
import { getLinkId, type SecureLink } from '@deepseek-ai/dsh-api-relay/link'

/** Domain prefix mixed into the comparison code. */
export const CODE_DOMAIN = 'enpoi-stick-code:v1:'

/** Alphabet without look-alike characters. */
export const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'

/** Number of characters per group. */
export const CODE_GROUP_LENGTH = 4

/**
 * Derive the comparison code from a link id and machine id.
 * @param linkId - link id hex from `getLinkId`.
 * @param machineId - hashed machine id, or null when unavailable.
 * @returns two groups of four characters separated by a hyphen.
 */
export function deriveComparisonCode(linkId: string, machineId: string | null): string {
  const digest = createHash('sha256')
    .update(`${CODE_DOMAIN}${linkId}:${machineId ?? 'none'}`, 'utf8')
    .digest()
  let code = ''
  for (let index = 0; index < CODE_GROUP_LENGTH * 2; index += 1) {
    if (index === CODE_GROUP_LENGTH) code += '-'
    const byte = digest[index] ?? 0
    code += CODE_ALPHABET[byte % CODE_ALPHABET.length] ?? 'A'
  }
  return code
}

/**
 * Derive the comparison code for an established link.
 * @param link - established encrypted link.
 * @param machineId - hashed machine id, or null when unavailable.
 * @returns the comparison code.
 * @throws when the link does not expose a link id.
 */
export function comparisonCodeForLink(link: SecureLink, machineId: string | null): string {
  const linkId = getLinkId(link)
  if (linkId === undefined) throw new Error('link does not expose a link id')
  return deriveComparisonCode(linkId, machineId)
}
