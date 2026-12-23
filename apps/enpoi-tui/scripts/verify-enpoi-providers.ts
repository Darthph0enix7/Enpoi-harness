/**
 * Focused provider/key-pool derivations (no Host, no renderer).
 *
 * Pins the Web-parity rules the TUI provider surfaces rely on: the Add list
 * uses the Web catalog's names and can still find a Host-only route; detection
 * lines distinguish saved, environment, keyless and missing credentials; the
 * hidden-model map is read from the same `enpoi-orchestration` document; a
 * discovery merge keeps tuned model rows; a pool reorder renumbers priorities
 * and is a no-op at the edges; and the derived credential references match the
 * Web writers.
 *
 * Run: node --import tsx/esm scripts/verify-enpoi-providers.ts
 */
import assert from 'node:assert/strict'
import {
  deriveProviderKeyRef,
  effectiveModelHidden,
  effectiveModelHiddenReason,
  knownProviders,
  mergeDiscoveredModels,
  parseProviderPool,
  providerDetection,
  providerIcon,
  providerPreset,
  reorderPoolIdentities,
  type ProviderRow,
} from '../src/adapter/enpoi-providers.ts'
import { PROVIDER_CATALOG } from '../src/adapter/provider-catalog.ts'
import { HEAVY_FALLBACK, heavyDetection, parseHeavyManifest, pollHeavyJob, type HeavyJob } from '../src/adapter/enpoi-heavy.ts'
import type { CatalogVisibilityDecision } from '../src/backends/shared/modelVisibility.ts'

function row(overrides: Partial<ProviderRow> = {}): ProviderRow {
  return {
    provider: 'acme',
    name: 'Acme',
    settingsNs: 'llm-pi-ai',
    settingsPath: ['providers', 'acme'],
    configured: false,
    active: false,
    declared: true,
    removable: false,
    keyless: false,
    models: 0,
    nativeAuthEnv: [],
    credentialRef: 'ACME_API_KEY',
    icon: 'AC',
    description: 'custom endpoint',
    modelIds: [],
    modelEntries: [],
    hiddenModels: [],
    shownModels: [],
    keySource: 'none',
    writable: true,
    ...overrides,
  }
}

// ── the Web catalog ──────────────────────────────────────────────────────
assert.equal(PROVIDER_CATALOG.length, 213)
assert.deepEqual(PROVIDER_CATALOG.find(preset => preset.id === 'vercel-token-pass')?.compat, { vercelGatewayRouting: { only: ['token-pass'] } })
assert.equal(PROVIDER_CATALOG.find(preset => preset.id === 'vercel-token-pass')?.includeModels?.length, 8)
assert.equal(providerPreset('moonshotai')?.name, 'Moonshot AI')
assert.equal(providerPreset('zai')?.protocol, 'openai-completions')
assert.equal(providerPreset('not-a-provider'), undefined)
assert.ok(PROVIDER_CATALOG.some(preset => preset.keyless === true))
assert.ok(PROVIDER_CATALOG.some(preset => preset.popular === 1))

// ── icons and detection ──────────────────────────────────────────────────
assert.equal(providerIcon('Moonshot AI'), 'MA')
assert.equal(providerIcon('302.AI'), '3A')
assert.equal(providerIcon('openai'), 'OP')
assert.equal(providerIcon('  '), '▤')

assert.deepEqual(providerDetection(row({ keyless: true })), { text: 'keyless · no credential required', tone: 'subtle' })
assert.deepEqual(providerDetection(row({ credential: { configured: true, writable: true, masked: 'sk-ab…wxyz' } })), { text: 'saved key sk-ab…wxyz', tone: 'success' })
assert.deepEqual(providerDetection(row({ credential: { configured: false, writable: true }, checkRefs: [{ ref: 'ACME_API_KEY', info: { configured: true, writable: true } }] })), { text: 'detected env ACME_API_KEY', tone: 'success' })
assert.deepEqual(providerDetection(row({ credential: { configured: false, writable: true }, checkRefs: [{ ref: 'ACME_API_KEY', info: { configured: false, writable: true } }] })), { text: 'no key · set ACME_API_KEY', tone: 'warning' })
assert.deepEqual(providerDetection(row({ credentialRef: undefined, nativeAuthEnv: [] })), { text: 'provider-native authentication · no key input', tone: 'subtle' })

// ── the searchable Add list joins presets to live Host rows ──────────────
const live = row({
  provider: 'moonshotai',
  name: 'Moonshot AI',
  declared: false,
  configured: true,
  credential: { configured: true, writable: true, masked: 'sk-mo…1234' },
})
const heavy = row({ provider: 'freellmapi', name: 'FreeLLMAPI', declared: false, configured: true, settingsPath: ['providers', 'freellmapi'] })
const list = knownProviders([live, heavy], '', HEAVY_FALLBACK)
const moonshot = list.find(entry => entry.id === 'moonshotai')
assert.equal(moonshot?.name, 'Moonshot AI', 'preset display name wins over the directory id')
assert.equal(moonshot?.configured, true)
assert.match(moonshot?.detection ?? '', /saved key/)
assert.ok(list.some(entry => entry.id === 'freellmapi' && entry.heavy !== undefined), 'heavy manifests are listed')
assert.ok(!list.some(entry => entry.id === 'not-a-provider'))
// Search matches name, id, env and endpoint.
assert.ok(knownProviders([live], 'MOON').length >= 1)
assert.ok(knownProviders([], 'openrouter').length >= 1)
assert.ok(knownProviders([], 'https://api.deepseek.com').some(entry => entry.id === 'deepseek'))
assert.equal(knownProviders([], 'no-such-provider-xyz').length, 0)
// Popular providers sort before the unranked tail.
const ranked = knownProviders([])
assert.ok((ranked[0]?.preset?.popular ?? Number.MAX_SAFE_INTEGER) <= (ranked[5]?.preset?.popular ?? Number.MAX_SAFE_INTEGER))

// ── pool parsing and reorder ─────────────────────────────────────────────
const pool = parseProviderPool({
  strategy: 'balanced',
  identities: [
    { id: 'primary', credentialRef: 'ACME_KEY_1', priority: 1, enabled: true },
    { id: 'secondary', credentialRef: 'ACME_KEY_2', priority: 2 },
    { id: '', credentialRef: 'broken' },
    'not-an-object',
  ],
})
assert.equal(pool?.strategy, 'balanced')
assert.deepEqual(pool?.identities.map(entry => entry.id), ['primary', 'secondary'])
assert.equal(parseProviderPool({ identities: 'nope' }), undefined)
assert.equal(parseProviderPool(undefined), undefined)

const identities = pool!.identities
const moved = reorderPoolIdentities(identities, 'secondary', -1)
assert.deepEqual(moved.map(entry => entry.id), ['secondary', 'primary'])
assert.deepEqual(moved.map(entry => entry.priority), [1, 2])
assert.equal(reorderPoolIdentities(identities, 'primary', -1), identities, 'moving the first up is a no-op')
assert.equal(reorderPoolIdentities(identities, 'secondary', 1), identities, 'moving the last down is a no-op')
assert.equal(reorderPoolIdentities(identities, 'missing', 1), identities, 'a concurrently deleted identity is a no-op')

// ── discovery merge preserves tuned rows ─────────────────────────────────
const entries = [{ id: 'kept', name: 'Kept', contextWindow: 1000 }, { id: 'old' }]
const merged = mergeDiscoveredModels(entries, ['kept', 'new', 'new', ''])
assert.deepEqual(merged.map(entry => entry.id), ['kept', 'old', 'new'])
assert.equal(merged[0]?.['name'], 'Kept')
assert.deepEqual(merged[2], { id: 'new' })
assert.equal(mergeDiscoveredModels(entries, []).length, 2)

// ── credential references match the Web writers ──────────────────────────
assert.equal(deriveProviderKeyRef('acme-gateway'), 'ACME_GATEWAY_API_KEY')
assert.equal(deriveProviderKeyRef('302.AI'), '302_AI_API_KEY')


// ── Web visibility precedence (manual pins over catalogRules.resolved) ────
const decisions = new Map<string, CatalogVisibilityDecision>([
  ['acme/hidden-by-rule', { state: 'hidden', reason: 'paid', source: 'rule' }],
  ['acme/shown-by-rule', { state: 'visible', reason: null, source: 'manual' }],
])
const visible = row({
  hiddenModels: ['manual-hide'],
  shownModels: ['manual-show', 'hidden-by-rule'],
  modelEntries: [{ id: 'manual-hide' }, { id: 'manual-show' }, { id: 'hidden-by-rule' }, { id: 'shown-by-rule' }, { id: 'gated', gated: true, gateReason: 'sign-in required' }, { id: 'plain' }],
})
assert.equal(effectiveModelHidden(visible, 'manual-hide', decisions), true, 'manual hidden pin wins')
assert.equal(effectiveModelHidden(visible, 'manual-show', decisions), false, 'manual shown pin wins')
assert.equal(effectiveModelHidden(visible, 'hidden-by-rule', decisions), false, 'a shown pin overrides a rule')
assert.equal(effectiveModelHidden(visible, 'shown-by-rule', decisions), false)
assert.equal(effectiveModelHidden(visible, 'gated', new Map()), true, 'route gate marker hides')
assert.equal(effectiveModelHiddenReason(visible, 'gated', new Map()), 'sign-in required')
assert.equal(effectiveModelHidden(visible, 'plain', new Map()), false, 'default visible')
const hiddenByRule = row({ hiddenModels: [], shownModels: [], modelEntries: [{ id: 'hidden-by-rule' }] })
assert.equal(effectiveModelHidden(hiddenByRule, 'hidden-by-rule', decisions), true, 'catalogRules.resolved hides')
assert.equal(effectiveModelHiddenReason(hiddenByRule, 'hidden-by-rule', decisions), 'paid')

// ── the Web heavy group joins with detection ─────────────────────────────
const heavyList = knownProviders([], '', HEAVY_FALLBACK, new Map()).filter(item => item.heavy !== undefined)
assert.equal(heavyList.length, HEAVY_FALLBACK.length)
assert.equal(knownProviders([], '', HEAVY_FALLBACK, new Map()).filter(item => item.heavy === undefined).length, PROVIDER_CATALOG.length)
const heavyRow = heavyList.find(item => item.id === 'freellmapi')
assert.equal(heavyRow?.name, 'FreeLLMAPI')
assert.match(heavyRow?.description ?? '', /Self-hosted free-tier gateway/)
assert.match(heavyRow?.detection ?? '', /not detected|not installed/)
assert.equal(parseHeavyManifest({ id: 'x', label: 'X', reuse: { baseURL: 'http://127.0.0.1:1' } })?.id, 'x')
assert.equal(parseHeavyManifest({ id: '', label: 'X', reuse: { baseURL: 'http://x' } }), undefined)
assert.equal(heavyDetection(undefined, HEAVY_FALLBACK[0]!).tone, 'subtle')
assert.equal(heavyDetection({ id: 'freellmapi', configured: true, mode: 'local' }, HEAVY_FALLBACK[0]!).tone, 'success')
assert.equal(heavyDetection({ id: 'freellmapi', configured: false, detectedEndpoint: 'http://127.0.0.1:3002' }, HEAVY_FALLBACK[0]!).tone, 'success')

// ── install polling settles on the terminal snapshot ─────────────────────
const job = (state: HeavyJob['state']): HeavyJob => ({
  id: 'freellmapi', kind: 'install', state, stage: state, stageIndex: 1, stageCount: 2, pct: state === 'running' ? 50 : 100, logTail: '',
})
const sequence = [job('running'), job('running'), job('succeeded')]
const seen: string[] = []
const settled = await pollHeavyJob('freellmapi', snapshot => { seen.push(snapshot.state) }, new AbortController().signal, 0, async () => sequence.shift())
assert.equal(settled?.state, 'succeeded')
assert.deepEqual(seen, ['running', 'running', 'succeeded'])

console.log('verify-enpoi-providers: OK (catalog join, detection, hidden/pool parsing, discovery merge)')
