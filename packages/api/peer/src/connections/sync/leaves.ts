/**
 * Leaf-level three-way merge for settings-shaped values.
 *
 * Item-level last-writer-wins was the root of the "stale peer reverted a fresh
 * edit" class: a device that changed leaf `parameters.context.budget.rMin`
 * could be overwritten by another device's untouched copy of the same item
 * because the item (not the leaf) was compared. This module compares the
 * common-ancestor *value* with the local and incoming values and merges per
 * leaf:
 *
 * - a leaf only one side changed takes that side (an edit to `X` is never
 *   reverted by the other side's stale copy of `X`);
 * - a leaf both sides changed to the same value takes it once;
 * - a leaf both sides changed differently takes the later *real* edit time
 *   (`editedAt`), the greater device id breaking a tie — computed identically
 *   on both devices, so they converge without a conflict prompt;
 * - a key the peer never knew (absent from both its incoming value and the
 *   last value it published) is preserved untouched, so an older release can
 *   never delete a key it does not understand.
 *
 * Objects merge recursively; arrays and primitives are atomic leaves.
 *
 * @module @deepseek-ai/dsh-api-peer/connections/sync/leaves
 */

import type { SyncJson } from './types.ts'

/** Inputs that decide a same-leaf conflict deterministically on both sides. */
export interface LeafMergeContext {
  /** Epoch ms of this device's last real user edit, when known. */
  readonly localAt?: number
  /** Epoch ms of the peer's last real user edit, when it sent one. */
  readonly peerAt?: number
  readonly selfId: string
  readonly peerId: string
}

/** One merge result and what it did, for a bounded log line. */
export interface LeafMergeResult {
  readonly value: SyncJson
  /** Leaves where the local side won a genuine conflict. */
  readonly localWins: number
  /** Leaves where the incoming side won a genuine conflict or was the only change. */
  readonly incomingWins: number
}

type Record_ = { readonly [key: string]: SyncJson }

/** Marker for "the key is absent" — distinct from a JSON `null` value. */
const ABSENT = Symbol('absent')

function isRecord(value: unknown): value is Record_ {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function present(value: unknown): boolean {
  return value !== ABSENT && value !== undefined
}

function canonical(value: unknown): string {
  if (!present(value)) return '\u0000absent'
  return JSON.stringify(sort(value)) ?? 'null'
}

function sort(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sort)
  if (isRecord(value)) {
    const out: Record<string, unknown> = {}
    for (const key of Object.keys(value).sort()) {
      if (value[key] !== undefined) out[key] = sort(value[key])
    }
    return out
  }
  return value
}

/** Deep JSON equality, order-insensitive for object keys. */
export function jsonEqual(left: unknown, right: unknown): boolean {
  return canonical(left) === canonical(right)
}

function lookup(value: unknown, key: string): unknown {
  if (!isRecord(value)) return ABSENT
  return Object.hasOwn(value, key) ? value[key] : ABSENT
}

/**
 * Re-add leaves the peer cannot know about.
 *
 * A key that this device holds, that the incoming document omits, and that the
 * peer's *previous* document also omitted was never removed by that peer — it
 * is a key introduced after the peer's release (or a local-only addition). It
 * must survive the merge and the subsequent apply. A key the peer used to
 * publish and now omits is a real deletion and stays deleted.
 * @param local - this device's current value.
 * @param incoming - the value the peer just sent.
 * @param peerValue - the last value the peer published, when known.
 * @returns `incoming` with unknown leaves spliced back in.
 */
export function preserveUnknownLeaves(local: unknown, incoming: unknown, peerValue: unknown): SyncJson {
  if (!isRecord(local) || !isRecord(incoming)) return (incoming ?? null) as SyncJson
  const out: Record<string, SyncJson> = { ...incoming }
  for (const key of Object.keys(local)) {
    const localValue = local[key] as SyncJson
    if (Object.hasOwn(incoming, key)) {
      out[key] = preserveUnknownLeaves(localValue, incoming[key], isRecord(peerValue) ? peerValue[key] : undefined)
      continue
    }
    if (isRecord(peerValue) && Object.hasOwn(peerValue, key)) continue
    out[key] = localValue
  }
  return out
}

/** Choose the winning side for one atomic leaf changed on both sides. */
function incomingLeafWins(context: LeafMergeContext): boolean {
  const localAt = context.localAt
  const peerAt = context.peerAt
  if (localAt !== undefined && peerAt !== undefined && localAt !== peerAt) return peerAt > localAt
  if (localAt !== undefined && peerAt === undefined) return false
  if (localAt === undefined && peerAt !== undefined) return true
  return context.peerId > context.selfId
}

interface Stats {
  localWins: number
  incomingWins: number
}

function mergeValue(base: unknown, local: unknown, incoming: unknown, context: LeafMergeContext, stats: Stats): unknown {
  const localChanged = !jsonEqual(local, base)
  const incomingChanged = !jsonEqual(incoming, base)
  if (!localChanged && !incomingChanged) return base
  if (localChanged && !incomingChanged) return local
  if (!localChanged && incomingChanged) {
    stats.incomingWins += 1
    return incoming
  }
  if (jsonEqual(local, incoming)) return local
  if (isRecord(local) && isRecord(incoming)) {
    const out: Record<string, SyncJson> = {}
    const keys = new Set([...Object.keys(local), ...Object.keys(incoming), ...isRecord(base) ? Object.keys(base) : []])
    for (const key of keys) {
      const merged = mergeValue(lookup(base, key), lookup(local, key), lookup(incoming, key), context, stats)
      if (present(merged)) out[key] = merged as SyncJson
    }
    return out
  }
  if (incomingLeafWins(context)) {
    stats.incomingWins += 1
    return incoming
  }
  stats.localWins += 1
  return local
}

/**
 * Merge one item value per leaf.
 * @param base - the common-ancestor value (the last value both sides agreed on).
 * @param local - this device's current value.
 * @param incoming - the peer's value, already passed through {@link preserveUnknownLeaves}.
 * @param context - real edit times and device ids for deterministic tie-breaks.
 * @returns the merged value and per-side win counts.
 */
export function mergeLeaves(base: unknown, local: unknown, incoming: unknown, context: LeafMergeContext): LeafMergeResult {
  const stats: Stats = { localWins: 0, incomingWins: 0 }
  const merged = mergeValue(base, local, incoming, context, stats)
  return { value: (present(merged) ? merged : {}) as SyncJson, ...stats }
}
