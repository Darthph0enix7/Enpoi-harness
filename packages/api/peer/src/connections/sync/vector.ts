/**
 * Version-vector and canonical-hash helpers for selective sync.
 *
 * A vector `{deviceId: counter}` orders observations without a wall clock: an
 * entry that saw every counter another entry did is newer; neither dominates
 * means the two edits were concurrent and must not be merged silently.
 *
 * @module @deepseek-ai/dsh-api-peer/connections/sync/vector
 */

import { createHash } from 'node:crypto'
import type { VersionVector } from './types.ts'

/** Ordering of two version vectors. */
export type VectorOrder = 'equal' | 'before' | 'after' | 'concurrent'

/** Stable JSON serialization with sorted object keys, so hashes are deterministic. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(sortValue(value)) ?? 'null'
}

function sortValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(entry => sortValue(entry))
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const entry = (value as Record<string, unknown>)[key]
      if (entry !== undefined) out[key] = sortValue(entry)
    }
    return out
  }
  return value
}

/** SHA-256 hex of the canonical JSON value. */
export function hashValue(value: unknown): string {
  return createHash('sha256').update(canonicalJson(value)).digest('hex')
}

function counter(vector: VersionVector, device: string): number {
  return vector[device] ?? 0
}

/**
 * Compare two vectors.
 * @param left - first vector.
 * @param right - second vector.
 * @returns `before` when right strictly dominates, `after` when left does,
 *   `equal` when identical, and `concurrent` otherwise.
 */
export function compareVectors(left: VersionVector, right: VersionVector): VectorOrder {
  let leftGreater = false
  let rightGreater = false
  for (const device of new Set([...Object.keys(left), ...Object.keys(right)])) {
    const a = counter(left, device)
    const b = counter(right, device)
    if (a > b) leftGreater = true
    else if (b > a) rightGreater = true
    if (leftGreater && rightGreater) return 'concurrent'
  }
  if (!leftGreater && !rightGreater) return 'equal'
  return leftGreater ? 'after' : 'before'
}

/** Pointwise maximum of two vectors. */
export function mergeVectors(left: VersionVector, right: VersionVector): VersionVector {
  const out: Record<string, number> = { ...left }
  for (const [device, value] of Object.entries(right)) {
    if (value > (out[device] ?? 0)) out[device] = value
  }
  return out
}

/** Increment one device's counter. */
export function bumpVector(vector: VersionVector, device: string): VersionVector {
  return { ...vector, [device]: counter(vector, device) + 1 }
}

/** Whether an item id is a non-empty bounded string safe for a path segment. */
export function isSyncId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 512
}
