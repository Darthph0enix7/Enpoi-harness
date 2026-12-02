/**
 * The Host's resolved catalogue visibility (`catalogRules.resolved`) as every
 * TUI model list consumes it.
 *
 * The Web picker does not read `uiPreferences.hiddenModels` alone: the
 * `enpoi-catalog-rules` engine unions the operator's manual hidden/shown pins
 * with the host catalogue rules (free/paid gating and every
 * `catalogRules.visibility.hide` predicate) and publishes the compact decision
 * map under the `catalogRules.resolved` settings artifact. Reading only the
 * manual map is why the TUI listed every Kilo model the Web correctly hides.
 * This module parses that same map so the picker, the fleet/settings catalog
 * and any other model list apply the exact source the Web uses. Manual pins
 * are already folded into the map by the engine, so no second source is
 * consulted here.
 *
 * @module modelVisibility
 */

/** Artifact name the Host publishes the resolved decision map under. */
export const CATALOG_VISIBILITY_ARTIFACT = 'catalogRules.resolved'

/** One published decision for one `provider/model`. */
export interface CatalogVisibilityDecision {
  readonly state: 'visible' | 'hidden'
  readonly reason: string | null
  readonly source: 'default' | 'manual' | 'rule' | 'gated'
  readonly rule?: string
  readonly overriddenRule?: string
}

/** `provider/model` key used by the published map. */
export function modelVisibilityKey(provider: string, model: string): string {
  return `${provider}/${model}`
}

function recordValue(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

/**
 * Parse the published `catalogRules.resolved` map, dropping malformed rows.
 * An absent key (or an empty map) means default-visible.
 * @param value - the artifact value, or a legacy document `catalogRules.resolved`.
 * @returns `provider/model` → decision.
 */
export function parseCatalogVisibility(value: unknown): Map<string, CatalogVisibilityDecision> {
  const map = new Map<string, CatalogVisibilityDecision>()
  const root = recordValue(value)
  if (root === undefined) return map
  for (const [key, raw] of Object.entries(root)) {
    const entry = recordValue(raw)
    if (entry === undefined) continue
    const state = entry['state']
    if (state !== 'visible' && state !== 'hidden') continue
    const reason = typeof entry['reason'] === 'string' ? entry['reason'] : null
    const source = entry['source'] === 'manual' || entry['source'] === 'rule' || entry['source'] === 'gated'
      ? entry['source']
      : 'default'
    map.set(key, {
      state,
      reason,
      source,
      ...(typeof entry['rule'] === 'string' ? { rule: entry['rule'] } : {}),
      ...(typeof entry['overriddenRule'] === 'string' ? { overriddenRule: entry['overriddenRule'] } : {}),
    })
  }
  return map
}

/** Whether the published map hides one route (absent = visible). */
export function isCatalogHidden(
  decisions: ReadonlyMap<string, CatalogVisibilityDecision> | undefined,
  provider: string,
  model: string,
): boolean {
  return decisions?.get(modelVisibilityKey(provider, model))?.state === 'hidden'
}

/** Every `provider/model` key the published map hides. */
export function catalogHiddenKeys(
  decisions: ReadonlyMap<string, CatalogVisibilityDecision> | undefined,
): Set<string> {
  const keys = new Set<string>()
  for (const [key, decision] of decisions ?? []) {
    if (decision.state === 'hidden') keys.add(key)
  }
  return keys
}

/** Pull the legacy document map (`enpoi-orchestration.catalogRules.resolved`). */
export function documentCatalogVisibility(namespaceValue: unknown): unknown {
  const document = recordValue(namespaceValue)
  if (document === undefined) return undefined
  const rules = recordValue(document['catalogRules'])
  return rules?.['resolved']
}
