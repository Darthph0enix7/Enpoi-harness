/**
 * Canonical identifier helpers for tests. The hub's contract fixes the shapes:
 * `job_[0-7][0-9A-HJKMNP-TV-Z]{25}`, `req_[0-9A-Za-z]{8,64}`,
 * `ask_[0-9A-Za-z_-]{1,96}`.
 */
const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'

/** Deterministic 26-character Crockford suffix from any seed string. */
function suffix(seed: string): string {
  let hash = 0x811c9dc5
  let out = ''
  for (let index = 0; index < 26; index += 1) {
    const code = seed.charCodeAt(index % Math.max(1, seed.length))
    hash = Math.imul(hash ^ (code + index * 17), 0x01000193) >>> 0
    out += CROCKFORD[hash % 32]
  }
  return out
}

/** A valid hub job id derived from a readable seed. */
export function jid(seed: string | number): string {
  const value = String(seed)
  // First character must be 0-7.
  const head = CROCKFORD[((value.charCodeAt(0) || 0) % 8)]
  return `job_${head}${suffix(`job:${value}`).slice(1)}`
}

let counter = 0

/** A fresh valid request id. */
export function rid(seed?: string | number): string {
  counter += 1
  return `req_${String(seed ?? counter).padStart(8, '0')}${'x'.repeat(4)}`
}

/** A valid ask id. */
export function aid(seed: string | number): string {
  return `ask_${String(seed).replaceAll(/[^0-9A-Za-z_-]/gu, '-')}`
}
