/**
 * Host-owned LLM provider directory, credentials, model visibility and key
 * pool.
 *
 * Everything here is the Web Models page's owner: `llm/listProviders` +
 * `llm/listConfigurableProviders`, the generic settings document
 * (`llm-pi-ai.providers.<route>`, whole-section `llm-deepseek`),
 * `credentials/describe|set|unset`, `llm/discoverModels` (the Web's "fetch /
 * test" path) and `llm/poolStatus|poolTestIdentity|poolResetCooldown`. Secrets
 * are write-only: the Host returns only a masked preview and this module never
 * logs or echoes a typed key.
 *
 * The Web Add Provider card's static preset table is mirrored as data in
 * {@link ./provider-catalog} so the TUI lists the same display names, but the
 * configured/detected state always comes from the Host directory and
 * credential descriptions — never from that local copy.
 *
 * @module enpoi/providers
 */

import {
  ORCH_NAMESPACE,
  describeArtifact,
  describeSettings,
  hostRpc,
  mutateFenced,
  orchestrationValue,
  recordField,
  type SettingsNamespaceView,
  type SettingsPathOp,
} from './enpoi-admin.js'
import { PROVIDER_CATALOG, type ProviderCatalogPreset } from './provider-catalog.js'
import {
  CATALOG_VISIBILITY_ARTIFACT,
  parseCatalogVisibility,
  type CatalogVisibilityDecision,
} from '../backends/shared/modelVisibility.js'

/** Re-exported through the adapter so UI layers never import src/backends. */
export type { CatalogVisibilityDecision } from '../backends/shared/modelVisibility.js'
import { heavyDetection, type HeavyManifest, type HeavyStatus } from './enpoi-heavy.js'

/** One redacted credential state (the Host's `CredentialInfo`). */
export interface ProviderCredential {
  readonly configured: boolean
  readonly source?: string
  readonly writable: boolean
  readonly masked?: string
}

/** One environment reference the route's native auth reads, with its state. */
export interface ProviderEnvCheck {
  readonly ref: string
  readonly info: ProviderCredential
}

/** One credential identity inside a route's key pool. */
export interface ProviderPoolIdentity {
  readonly id: string
  readonly credentialRef: string
  readonly priority?: number
  readonly enabled?: boolean
}

/** A route's stored key pool (the Web Key Pool card). */
export interface ProviderPoolConfig {
  readonly strategy?: 'priority-sticky' | 'balanced'
  readonly identities: readonly ProviderPoolIdentity[]
}

/** One live identity status (the Host's `LlmPoolIdentityStatus`). */
export interface ProviderPoolStatus {
  readonly id: string
  readonly credentialRef: string
  readonly priority?: number
  readonly enabled?: boolean
  readonly cooldownUntil: number
  readonly consecutiveFailures: number
  readonly lastStatus?: number
  readonly lastError?: string
  readonly quota?: {
    readonly remainingFraction?: number | null
    readonly resetTime?: string | number | null
    readonly source?: string
  }
}

/** One provider row joined across directory + settings + credentials. */
export interface ProviderRow {
  readonly provider: string
  readonly name: string
  readonly settingsNs: string
  readonly settingsPath: readonly string[]
  readonly configured: boolean
  readonly active: boolean
  readonly declared: boolean
  readonly removable: boolean
  readonly displayName?: string
  readonly baseURL?: string
  readonly api?: string
  readonly apiKeyEnv?: string
  readonly keyless: boolean
  readonly models: number
  readonly nativeAuthEnv: readonly string[]
  readonly credentialRef?: string
  readonly credential?: ProviderCredential
  readonly checkRefs?: readonly ProviderEnvCheck[]
  readonly error?: string
  /** The Web Add Provider card's icon, reduced to a short text badge. */
  readonly icon: string
  /** One-line description joined from the same facts the Web card shows. */
  readonly description: string
  /** Configured model ids; an empty list means the whole catalog is served. */
  readonly modelIds: readonly string[]
  /** Raw `profile.models` entries, preserved by a model-list rewrite. */
  readonly modelEntries: readonly Record<string, unknown>[]
  /** Model ids hidden in the Web model picker (`uiPreferences.hiddenModels`). */
  readonly hiddenModels: readonly string[]
  /** Model ids explicitly pinned shown (`uiPreferences.shownModels`). */
  readonly shownModels: readonly string[]
  /** Stored key pool, when the profile carries one. */
  readonly pool?: ProviderPoolConfig
  /** Credential source verdict: saved, detected environment, none, keyless. */
  readonly keySource: 'saved' | 'env' | 'none' | 'keyless' | 'native'
  /** Settings document is writable from this Host. */
  readonly writable: boolean
}

interface LlmProviderInfoValue {
  readonly id?: string
  readonly name?: string
}

interface LlmConfigurableProviderValue {
  readonly provider?: string
  readonly displayName?: string
  readonly settingsNs?: string
  readonly settingsPath?: readonly string[]
  readonly declared?: boolean
  readonly defaultBaseURL?: string
  readonly baseURLEnv?: readonly string[]
  readonly nativeAuth?: { readonly env?: readonly string[]; readonly oauth?: boolean }
  readonly error?: string
}

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string') : []
}

/** The Web Models page's derived credential reference (`<ROUTE>_API_KEY`). */
export function deriveProviderKeyRef(provider: string): string {
  return `${provider.toUpperCase().replace(/[^A-Z0-9]+/gu, '_')}_API_KEY`
}

/** The Web Add Provider card's default pool identity reference. */
function derivePoolRef(provider: string): string {
  return `${provider.toUpperCase().replace(/[^A-Z0-9_]/gu, '_')}_KEY_${Date.now().toString().slice(-4)}`
}

/** Read one path out of a settings document. */
function readPath(root: unknown, path: readonly string[]): unknown {
  let node: unknown = root
  for (const segment of path) {
    if (node === null || typeof node !== 'object' || Array.isArray(node)) return undefined
    node = (node as Record<string, unknown>)[segment]
  }
  return node
}

/** Whether a user-layer profile exists at the row's path. */
function userHasPath(view: SettingsNamespaceView | undefined, path: readonly string[]): boolean {
  if (view === undefined) return false
  return readPath(view.user, path) !== undefined
}

/** The preset row whose id matches, if the catalog carries one. */
export function providerPreset(provider: string): ProviderCatalogPreset | undefined {
  return PROVIDER_CATALOG.find(preset => preset.id === provider)
}

/**
 * A short text icon for one provider, standing in for the Web card's server
 * icon: two word initials, or the first two characters of a single word.
 * @param name - display name (falls back to the route id).
 * @returns one or two uppercase characters, or the generic server glyph.
 */
export function providerIcon(name: string): string {
  const words = name.trim().split(/[\s._-]+/u).filter(word => word !== '')
  const initials = words.length >= 2
    ? `${words[0]?.[0] ?? ''}${words[1]?.[0] ?? ''}`
    : (words[0] ?? '').slice(0, 2)
  const text = initials.toUpperCase().replace(/[^\p{L}\p{N}]/gu, '')
  return text === '' ? '▤' : text
}

/** Join the same provider facts the Web card and detail panel show. */
function providerDescription(input: {
  declared: boolean
  keyless: boolean
  api?: string
  protocol?: string
  baseURL?: string
  env: readonly string[]
  models: number
  pool?: ProviderPoolConfig
}): string {
  const parts: string[] = [input.declared ? 'custom endpoint' : 'catalog route']
  const protocol = input.api ?? input.protocol
  if (protocol !== undefined && protocol !== '') parts.push(protocol)
  if (input.baseURL !== undefined && input.baseURL !== '') parts.push(input.baseURL)
  if (input.keyless) parts.push('keyless')
  else if (input.env.length > 0) parts.push(`env ${input.env.join('/')}`)
  if (input.models > 0) parts.push(`${input.models} models`)
  if (input.pool !== undefined && input.pool.identities.length > 0) parts.push(`pool ${input.pool.identities.length}`)
  return parts.join(' · ')
}

/** Parse one stored `pool` node; rows without an id and reference are dropped. */
export function parseProviderPool(raw: unknown): ProviderPoolConfig | undefined {
  const node = record(raw)
  if (!Array.isArray(node['identities'])) return undefined
  const identities: ProviderPoolIdentity[] = []
  for (const entry of node['identities'] as readonly unknown[]) {
    const identity = record(entry)
    if (typeof identity['id'] !== 'string' || identity['id'] === '' || typeof identity['credentialRef'] !== 'string' || identity['credentialRef'] === '') continue
    identities.push({
      id: identity['id'],
      credentialRef: identity['credentialRef'],
      ...typeof identity['priority'] === 'number' ? { priority: identity['priority'] } : {},
      ...typeof identity['enabled'] === 'boolean' ? { enabled: identity['enabled'] } : {},
    })
  }
  return {
    ...node['strategy'] === 'balanced' || node['strategy'] === 'priority-sticky' ? { strategy: node['strategy'] } : {},
    identities,
  }
}

/** Parse one `uiPreferences` provider→model-id map. */
function parseModelMap(root: unknown, key: 'hiddenModels' | 'shownModels'): Record<string, readonly string[]> {
  const map = record(recordField(record(root), 'uiPreferences')[key])
  const out: Record<string, readonly string[]> = {}
  for (const [provider, value] of Object.entries(map)) out[provider] = strings(value)
  return out
}

/** The Web's per-model visibility decision map (`catalogRules.resolved`). */
export async function readCatalogVisibility(): Promise<Map<string, CatalogVisibilityDecision>> {
  try {
    const answer = await describeArtifact(CATALOG_VISIBILITY_ARTIFACT)
    return parseCatalogVisibility(answer?.value)
  } catch {
    return new Map()
  }
}

/**
 * Whether the picker hides one model, using the exact precedence of the Web
 * `modelVisibility` helper: manual hidden pin, manual shown pin, the published
 * `catalogRules.resolved` decision (rules + gated/paid), the row's own gate
 * marker, then default visible.
 * @param row - the route row.
 * @param model - model id.
 * @param decisions - the published decision map.
 * @returns whether the picker hides it.
 */
export function effectiveModelHidden(
  row: ProviderRow,
  model: string,
  decisions: ReadonlyMap<string, CatalogVisibilityDecision>,
): boolean {
  if (row.hiddenModels.includes(model)) return true
  if (row.shownModels.includes(model)) return false
  const decision = decisions.get(`${row.provider}/${model}`)
  if (decision?.state === 'visible') return false
  if (decision?.state === 'hidden') return true
  const entry = row.modelEntries.find(candidate => candidate['id'] === model)
  return entry?.['gated'] === true || entry?.['isFree'] === false
}

/** The picker-facing reason a model is hidden without a manual pin. */
export function effectiveModelHiddenReason(
  row: ProviderRow,
  model: string,
  decisions: ReadonlyMap<string, CatalogVisibilityDecision>,
): string | undefined {
  if (row.hiddenModels.includes(model) || row.shownModels.includes(model)) return undefined
  const decision = decisions.get(`${row.provider}/${model}`)
  if (decision?.state === 'hidden') return decision.reason ?? decision.rule ?? 'catalog rule'
  const entry = row.modelEntries.find(candidate => candidate['id'] === model)
  if (entry?.['gated'] === true || entry?.['isFree'] === false) {
    return typeof entry['gateReason'] === 'string' ? entry['gateReason'] : 'gated / paid'
  }
  return undefined
}

/**
 * Reorder one identity in a stored pool by one step, renumbering every
 * priority from 1 in the resulting order. Returns the input unchanged when the
 * identity is missing or already at the edge, so a concurrent delete is a
 * no-op rather than a corrupting write.
 * @param identities - the fresh stored identities.
 * @param identityId - the row the user moved.
 * @param direction - -1 up, 1 down.
 * @returns the renumbered identities, or the same array reference when nothing moves.
 */
export function reorderPoolIdentities(
  identities: readonly ProviderPoolIdentity[],
  identityId: string,
  direction: -1 | 1,
): readonly ProviderPoolIdentity[] {
  const from = identities.findIndex(entry => entry.id === identityId)
  const to = from + direction
  if (from < 0 || to < 0 || to >= identities.length) return identities
  const list = [...identities]
  const [moved] = list.splice(from, 1)
  if (moved === undefined) return identities
  list.splice(to, 0, moved)
  return list.map((entry, position) => ({ ...entry, priority: position + 1 }))
}

/**
 * Merge one discovery answer into a stored explicit model list. Existing rows
 * keep every user-tuned field they already carry; newly discovered ids are
 * appended as plain `{ id }`. An empty answer leaves the list untouched.
 * @param entries - `profile.models` as stored.
 * @param discoveredIds - ids the endpoint advertised, in its order.
 * @returns the merged entries.
 */
export function mergeDiscoveredModels(
  entries: readonly Record<string, unknown>[],
  discoveredIds: readonly string[],
): readonly Record<string, unknown>[] {
  const merged = [...entries]
  const known = new Set(merged.map(entry => entry['id']).filter((id): id is string => typeof id === 'string'))
  for (const id of discoveredIds) {
    if (id.trim() === '' || known.has(id)) continue
    known.add(id)
    merged.push({ id })
  }
  return merged
}

/** One row in the Add Provider searchable list. */
export interface KnownProvider {
  readonly id: string
  readonly name: string
  readonly icon: string
  readonly description: string
  /** Preset id when the Web catalog carries the route. */
  readonly preset?: ProviderCatalogPreset
  /** Heavy manifest when this is a self-hosted/installable provider. */
  readonly heavy?: HeavyManifest
  readonly configured: boolean
  readonly row?: ProviderRow
  /** Detection line: saved key, detected env, missing, keyless or native. */
  readonly detection: string
  readonly detectionTone: 'success' | 'warning' | 'error' | 'subtle'
}

/** The detection line the Web card shows for one provider row. */
export function providerDetection(row: ProviderRow): { text: string; tone: KnownProvider['detectionTone'] } {
  if (row.keyless) return { text: 'keyless · no credential required', tone: 'subtle' }
  if (row.credential?.configured === true) {
    return { text: `saved key ${row.credential.masked ?? '(configured)'}`, tone: 'success' }
  }
  const detected = (row.checkRefs ?? []).find(check => check.info.configured)
  if (detected !== undefined) return { text: `detected env ${detected.ref}`, tone: 'success' }
  if (row.credentialRef === undefined && row.nativeAuthEnv.length === 0) {
    return { text: 'provider-native authentication · no key input', tone: 'subtle' }
  }
  const first = row.credentialRef ?? row.nativeAuthEnv[0]
  return { text: first === undefined ? 'no credential detected' : `no key · set ${first}`, tone: 'warning' }
}

/** Whether a query matches one known provider's id, name, env or endpoint. */
function matchesQuery(item: KnownProvider, query: string): boolean {
  const needle = query.trim().toLowerCase()
  if (needle === '') return true
  const haystack = [
    item.id,
    item.name,
    item.description,
    ...(item.preset?.env ?? []),
    ...(item.heavy === undefined ? [] : [item.heavy.summary, item.heavy.docsUrl ?? '']),
  ].join(' ').toLowerCase()
  return haystack.includes(needle)
}

/**
 * The searchable Add Provider list: the Web template catalog's display names
 * joined to the Host directory's live state, plus the heavy/self-hosted
 * manifest group. A route only the Host declares (not in the template table)
 * is reachable through the Custom form, never listed here — the Web modal
 * behaves the same. The Custom entry is pinned by the caller.
 * @param rows - `readProviderRows()` output.
 * @param query - search text; matches id, name, env refs and endpoint.
 * @param heavy - Host heavy manifest table (empty for the pre-connection list).
 * @param heavyStatuses - `enpoiHeavy.status` answers keyed by id.
 * @returns rows sorted popular-first, then by name, then heavy.
 */
export function knownProviders(
  rows: readonly ProviderRow[],
  query = '',
  heavy: readonly HeavyManifest[] = [],
  heavyStatuses: ReadonlyMap<string, HeavyStatus> = new Map(),
): readonly KnownProvider[] {
  const byId = new Map(rows.map(row => [row.provider, row] as const))
  const out: KnownProvider[] = []
  const seen = new Set<string>()
  const heavyIds = new Set(heavy.map(manifest => manifest.id))
  const presets = [...PROVIDER_CATALOG].filter(preset => !heavyIds.has(preset.id)).sort((left, right) => {
    const rank = (preset: ProviderCatalogPreset): number => preset.popular ?? Number.MAX_SAFE_INTEGER
    return rank(left) - rank(right) || left.name.localeCompare(right.name)
  })
  for (const preset of presets) {
    seen.add(preset.id)
    const row = byId.get(preset.id)
    const detection = row === undefined
      ? { text: 'not configured', tone: 'subtle' as const }
      : providerDetection(row)
    out.push({
      id: preset.id,
      name: preset.name,
      icon: providerIcon(preset.name),
      description: providerDescription({
        declared: false,
        keyless: preset.keyless === true,
        protocol: preset.protocol,
        baseURL: preset.baseURL,
        env: preset.env,
        models: row?.models ?? 0,
        ...(row?.pool === undefined ? {} : { pool: row.pool }),
      }),
      preset,
      configured: row?.configured === true,
      ...(row === undefined ? {} : { row }),
      detection: detection.text,
      detectionTone: detection.tone,
    })
  }
  // Self-hosted / heavy providers, in the manifest order the Web renders.
  for (const manifest of heavy) {
    seen.add(manifest.id)
    const row = byId.get(manifest.id)
    const status = heavyStatuses.get(manifest.id)
    const detection = heavyDetection(status, manifest)
    out.push({
      id: manifest.id,
      name: manifest.label,
      icon: providerIcon(manifest.label),
      description: manifest.summary,
      heavy: manifest,
      configured: row?.configured === true || status?.configured === true,
      ...(row === undefined ? {} : { row }),
      detection: detection.text,
      detectionTone: detection.tone,
    })
  }
  // The Add Provider list is exactly the Web's template catalog (mainstream
  // presets + heavy manifests). A Host-only route that is not in the preset
  // table is still reachable through the Custom form; listing it here would
  // add rows the Web modal never shows.
  return out.filter(item => matchesQuery(item, query))
}

/** Read every registered and configurable provider with its live state. */
export async function readProviderRows(): Promise<readonly ProviderRow[]> {
  // Do not swallow a failed directory read: an empty list means "this Host
  // has no providers", while a read failure must say "unavailable from this
  // Host" and keep the editor from believing it can validate route ids.
  const [registered, configurable, described] = await Promise.all([
    hostRpc<readonly LlmProviderInfoValue[]>('llm/listProviders', {}),
    hostRpc<readonly LlmConfigurableProviderValue[]>('llm/listConfigurableProviders', {}),
    describeSettings(),
  ])
  const namespaces = new Map((described.namespaces ?? []).map(view => [view.ns ?? '', view]))
  const hidden = parseModelMap(namespaces.get(ORCH_NAMESPACE)?.value, 'hiddenModels')
  const shown = parseModelMap(namespaces.get(ORCH_NAMESPACE)?.value, 'shownModels')
  const writable = described.writable !== false
  const registeredById = new Map((registered ?? []).flatMap(entry => typeof entry.id === 'string' ? [[entry.id, entry] as const] : []))
  const rows: ProviderRow[] = []
  const seen = new Set<string>()
  for (const entry of configurable ?? []) {
    const provider = typeof entry.provider === 'string' ? entry.provider : ''
    if (provider === '' || seen.has(provider)) continue
    seen.add(provider)
    const path = [...(entry.settingsPath ?? [])]
    const namespace = namespaces.get(entry.settingsNs ?? '')
    const profile = path.length === 0 ? record(namespace?.value) : record(readPath(namespace?.value, path))
    const configured = namespace !== undefined && (path.length === 0 ? true : readPath(namespace?.value, path) !== undefined)
    const apiKeyEnv = typeof profile['apiKeyEnv'] === 'string' ? profile['apiKeyEnv'] : undefined
    const nativeAuthEnv = strings(entry.nativeAuth?.env)
    const credentialRef = apiKeyEnv ?? (entry.nativeAuth?.oauth === true ? undefined : deriveProviderKeyRef(provider))
    const preset = providerPreset(provider)
    const pool = parseProviderPool(profile['pool'])
    const modelEntries = Array.isArray(profile['models'])
      ? (profile['models'] as readonly unknown[]).map(record).filter(entryValue => typeof entryValue['id'] === 'string')
      : []
    const modelIds = modelEntries.map(entryValue => entryValue['id'] as string)
    const displayName = typeof profile['displayName'] === 'string' ? profile['displayName'] : undefined
    const directoryName = entry.displayName !== undefined && entry.displayName !== provider ? entry.displayName : undefined
    const name = displayName ?? directoryName ?? preset?.name ?? registeredById.get(provider)?.name ?? provider
    const keyless = profile['keyless'] === true || preset?.keyless === true
    rows.push({
      provider,
      name: name ?? provider,
      settingsNs: entry.settingsNs ?? '',
      settingsPath: path,
      configured,
      active: registeredById.has(provider),
      declared: entry.declared === true,
      removable: path.length > 0 && userHasPath(namespace, path),
      ...(displayName === undefined ? {} : { displayName }),
      ...(typeof profile['baseURL'] === 'string' ? { baseURL: profile['baseURL'] } : (entry.defaultBaseURL ?? preset?.baseURL) === undefined ? {} : { baseURL: entry.defaultBaseURL ?? preset?.baseURL }),
      ...(typeof profile['api'] === 'string' ? { api: profile['api'] } : {}),
      ...(apiKeyEnv === undefined ? {} : { apiKeyEnv }),
      keyless,
      models: modelIds.length,
      nativeAuthEnv,
      ...(credentialRef === undefined ? {} : { credentialRef }),
      ...(entry.error === undefined ? {} : { error: entry.error }),
      icon: providerIcon(name ?? provider),
      description: providerDescription({
        declared: entry.declared === true,
        keyless,
        ...(typeof profile['api'] === 'string' ? { api: profile['api'] } : preset?.protocol === undefined ? {} : { protocol: preset.protocol }),
        ...(typeof profile['baseURL'] === 'string' ? { baseURL: profile['baseURL'] } : (entry.defaultBaseURL ?? preset?.baseURL) === undefined ? {} : { baseURL: entry.defaultBaseURL ?? preset?.baseURL }),
        env: [...new Set([...nativeAuthEnv, ...(preset?.env ?? [])])],
        models: modelIds.length,
        ...(pool === undefined ? {} : { pool }),
      }),
      modelIds,
      modelEntries,
      hiddenModels: hidden[provider] ?? [],
      shownModels: shown[provider] ?? [],
      ...(pool === undefined ? {} : { pool }),
      keySource: keyless ? 'keyless' : 'native',
      writable,
    })
  }
  for (const info of registered ?? []) {
    const provider = typeof info.id === 'string' ? info.id : ''
    if (provider === '' || seen.has(provider)) continue
    seen.add(provider)
    const preset = providerPreset(provider)
    const name = preset?.name ?? (typeof info.name === 'string' ? info.name : provider)
    rows.push({
      provider,
      name,
      settingsNs: '',
      settingsPath: [],
      // The Web's configured test needs a settings namespace; a registered
      // route the directory does not declare has none, so it stays `active`
      // but not `configured` (and is therefore absent from the Models list).
      configured: false,
      active: true,
      declared: false,
      removable: false,
      keyless: false,
      models: 0,
      nativeAuthEnv: [],
      credentialRef: deriveProviderKeyRef(provider),
      icon: providerIcon(name),
      description: providerDescription({
        declared: false,
        keyless: false,
        ...(preset?.protocol === undefined ? {} : { protocol: preset.protocol }),
        ...(preset?.baseURL === undefined ? {} : { baseURL: preset.baseURL }),
        env: preset?.env ?? [],
        models: 0,
      }),
      modelIds: [],
      modelEntries: [],
      hiddenModels: hidden[provider] ?? [],
      shownModels: shown[provider] ?? [],
      keySource: 'native',
      writable,
    })
  }
  await attachCredentials(rows)
  for (const row of rows) {
    const detected = (row.checkRefs ?? []).some(check => check.info.configured)
    ;(row as { keySource: ProviderRow['keySource'] }).keySource = row.keyless
      ? 'keyless'
      : row.credential?.configured === true
        ? 'saved'
        : detected
          ? 'env'
          : row.credentialRef === undefined && row.nativeAuthEnv.length === 0
            ? 'native'
            : 'none'
  }
  return rows.sort((left, right) => left.name.localeCompare(right.name))
}

/** Fill each row's credential previews in one bounded describe batch. */
async function attachCredentials(rows: ProviderRow[]): Promise<void> {
  const refs = [...new Set(rows.flatMap(row => [row.credentialRef, ...row.nativeAuthEnv]).filter((ref): ref is string => ref !== undefined && ref !== ''))]
  if (refs.length === 0) return
  const descriptions: Record<string, ProviderCredential> = {}
  for (let index = 0; index < refs.length; index += 64) {
    try {
      const answer = await hostRpc<Record<string, ProviderCredential>>('credentials/describe', { refs: refs.slice(index, index + 64) })
      Object.assign(descriptions, answer)
    } catch {
      return
    }
  }
  for (const row of rows) {
    const own = row.credentialRef === undefined ? undefined : descriptions[row.credentialRef]
    if (own !== undefined) (row as { credential?: ProviderCredential }).credential = own
    const checks = row.nativeAuthEnv.flatMap(ref => descriptions[ref] === undefined ? [] : [{ ref, info: descriptions[ref]! }])
    if (checks.length > 0) (row as { checkRefs?: readonly ProviderEnvCheck[] }).checkRefs = checks
  }
}

/** Store one API key write-only. The value is never logged by this module. */
export async function setProviderCredential(ref: string, value: string): Promise<void> {
  if (ref.trim() === '') throw new Error('credential reference is empty')
  if (value.trim() === '') throw new Error('the API key is empty')
  await hostRpc('credentials/set', { ref, value })
}

/** Remove one stored credential reference. */
export async function unsetProviderCredential(ref: string): Promise<void> {
  await hostRpc('credentials/unset', { ref })
}

/** Set one provider profile field (baseURL, displayName, api, apiKeyEnv). */
export async function setProviderField(row: ProviderRow, key: string, value: unknown): Promise<void> {
  await mutateFenced(row.settingsNs, view => {
    const basePath = [...row.settingsPath]
    const profile = record(basePath.length === 0 ? view.value : readPath(view.value, basePath))
    return [{
      op: 'set',
      path: [...basePath, key],
      value: key === 'baseURL' || key === 'displayName' || key === 'api' || key === 'apiKeyEnv'
        ? String(value)
        : value,
    }]
  })
}

/** Unset one provider profile field, restoring its adapter/catalog default. */
export async function clearProviderField(row: ProviderRow, key: string): Promise<void> {
  await mutateFenced(row.settingsNs, () => [{ op: 'unset', path: [...row.settingsPath, key] }])
}

/** Add or replace one model id in a provider's explicit catalog. */
export async function addProviderModel(row: ProviderRow, model: string): Promise<void> {
  const id = model.trim()
  if (id === '') throw new Error('model id is empty')
  await mutateFenced(row.settingsNs, view => {
    const profile = record(row.settingsPath.length === 0 ? view.value : readPath(view.value, row.settingsPath))
    const models = Array.isArray(profile['models']) ? [...profile['models']] : []
    if (!models.some(entry => record(entry)['id'] === id)) models.push({ id })
    return [{ op: 'set', path: [...row.settingsPath, 'models'], value: models }]
  })
}

/** Remove one model id from a provider's explicit catalog. */
export async function removeProviderModel(row: ProviderRow, model: string): Promise<void> {
  await mutateFenced(row.settingsNs, view => {
    const profile = record(row.settingsPath.length === 0 ? view.value : readPath(view.value, row.settingsPath))
    const models = (Array.isArray(profile['models']) ? profile['models'] : []).filter(entry => record(entry)['id'] !== model)
    return [models.length === 0 ? { op: 'unset', path: [...row.settingsPath, 'models'] } : { op: 'set', path: [...row.settingsPath, 'models'], value: models }]
  })
}

/**
 * Apply one discovery answer to the stored profile's explicit model list.
 * Existing entries keep their tuned fields; new ids are appended. An empty
 * answer is a no-op so a failed discovery cannot wipe the list.
 * @param row - the configured provider row.
 * @param discoveredIds - ids the endpoint advertised.
 * @returns the number of models added.
 */
export async function applyDiscoveredModels(row: ProviderRow, discoveredIds: readonly string[]): Promise<number> {
  const before = new Set(row.modelIds)
  const merged = mergeDiscoveredModels(row.modelEntries, discoveredIds)
  const added = merged.filter(entry => !before.has(entry['id'] as string)).length
  if (merged.length === row.modelEntries.length) return 0
  await mutateFenced(row.settingsNs, () => [{
    op: 'set',
    path: [...row.settingsPath, 'models'],
    value: merged,
  }])
  return added
}

/** One `providerSync.refreshRoute` answer, reduced to what the TUI applies. */
export interface ProviderSyncRefresh {
  readonly models: readonly Record<string, unknown>[]
  readonly removed: readonly string[]
  readonly deprecated: readonly string[]
  readonly degraded: boolean
  readonly source: string
}

/**
 * Ask the Host's removal-aware provider-sync pipeline to re-list one route.
 * This is the Web detail card's preferred refresh (`providerSync.refreshRoute`);
 * a caller falls back to plain discovery when it refuses, exactly as the Web
 * does. The returned records are the caller's to persist.
 * @param provider - route id.
 * @returns the plan, or a displayable failure message.
 */
export async function refreshProviderRoute(provider: string): Promise<{ ok: true; value: ProviderSyncRefresh } | { ok: false; message: string }> {
  try {
    const answer = record(await hostRpc<unknown>('providerSync/refreshRoute', { route: provider }))
    if (!Array.isArray(answer['models'])) return { ok: false, message: 'providerSync.refreshRoute returned an unusable payload' }
    return {
      ok: true,
      value: {
        models: (answer['models'] as readonly unknown[]).map(record).filter(entry => typeof entry['id'] === 'string'),
        removed: strings(answer['removed']),
        deprecated: strings(answer['deprecated']),
        degraded: answer['degraded'] === true,
        source: typeof answer['source'] === 'string' ? answer['source'] : 'unknown',
      },
    }
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : String(error) }
  }
}

/**
 * Persist one provider-sync plan with the Web's replace semantics: the answer
 * is the base, and a current row absent from it survives unless the Host named
 * its id in `removed` (so a mid-refresh manual row is never dropped).
 * @param row - the route row.
 * @param answer - the host plan.
 * @returns the stored model count.
 */
export async function applyProviderSyncRefresh(row: ProviderRow, answer: ProviderSyncRefresh): Promise<number> {
  if (row.settingsPath.length === 0) throw new Error(`${row.provider} is a whole-section provider; its model list is deployment configuration`)
  let count = 0
  await mutateFenced(row.settingsNs, view => {
    const profile = record(readPath(view.value, row.settingsPath))
    const current = Array.isArray(profile['models']) ? (profile['models'] as readonly unknown[]).map(record) : []
    const answerIds = new Set(answer.models.map(model => model['id']))
    const removed = new Set(answer.removed)
    const survivors = current.filter(model => !answerIds.has(model['id']) && !removed.has(model['id'] as string))
    const merged = [...answer.models, ...survivors]
    count = merged.length
    return [{ op: 'set', path: [...row.settingsPath, 'models'], value: merged }]
  })
  return count
}

/**
 * Add one custom pi-ai provider route (`llm-pi-ai.providers.<id>`). At least one
 * model id is required, exactly as the Web custom-API form requires. The API
 * key is written to the derived reference only after the profile committed.
 */
export async function addProvider(input: {
  id: string
  displayName?: string
  baseURL?: string
  api?: string
  model?: string
  models?: readonly string[]
  apiKey?: string
  keyless?: boolean
  /** Explicit profile reference; a keyless preset keeps its derived ref. */
  apiKeyEnv?: string
  /** Routing-affinity header some preset routes require. */
  sessionHeader?: string
  /** Wire switches a preset route is created with. */
  compat?: Readonly<Record<string, unknown>>
  /** Exact ids a plan covers; later refreshes stay inside this list. */
  includeModels?: readonly string[]
}): Promise<string> {
  const id = input.id.trim()
  const models = [...new Set([
    ...(input.models ?? []),
    ...(input.model === undefined ? [] : [input.model]),
  ].map(model => model.trim()).filter(model => model !== ''))]
  if (!/^[a-z0-9][a-z0-9._-]*$/u.test(id)) throw new Error('provider id must be a lowercase route id (letters, digits, . _ -)')
  if (models.length === 0) throw new Error('at least one model id is required')
  const keyRef = deriveProviderKeyRef(id)
  const profile: Record<string, unknown> = {
    displayName: input.displayName?.trim() === undefined || input.displayName?.trim() === '' ? id : input.displayName.trim(),
    models: models.map(model => ({ id: model })),
    ...(input.baseURL?.trim() === undefined || input.baseURL?.trim() === '' ? {} : { baseURL: input.baseURL.trim() }),
    ...(input.api?.trim() === undefined || input.api?.trim() === '' ? {} : { api: input.api.trim() }),
    ...(input.keyless === true ? { keyless: true } : {}),
    ...(input.sessionHeader === undefined || input.sessionHeader.trim() === '' ? {} : { sessionHeader: input.sessionHeader.trim() }),
    ...(input.compat === undefined ? {} : { compat: input.compat }),
    ...(input.includeModels === undefined ? {} : { includeModels: [...input.includeModels] }),
  }
  if (input.apiKeyEnv !== undefined && input.apiKeyEnv.trim() !== '') profile['apiKeyEnv'] = input.apiKeyEnv.trim()
  else if (input.apiKey !== undefined && input.apiKey !== '') profile['apiKeyEnv'] = keyRef
  await mutateFenced('llm-pi-ai', () => [{ op: 'set', path: ['providers', id], value: profile }])
  if (input.apiKey !== undefined && input.apiKey !== '') await setProviderCredential(keyRef, input.apiKey)
  return id
}

/**
 * Add one Web catalog preset as a route. A preset already carried by the Host
 * directory keeps the directory's endpoint/protocol unless the form changed
 * them; the derived `<ROUTE>_API_KEY` reference and credential match the Web.
 * @param preset - the catalog row the user picked.
 * @param input - form values (key + optional overrides + first model).
 * @returns the new route id.
 */
export async function addProviderPreset(
  preset: ProviderCatalogPreset,
  input: { apiKey?: string; baseURL?: string; api?: string; model?: string; models?: readonly string[]; displayName?: string },
): Promise<string> {
  return await addProvider({
    id: preset.id,
    displayName: input.displayName?.trim() === undefined || input.displayName.trim() === '' ? preset.name : input.displayName,
    baseURL: input.baseURL?.trim() === undefined || input.baseURL.trim() === '' ? preset.baseURL : input.baseURL,
    api: input.api?.trim() === undefined || input.api.trim() === '' ? preset.protocol : input.api,
    models: input.models ?? (input.model === undefined ? [] : [input.model]),
    ...(input.apiKey === undefined || input.apiKey === '' ? {} : { apiKey: input.apiKey }),
    keyless: preset.keyless === true,
    // The Web stores the reference on a keyless preset too, so a key supplied
    // later authenticates the BYOK path without a second profile edit.
    ...(preset.keyless === true ? { apiKeyEnv: deriveProviderKeyRef(preset.id) } : {}),
    ...(preset.sessionHeader === undefined ? {} : { sessionHeader: preset.sessionHeader }),
    ...(preset.compat === undefined ? {} : { compat: preset.compat }),
    ...(preset.includeModels === undefined ? {} : { includeModels: preset.includeModels }),
  })
}

/**
 * Activate one dormant catalog route without a discovered model list: a
 * reference-free profile preserves the adapter's native authentication, while
 * a typed key stores the derived reference exactly as the Web card does.
 * @param row - the dormant directory row.
 * @param apiKey - optional key typed in the TUI.
 */
export async function connectProvider(row: ProviderRow, apiKey?: string): Promise<void> {
  if (row.settingsPath.length === 0) {
    throw new Error(`${row.provider} is a whole-section provider; its profile is deployment configuration, not a removable row`)
  }
  const key = apiKey?.trim() ?? ''
  const keyRef = row.credentialRef ?? deriveProviderKeyRef(row.provider)
  const profile: Record<string, unknown> = {
    ...(row.keyless ? { keyless: true } : {}),
    ...(key === '' ? {} : { apiKeyEnv: keyRef }),
  }
  await mutateFenced(row.settingsNs, () => [{ op: 'set', path: [...row.settingsPath], value: profile }])
  if (key !== '') await setProviderCredential(keyRef, key)
}

/** Unset one pi-ai route profile. Whole-section providers are refused. */
export async function removeProvider(row: ProviderRow): Promise<void> {
  if (row.settingsPath.length === 0) {
    throw new Error(`${row.provider} is a whole-section provider; its profile is deployment configuration, not a removable row`)
  }
  const ref = row.credentialRef
  const shared = ref === undefined
    ? false
    : (await readProviderRows()).some(other => other.provider !== row.provider && (
      other.credentialRef === ref
      || other.apiKeyEnv === ref
      || other.checkRefs?.some(check => check.ref === ref) === true
    ))
  await mutateFenced(row.settingsNs, () => [{ op: 'unset', path: [...row.settingsPath] }])
  // The Web keeps a shared or custom reference: it can only prove ownership of
  // the derived `<ROUTE>_API_KEY` target. Refuse to destroy another route's key.
  if (ref !== undefined && !shared && ref === deriveProviderKeyRef(row.provider)) {
    await unsetProviderCredential(ref)
  }
}

// ── model visibility (the Web hiddenModels map) ──────────────────────────

/**
 * Hide or show one model in every picker, with the exact precedence the Web
 * writes (`hidden-models.ts`): hiding removes the model from `shownModels` and
 * adds it to `hiddenModels`; showing removes it from `hiddenModels` and adds it
 * to `shownModels` — the only way to override a catalogue rule or gate. Both
 * maps live in `enpoi-orchestration.uiPreferences`, so the Web and the picker
 * see the toggle on their next settings frame.
 * @param provider - route id.
 * @param model - model id.
 * @param hidden - true hides, false shows.
 */
export async function setProviderModelHidden(provider: string, model: string, hidden: boolean): Promise<void> {
  await mutateFenced(ORCH_NAMESPACE, view => {
    const prefs = recordField(orchestrationValue(view), 'uiPreferences')
    const hiddenMap = record(prefs['hiddenModels'])
    const shownMap = record(prefs['shownModels'])
    const hiddenList = strings(hiddenMap[provider])
    const shownList = strings(shownMap[provider])
    const nextHidden = hidden
      ? (hiddenList.includes(model) ? hiddenList : [...hiddenList, model])
      : hiddenList.filter(id => id !== model)
    const nextShown = hidden
      ? shownList.filter(id => id !== model)
      : (shownList.includes(model) ? shownList : [...shownList, model])
    const hiddenChanged = nextHidden.length !== hiddenList.length || nextHidden.some((id, at) => id !== hiddenList[at])
    const shownChanged = nextShown.length !== shownList.length || nextShown.some((id, at) => id !== shownList[at])
    if (!hiddenChanged && !shownChanged) return []
    return [
      ...hiddenChanged ? [{ op: 'set' as const, path: ['uiPreferences', 'hiddenModels'], value: { ...hiddenMap, [provider]: nextHidden } }] : [],
      ...shownChanged ? [{ op: 'set' as const, path: ['uiPreferences', 'shownModels'], value: { ...shownMap, [provider]: nextShown } }] : [],
    ]
  })
}

// ── key pool (the Web Key Pool card) ─────────────────────────────────────

/** Whether the route's namespace publishes key-pool operations. */
export function providerPoolSupported(row: ProviderRow): boolean {
  return row.settingsPath.length > 0 && (row.settingsNs === 'llm-pi-ai' || row.pool !== undefined)
}

/** Revision-fenced pool read-modify-write over the route's namespace. */
async function writeProviderPool(
  row: ProviderRow,
  build: (fresh: ProviderPoolConfig | undefined) => readonly SettingsPathOp[],
): Promise<void> {
  await mutateFenced(row.settingsNs, view => {
    const profile = record(row.settingsPath.length === 0 ? view.value : readPath(view.value, row.settingsPath))
    return build(parseProviderPool(profile['pool']))
  })
}

/**
 * Convert a route's existing single credential into a one-identity pool, the
 * Web Key Pool card's "convert" action. Idempotent: a pool another writer
 * already created is the committed form of this draft and is left untouched.
 * @param row - a route whose profile names `apiKeyEnv` with a stored key.
 */
export async function convertProviderToPool(row: ProviderRow): Promise<void> {
  const ref = row.apiKeyEnv ?? row.credentialRef
  if (ref === undefined || ref === '') throw new Error('this route has no stored key to convert')
  await writeProviderPool(row, fresh => {
    if (fresh !== undefined && fresh.identities.length > 0) return []
    return [{
      op: 'set',
      path: [...row.settingsPath, 'pool'],
      value: {
        strategy: 'priority-sticky',
        identities: [{ id: 'primary', credentialRef: ref, priority: 1, enabled: true }],
      },
    }]
  })
}

/** Change the pool's selection strategy. */
export async function setPoolStrategy(row: ProviderRow, strategy: 'priority-sticky' | 'balanced'): Promise<void> {
  await writeProviderPool(row, fresh => {
    if (fresh === undefined) return []
    return [{ op: 'set', path: [...row.settingsPath, 'pool', 'strategy'], value: strategy }]
  })
}

/** Enable or disable one pool identity without losing its state. */
export async function togglePoolIdentity(row: ProviderRow, identityId: string): Promise<void> {
  await writeProviderPool(row, fresh => {
    if (fresh === undefined || !fresh.identities.some(entry => entry.id === identityId)) return []
    const identities = fresh.identities.map(entry => entry.id === identityId ? { ...entry, enabled: entry.enabled === false } : entry)
    return [{ op: 'set', path: [...row.settingsPath, 'pool', 'identities'], value: identities }]
  })
}

/** Move one identity up (-1) or down (1), renumbering priorities from 1. */
export async function movePoolIdentity(row: ProviderRow, identityId: string, direction: -1 | 1): Promise<void> {
  await writeProviderPool(row, fresh => {
    if (fresh === undefined) return []
    const next = reorderPoolIdentities(fresh.identities, identityId, direction)
    if (next === fresh.identities) return []
    return [{ op: 'set', path: [...row.settingsPath, 'pool', 'identities'], value: next }]
  })
}

/** Remove one identity; the last removal unsets the whole pool node. */
export async function removePoolIdentity(row: ProviderRow, identityId: string): Promise<void> {
  await writeProviderPool(row, fresh => {
    if (fresh === undefined) return []
    const remaining = fresh.identities.filter(entry => entry.id !== identityId)
    if (remaining.length === fresh.identities.length) return []
    if (remaining.length === 0) return [{ op: 'unset', path: [...row.settingsPath, 'pool'] }]
    return [{ op: 'set', path: [...row.settingsPath, 'pool', 'identities'], value: remaining }]
  })
}

/**
 * Add one key identity: store the typed secret first, then append the identity
 * to the freshly read pool (an id already present is this call's own commit, so
 * a conflict retry never duplicates it). The pool is created on first use with
 * the Web's default `priority-sticky` strategy.
 * @param row - the provider row.
 * @param draft - identity id, optional credential ref and the typed secret.
 */
export async function addPoolIdentity(
  row: ProviderRow,
  draft: { id: string; credentialRef?: string; value: string; priority?: number },
): Promise<ProviderPoolIdentity> {
  const id = draft.id.trim()
  const value = draft.value.trim()
  if (id === '') throw new Error('an identity id is required')
  if (value === '') throw new Error('an API key is required')
  const credentialRef = draft.credentialRef?.trim() === undefined || draft.credentialRef.trim() === ''
    ? derivePoolRef(row.provider)
    : draft.credentialRef.trim()
  await setProviderCredential(credentialRef, value)
  const identity: ProviderPoolIdentity = {
    id,
    credentialRef,
    priority: draft.priority ?? 1,
    enabled: true,
  }
  await writeProviderPool(row, fresh => {
    if (fresh?.identities.some(entry => entry.id === id)) return []
    const identities = [...(fresh?.identities ?? []), identity].map((entry, at) => ({ ...entry, priority: at + 1 }))
    return [{
      op: 'set',
      path: [...row.settingsPath, 'pool'],
      value: { strategy: fresh?.strategy ?? 'priority-sticky', identities },
    }]
  })
  return identity
}

/** Read the live pool status; a Host without pool operations answers empty. */
export async function readPoolStatus(row: ProviderRow): Promise<readonly ProviderPoolStatus[]> {
  try {
    const rows = await hostRpc<readonly ProviderPoolStatus[]>('llm/poolStatus', { settingsNs: row.settingsNs, provider: row.provider })
    return [...(rows ?? [])]
  } catch {
    return []
  }
}

/** Test one identity through the Host's pool operations. */
export async function testPoolIdentity(row: ProviderRow, identityId: string): Promise<{ ok: boolean; status?: number; latencyMs?: number; error?: string; modelsCount?: number }> {
  return await hostRpc('llm/poolTestIdentity', { settingsNs: row.settingsNs, provider: row.provider, identityId })
}

/** Reset one identity's cooldown (or the whole pool when omitted). */
export async function resetPoolCooldown(row: ProviderRow, identityId?: string): Promise<void> {
  await hostRpc('llm/poolResetCooldown', {
    settingsNs: row.settingsNs,
    provider: row.provider,
    ...(identityId === undefined ? {} : { identityId }),
  })
}

/** One endpoint interrogation result (the Web "fetch available models"). */
export interface ProviderProbe {
  readonly ok: boolean
  readonly models: readonly { readonly id: string; readonly name?: string }[]
  readonly message?: string
}

/**
 * Probe a not-yet-saved custom route through `llm/discoverModels`, passing the
 * typed key for this interrogation only. Nothing is stored; the caller saves
 * the provider and key separately after the test.
 * @param input - draft route, endpoint, protocol and optional one-shot key.
 * @returns the endpoint's model list or the refusal message.
 */
export async function probeProviderDraft(input: {
  readonly provider: string
  readonly baseURL: string
  readonly api?: string
  readonly apiKey?: string
  readonly settingsNs?: string
  /** Exact ids a plan covers; other listed models are left out. */
  readonly includeModels?: readonly string[]
}): Promise<ProviderProbe> {
  try {
    const models = await hostRpc<readonly { id?: string; name?: string }[]>('llm/discoverModels', {
      settingsNs: input.settingsNs ?? 'llm-pi-ai',
      request: {
        provider: input.provider,
        ...(input.baseURL === '' ? {} : { baseURL: input.baseURL }),
        ...(input.api === undefined || input.api === '' ? {} : { api: input.api }),
        ...(input.apiKey === undefined || input.apiKey === '' ? {} : { apiKey: input.apiKey }),
      },
    })
    return {
      ok: true,
      models: (models ?? []).filter(model => input.includeModels === undefined || (model.id !== undefined && input.includeModels.includes(model.id))).flatMap(model => typeof model.id === 'string' ? [{ id: model.id, ...(model.name === undefined ? {} : { name: model.name }) }] : []),
    }
  } catch (error) {
    return { ok: false, models: [], message: error instanceof Error ? error.message : String(error) }
  }
}

/** Probe one configured provider through `llm/discoverModels`. No secret is stored. */
export async function probeProvider(row: ProviderRow): Promise<ProviderProbe> {
  try {
    const models = await hostRpc<readonly { id?: string; name?: string }[]>('llm/discoverModels', {
      settingsNs: row.settingsNs,
      request: {
        provider: row.provider,
        ...(row.baseURL === undefined ? {} : { baseURL: row.baseURL }),
        ...(row.api === undefined ? {} : { api: row.api }),
      },
    })
    return {
      ok: true,
      models: (models ?? []).flatMap(model => typeof model.id === 'string' ? [{ id: model.id, ...(model.name === undefined ? {} : { name: model.name }) }] : []),
    }
  } catch (error) {
    return { ok: false, models: [], message: error instanceof Error ? error.message : String(error) }
  }
}

/** Read one namespace's raw value for a provider editor hint. */
export async function providerNamespaceValue(ns: string): Promise<Record<string, unknown>> {
  const described = await describeSettings()
  return recordField(record(described.namespaces?.find(view => view.ns === ns)?.value), 'providers')
}
