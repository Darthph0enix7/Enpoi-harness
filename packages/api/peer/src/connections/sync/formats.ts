/**
 * Version-compatibility foundation for device-to-device sync.
 *
 * Three independent numbers describe compatibility, never the release string:
 *
 * - `wire` / `minWire`: the peer request protocol. This is a single integer for
 *   the transport envelope, not the packaging version.
 * - per-category `v` / `min`: the value format for one sync category. `v` is
 *   what this build writes; `min` is the oldest it can still decode.
 * - the release string (for display only).
 *
 * ## Bumping a category
 *
 * 1. Increment that category's `v` here and teach {@link SYNC_CODECS} to
 *    `encode` down to every still-supported target version.
 * 2. Raise `min` only when old wire values are genuinely undecodable. Raising
 *    `min` pauses the category for peers below it; it never sends a value they
 *    cannot read.
 * 3. Keep `encode` lossless for fields the target understands and drop only
 *    fields that did not exist in that version. Dropped fields stay preserved
 *    locally because the local baseline is written from the full value.
 *
 * ## Legacy peers
 *
 * A peer that sends no descriptor is treated as `wire: 1` with every category at
 * `v: 1, min: 1`, which is exactly what 2.8–2.13 devices implement. Unknown
 * fields in descriptors are ignored, and unknown categories are never sent.
 *
 * @module @deepseek-ai/dsh-api-peer/connections/sync/formats
 */

import { HARNESS_VERSION } from '../../version.ts'
import type { SyncCategoryId, SyncJson } from './types.ts'

/** One category's value format version and oldest decodable version. */
export interface SyncFormatVersion {
  /** Version this build writes. */
  readonly v: number
  /** Oldest version this build can still decode. */
  readonly min: number
}

/** The only place category formats are declared. */
export const SYNC_FORMAT_VERSIONS: Readonly<Record<SyncCategoryId, SyncFormatVersion>> = {
  providers: { v: 1, min: 1 },
  // v2 adds credential-reference items alongside records. A v1 peer cannot
  // store a reference item, so the engine skips them when the negotiated
  // version is below 2.
  'provider-keys': { v: 2, min: 1 },
  search: { v: 1, min: 1 },
  groups: { v: 1, min: 1 },
  catalog: { v: 1, min: 1 },
  'default-model': { v: 1, min: 1 },
  skills: { v: 1, min: 1 },
  plugins: { v: 1, min: 1 },
  mcp: { v: 1, min: 1 },
  roles: { v: 1, min: 1 },
  councils: { v: 1, min: 1 },
  presets: { v: 1, min: 1 },
  'tool-groups': { v: 1, min: 1 },
  permissions: { v: 1, min: 1 },
  // v2 is a merge-semantics version, not a shape change: a v2 peer merges an
  // item per leaf against the common-ancestor value and preserves leaves the
  // other side never published. A v1 peer still reads and writes the same
  // document; the engine only drops its own leaf guarantees for a v1 receiver
  // and re-adds unknown leaves on the v2 side, so the keys keep working.
  settings: { v: 2, min: 1 },
}

/** Peer request protocol this build writes. */
export const WIRE_PROTOCOL_VERSION = 1

/** Oldest peer request protocol this build accepts. */
export const MIN_WIRE_PROTOCOL_VERSION = 1

/** Release string; display only, never used for negotiation. */
export const SYNC_RELEASE_VERSION: string = HARNESS_VERSION

/** Small compatibility descriptor exchanged beside pair and sync payloads. */
export interface SyncCompatDescriptor {
  readonly wire: number
  readonly minWire: number
  readonly formats: Readonly<Record<string, SyncFormatVersion>>
  readonly release: string
}

/** What an old peer that sends no descriptor is assumed to implement. */
export function legacyCompatDescriptor(): SyncCompatDescriptor {
  return {
    wire: 1,
    minWire: 1,
    formats: Object.fromEntries(Object.keys(SYNC_FORMAT_VERSIONS).map(category => [category, { v: 1, min: 1 }])),
    release: 'legacy',
  }
}

/** This build's descriptor. */
export function localCompatDescriptor(): SyncCompatDescriptor {
  return {
    wire: WIRE_PROTOCOL_VERSION,
    minWire: MIN_WIRE_PROTOCOL_VERSION,
    formats: { ...SYNC_FORMAT_VERSIONS },
    release: SYNC_RELEASE_VERSION,
  }
}

/** Validate and copy a wire descriptor; `undefined` means legacy. */
export function normalizeCompatDescriptor(value: unknown): SyncCompatDescriptor | undefined {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined
  const record = value as Record<string, unknown>
  if (typeof record['wire'] !== 'number' || !Number.isSafeInteger(record['wire']) || record['wire'] < 0) return undefined
  if (typeof record['minWire'] !== 'number' || !Number.isSafeInteger(record['minWire']) || record['minWire'] < 0) return undefined
  if (typeof record['release'] !== 'string') return undefined
  if (record['formats'] === null || typeof record['formats'] !== 'object' || Array.isArray(record['formats'])) return undefined
  const formats: Record<string, SyncFormatVersion> = {}
  for (const [category, entry] of Object.entries(record['formats'] as Record<string, unknown>)) {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) continue
    const format = entry as Record<string, unknown>
    if (typeof format['v'] !== 'number' || !Number.isSafeInteger(format['v']) || format['v'] < 1) continue
    if (typeof format['min'] !== 'number' || !Number.isSafeInteger(format['min']) || format['min'] < 1) continue
    formats[category] = { v: format['v'], min: format['min'] }
  }
  return { wire: record['wire'], minWire: record['minWire'], formats, release: record['release'] }
}

/** Pair/category compatibility verdict. */
export type CompatState = 'ok' | 'degraded' | 'incompatible'

/** Why one category is not at full compatibility. */
export type CompatReason =
  | 'wire-incompatible'
  | 'peer-unknown-category'
  | 'local-below-min'
  | 'peer-below-min'
  | 'both-below-min'

/** One category's negotiated result. */
export interface CategoryCompat {
  readonly state: CompatState
  /** Highest version both sides can speak (`min(mine.v, theirs.v)`). */
  readonly effective: number
  readonly reason?: CompatReason
}

/** Whole-pair negotiation result. */
export interface CompatAssessment {
  /** `incompatible` when the wire cannot talk; `degraded` when only categories pause. */
  readonly compat: CompatState
  readonly wireIncompatible: boolean
  readonly peerRelease: string
  readonly categories: Readonly<Record<SyncCategoryId, CategoryCompat>>
}

/**
 * Negotiate one peer descriptor against this build.
 * @param peer - the peer's last descriptor; `undefined` is a legacy peer.
 * @returns the pair verdict and one row per local category.
 */
export function assessCompat(peer: SyncCompatDescriptor | undefined): CompatAssessment {
  const theirs = peer ?? legacyCompatDescriptor()
  const wireIncompatible = theirs.wire < MIN_WIRE_PROTOCOL_VERSION
    || WIRE_PROTOCOL_VERSION < theirs.minWire
  const categories: Record<SyncCategoryId, CategoryCompat> = {} as Record<SyncCategoryId, CategoryCompat>
  for (const category of Object.keys(SYNC_FORMAT_VERSIONS) as SyncCategoryId[]) {
    const mine = SYNC_FORMAT_VERSIONS[category]
    const remote = theirs.formats[category]
    if (wireIncompatible) {
      categories[category] = { state: 'incompatible', effective: 0, reason: 'wire-incompatible' }
      continue
    }
    if (remote === undefined) {
      categories[category] = { state: 'incompatible', effective: 0, reason: 'peer-unknown-category' }
      continue
    }
    const effective = Math.min(mine.v, remote.v)
    const localOld = effective < mine.min
    const peerOld = effective < remote.min
    const reason: CompatReason | undefined = localOld && peerOld
      ? 'both-below-min'
      : localOld
        ? 'local-below-min'
        : peerOld
          ? 'peer-below-min'
          : undefined
    const state: CompatState = reason !== undefined ? 'incompatible' : effective < mine.v || effective < remote.v ? 'degraded' : 'ok'
    categories[category] = { state, effective, ...reason === undefined ? {} : { reason } }
  }
  const states = Object.values(categories)
  const anyIncompatible = states.some(row => row.state === 'incompatible')
  const compat: CompatState = wireIncompatible || states.every(row => row.state === 'incompatible')
    ? 'incompatible'
    : anyIncompatible || states.some(row => row.state === 'degraded') ? 'degraded' : 'ok'
  return { compat, wireIncompatible, peerRelease: theirs.release, categories }
}

/**
 * Effective version for one category against a peer descriptor, or `undefined`
 * when the peer does not know the category (never send it).
 * @param peer - the peer descriptor (legacy when undefined).
 * @param category - local category.
 * @returns the negotiated version or undefined.
 */
export function negotiateCategory(peer: SyncCompatDescriptor | undefined, category: SyncCategoryId): number | undefined {
  const remote = (peer ?? legacyCompatDescriptor()).formats[category]
  if (remote === undefined) return undefined
  return Math.min(SYNC_FORMAT_VERSIONS[category].v, remote.v)
}

/** One category codec. v1 is identity, so the first version needs no fields. */
export interface SyncCodec {
  /** Encode a full local value for a peer that can read `targetVersion`. */
  encode(value: SyncJson, targetVersion: number): SyncJson
  /** Decode a peer value written at `fromVersion` into this build's shape. */
  decode(value: SyncJson, fromVersion: number): SyncJson
}

const identityCodec: SyncCodec = {
  encode: value => value,
  decode: value => value,
}

/** Encode/decode registry; extend a category here when its version moves. */
export const SYNC_CODECS: Readonly<Record<SyncCategoryId, SyncCodec>> = {
  providers: identityCodec,
  'provider-keys': identityCodec,
  search: identityCodec,
  groups: identityCodec,
  catalog: identityCodec,
  'default-model': identityCodec,
  skills: identityCodec,
  plugins: identityCodec,
  mcp: identityCodec,
  roles: identityCodec,
  councils: identityCodec,
  presets: identityCodec,
  'tool-groups': identityCodec,
  permissions: identityCodec,
  settings: identityCodec,
}

/**
 * Encode one category value for a peer version.
 * @param category - category id.
 * @param value - full local value.
 * @param targetVersion - negotiated peer version.
 * @returns the value shape the peer can read.
 */
export function encodeForPeer(category: SyncCategoryId, value: SyncJson, targetVersion: number): SyncJson {
  return SYNC_CODECS[category].encode(value, targetVersion)
}

/**
 * Decode one incoming category value.
 * @param category - category id.
 * @param value - peer value.
 * @param fromVersion - version the peer wrote.
 * @returns this build's value shape.
 */
export function decodeFromPeer(category: SyncCategoryId, value: SyncJson, fromVersion: number): SyncJson {
  return SYNC_CODECS[category].decode(value, fromVersion)
}

/** Categories whose item value must be an object to be understandable. */
const OBJECT_CATEGORIES: ReadonlySet<SyncCategoryId> = new Set([
  'providers', 'search', 'groups', 'default-model', 'skills', 'plugins', 'mcp', 'councils', 'settings',
])

function isJsonValue(value: unknown, depth = 0): boolean {
  if (depth > 32) return false
  if (value === null || typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') return true
  if (Array.isArray(value)) return value.every(entry => isJsonValue(entry, depth + 1))
  if (typeof value === 'object') return Object.values(value as Record<string, unknown>).every(entry => isJsonValue(entry, depth + 1))
  return false
}

/**
 * Validate a decoded incoming value against the local category format.
 * @param category - category id.
 * @param value - decoded value.
 * @returns a short failure reason, or undefined when acceptable.
 */
export function validateCategoryValue(category: SyncCategoryId, value: unknown): string | undefined {
  if (!isJsonValue(value)) return 'not-a-json-value'
  if (OBJECT_CATEGORIES.has(category) && (value === null || typeof value !== 'object' || Array.isArray(value))) {
    return 'expected-object'
  }
  return undefined
}
