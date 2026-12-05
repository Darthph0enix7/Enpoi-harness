/**
 * Per-category portable projection used for *both* hashing and equality.
 *
 * The old engine hashed the raw stored value. That made device-local state
 * (`pool.identities[].credentialRef`, dynamic fetched `models`, array order,
 * absolute paths) part of an item's identity, so two devices with the same
 * intent could never converge. Every comparison now runs through
 * {@link normalizeValue}, which keeps only the portable shape of a value:
 *
 * - device-local fields are stripped recursively (never just at the top level);
 * - set-like arrays are sorted by their stable identity (`id`/`name`) instead
 *   of their wire order; genuinely ordered arrays are listed per category;
 * - a provider's credential-routing `pool` (and any `credentialRef`) never
 *   travels: `provider-keys` owns secrets;
 * - a route written as `{chain:"free"}` folds to the concrete
 *   `{provider,model}` link this device resolves it to, so the two spellings
 *   compare equal.
 *
 * The projection is deliberately conservative: it removes known-device keys
 * and sorts arrays, but never invents or renames a field. The golden tests in
 * `connections-sync.spec.ts` pin the per-category contract.
 *
 * @module @deepseek-ai/dsh-api-peer/connections/sync/normalize
 */

import type { SyncCategoryId, SyncJson } from './types.ts'

/** Resolve a chain id to the first concrete link when this device knows it. */
export type ChainResolver = (chainId: string) => { provider: string; model: string } | undefined

/** Context that makes route equivalence device-capability based. */
export interface NormalizeContext {
  /** Fold `{chain:id}` to the link this device resolves. */
  readonly resolveChain?: ChainResolver
}

/** Fields that always describe a machine, never shared intent. */
const DEVICE_FIELDS: ReadonlySet<string> = new Set([
  'listener', 'listeners', 'remote', 'path', 'paths', 'terminal', 'tui',
  'device', 'devices', 'deviceId', 'workspace', 'workspaces', 'cwd', 'cwdRoot',
  'port', 'host', 'hostname', 'baseUrl', 'bind',
])

/**
 * Provider state that must never hash as provider content.
 *
 * `pool`/`credentialRef` are credential routing (the `provider-keys` category
 * owns secrets). `models` is the *live fetched catalog*: it is re-fetched per
 * device and carries per-device fields (e.g. `reasoningEfforts`), so it churns
 * even when the operator changed nothing. Provider identity is the portable
 * endpoint config; the catalog is refreshed locally after apply.
 */
const PROVIDER_LOCAL_FIELDS: ReadonlySet<string> = new Set(['pool', 'credentialRef', 'models'])

/** MCP annotations the engine adds while projecting; never part of identity. */
const MCP_LOCAL_FIELDS: ReadonlySet<string> = new Set([
  'deviceLocal', 'deviceLocalEnv', 'note', 'secretsOmitted',
])

/** Plugin fields that are local install detail, not shared intent. */
const PLUGIN_LOCAL_FIELDS: ReadonlySet<string> = new Set(['localPath', 'source'])

/**
 * Arrays whose element order is semantic and must not be sorted.
 * Keyed by category, then by the field name holding the array.
 */
const ORDERED_ARRAYS: Readonly<Record<SyncCategoryId, ReadonlySet<string>>> = {
  providers: new Set([]),
  'provider-keys': new Set([]),
  search: new Set([]),
  groups: new Set([]),
  catalog: new Set([]),
  'default-model': new Set([]),
  skills: new Set([]),
  plugins: new Set([]),
  mcp: new Set(['args']),
  roles: new Set([]),
  councils: new Set([]),
  presets: new Set([]),
  'tool-groups': new Set([]),
  permissions: new Set(['bashPatterns']),
  settings: new Set([]),
}

/** Categories whose item values carry model routes that may be chain-spelled. */
const ROUTE_CATEGORIES: ReadonlySet<SyncCategoryId> = new Set([
  'groups', 'default-model', 'roles', 'councils', 'presets', 'tool-groups',
])

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function isPrimitive(value: unknown): boolean {
  return value === null || typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean'
}

/** Stable JSON form used only for array tie-breaking. */
function canonical(value: unknown): string {
  return JSON.stringify(sortKeys(value)) ?? 'null'
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys)
  if (isRecord(value)) {
    const out: Record<string, unknown> = {}
    for (const key of Object.keys(value).sort()) {
      if (value[key] !== undefined) out[key] = sortKeys(value[key])
    }
    return out
  }
  return value
}

function sortArray(entries: readonly unknown[]): unknown[] {
  const copy = [...entries]
  if (copy.every(entry => isRecord(entry) && (typeof entry['id'] === 'string' || typeof entry['id'] === 'number'))) {
    return copy.sort((left, right) => canonical((left as Record<string, unknown>)['id']).localeCompare(canonical((right as Record<string, unknown>)['id'])))
  }
  if (copy.every(entry => isRecord(entry) && typeof entry['name'] === 'string')) {
    return copy.sort((left, right) => canonical((left as Record<string, unknown>)['name']).localeCompare(canonical((right as Record<string, unknown>)['name'])))
  }
  if (copy.every(isPrimitive)) {
    return copy.sort((left, right) => canonical(left).localeCompare(canonical(right)))
  }
  // Objects without a stable identity (e.g. a chain link list) sort by their
  // canonical form so a reorder never changes the hash.
  return copy.sort((left, right) => canonical(left).localeCompare(canonical(right)))
}

/**
 * Walk a value, dropping known device/local keys and normalizing array order.
 * @param value - raw value.
 * @param drop - keys to exclude at every depth.
 * @param ordered - array field names whose order is semantic.
 * @param field - the object key that holds this value, for `ordered` lookup.
 * @returns a portable projection.
 */
function walk(
  value: unknown,
  drop: ReadonlySet<string>,
  ordered: ReadonlySet<string>,
  field?: string,
): unknown {
  if (Array.isArray(value)) {
    const mapped = value.map(entry => walk(entry, drop, ordered))
    return ordered.has(field ?? '') ? mapped : sortArray(mapped)
  }
  if (isRecord(value)) {
    const out: Record<string, unknown> = {}
    for (const key of Object.keys(value).sort()) {
      if (drop.has(key) || DEVICE_FIELDS.has(key)) continue
      const entry = value[key]
      if (entry === undefined) continue
      out[key] = walk(entry, drop, ordered, key)
    }
    return out
  }
  return value
}

/** Fold a chain-spelled route to its concrete link at every depth. */
function foldRoutes(value: unknown, resolveChain: ChainResolver | undefined): unknown {
  if (Array.isArray(value)) return value.map(entry => foldRoutes(entry, resolveChain))
  if (!isRecord(value)) return value
  const out: Record<string, unknown> = {}
  for (const [key, entry] of Object.entries(value)) out[key] = foldRoutes(entry, resolveChain)
  const provider = typeof out['provider'] === 'string' ? out['provider'] : undefined
  const model = typeof out['model'] === 'string' ? out['model'] : undefined
  const chain = typeof out['chain'] === 'string' ? out['chain'] : undefined
  if (provider !== undefined && model !== undefined) {
    // The concrete route is authoritative; a chain label alongside it is
    // presentation, so it does not change identity.
    Reflect.deleteProperty(out, 'chain')
    return out
  }
  if (chain !== undefined && resolveChain !== undefined) {
    const link = resolveChain(chain)
    if (link !== undefined) {
      Reflect.deleteProperty(out, 'chain')
      out['provider'] = link.provider
      out['model'] = link.model
    }
  }
  return out
}

/** Normalize one skill tree: drop timestamps and sort files by path. */
function normalizeSkill(value: unknown): unknown {
  if (!isRecord(value)) return walk(value, new Set(), new Set())
  const files = Array.isArray(value['files']) ? value['files'] : []
  const normalizedFiles = files
    .map((file) => {
      if (!isRecord(file)) return file
      const out: Record<string, unknown> = { path: file['path'] }
      for (const key of ['encoding', 'hash', 'size', 'data'] as const) {
        if (file[key] !== undefined) out[key] = file[key]
      }
      return out
    })
    .sort((left, right) => String((left as Record<string, unknown>)['path']).localeCompare(String((right as Record<string, unknown>)['path'])))
  return {
    name: value['name'],
    flat: value['flat'] === true,
    files: normalizedFiles,
  }
}

/**
 * Normalize a raw item value for one category.
 * @param category - the sync category.
 * @param value - the raw stored value.
 * @param context - optional chain resolver for route equivalence.
 * @returns the portable projection hashed, compared, and persisted as the baseline.
 */
export function normalizeValue(category: SyncCategoryId, value: unknown, context: NormalizeContext = {}): unknown {
  const ordered = ORDERED_ARRAYS[category]
  switch (category) {
    case 'providers':
      return walk(value, PROVIDER_LOCAL_FIELDS, ordered)
    case 'mcp':
      return walk(value, MCP_LOCAL_FIELDS, ordered)
    case 'plugins':
      return walk(value, PLUGIN_LOCAL_FIELDS, ordered)
    case 'skills':
      return normalizeSkill(value)
    case 'provider-keys':
      // The secret is the value; only key order needs stabilizing.
      return walk(value, new Set(), ordered)
    default: {
      const projected = walk(value, new Set(), ordered)
      return ROUTE_CATEGORIES.has(category) ? foldRoutes(projected, context.resolveChain) : projected
    }
  }
}

/**
 * One field-level difference between two normalized values, for the UI diff.
 * Bounded so a large blob never crosses the Remote boundary unbounded.
 */
export interface ValueDiffEntry {
  readonly path: string
  readonly mine: SyncJson
  readonly theirs: SyncJson
}

const DIFF_LIMIT = 40

function asJson(value: unknown): SyncJson {
  return (value ?? null) as SyncJson
}

/**
 * Compute a bounded, path-addressable diff of two normalized values.
 * @param mine - this device's projected value.
 * @param theirs - the peer's projected value.
 * @param limit - maximum entries.
 * @returns field differences, deterministic by path.
 */
export function fieldDiff(mine: unknown, theirs: unknown, limit = DIFF_LIMIT): ValueDiffEntry[] {
  const out: ValueDiffEntry[] = []
  const visit = (left: unknown, right: unknown, path: string): void => {
    if (out.length >= limit) return
    if (canonical(left) === canonical(right)) return
    if (isRecord(left) && isRecord(right)) {
      const keys = new Set([...Object.keys(left), ...Object.keys(right)])
      for (const key of [...keys].sort()) {
        if (out.length >= limit) return
        visit(left[key], right[key], path === '' ? key : `${path}.${key}`)
      }
      return
    }
    out.push({ path: path === '' ? '(value)' : path, mine: asJson(left), theirs: asJson(right) })
  }
  visit(sortKeys(mine), sortKeys(theirs), '')
  return out
}
