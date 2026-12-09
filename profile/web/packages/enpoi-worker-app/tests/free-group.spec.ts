import { describe, expect, it } from 'vitest'
import type { PeerRoutingPolicy } from '@deepseek-ai/dsh-api-peer/types'
import { ModelChainsResolver, SHIPPED_FREE_CHAIN, SHIPPED_FREE_FALLBACK_LINKS } from '../../enpoi-model-chains/src/index.ts'
import { expandSelector, type GroupSelector } from '../../enpoi-catalog-rules/src/index.ts'
import { PeerRoutingEngine, type PeerRoutingSources } from '../../enpoi-peer-routing/src/index.ts'

/**
 * Joined W1 fixture: the shipped native `free` group is resolved through the
 * real catalog selector against a mutable operator catalogue, then evaluated
 * by the real peer routing engine. No test edits the group: adding and
 * removing a free-tagged model is a catalogue mutation only.
 */

interface Entry {
  provider: string
  id: string
  cost?: { input?: number; output?: number }
  tools?: boolean
  contextWindow?: number
  gated?: boolean
}

const free = (provider: string, id: string): Entry => ({
  provider, id, cost: { input: 0, output: 0 }, tools: true, contextWindow: 131_072,
})
const paid = (provider: string, id: string): Entry => ({
  provider, id, cost: { input: 3, output: 3 }, tools: true, contextWindow: 131_072,
})

function zeroPriceKey(entry: Entry): boolean {
  return entry.cost?.input === 0 && entry.cost?.output === 0
}

/** The free policy a free-only worker job carries. */
const FREE_ONLY: PeerRoutingPolicy = {
  allowChains: ['free'],
  allowModels: ['fixture/*', 'payroute/*'],
  requireZeroPrice: true,
}

describe('W1 free group over the native catalogue', () => {
  it('adds and removes free-tagged models on catalogue refresh without editing the group', async () => {
    const catalog: Entry[] = [free('fixture', 'free-a'), free('fixture', 'free-b'), paid('fixture', 'paid'), { provider: 'fixture', id: 'unpriced', tools: true, contextWindow: 131_072 }]
    const resolver = new ModelChainsResolver(() => ({}), {
      builtinChains: { free: SHIPPED_FREE_CHAIN },
      expandSelector: (selector) => expandSelector(selector as GroupSelector, catalog, undefined, () => true),
      warn: () => {},
    })
    const health: Array<{ provider: string; model: string; coolingUntil: number }> = []
    const sources: PeerRoutingSources = {
      catalogue: () => catalog,
      zeroPriceKeys: () => new Set(catalog.filter(zeroPriceKey).map(entry => `${entry.provider}/${entry.id}`)),
      privacy: () => undefined,
      rawEfforts: () => new Map(),
      chains: () => resolver.resolvedGroups(),
      routeHealth: () => health,
      now: () => 1_000,
    }
    const engine = new PeerRoutingEngine(sources, { defaultLimit: 100, maxLimit: 500 })

    const initial = resolver.resolvedGroups().free!
    expect(initial.members.map(member => `${member.provider}/${member.model}`)).toEqual([
      'fixture/free-a', 'fixture/free-b',
    ])
    expect(initial.members.some(member => member.model === 'paid' || member.model === 'unpriced')).toBe(false)

    // Addition is a catalogue refresh only.
    catalog.push(free('fixture', 'free-c'))
    resolver.invalidateResolvedGroups()
    expect(resolver.resolvedGroups().free!.members.map(member => member.model)).toEqual(['free-a', 'free-b', 'free-c'])

    // Removal is a catalogue refresh only.
    catalog.splice(catalog.findIndex(entry => entry.id === 'free-a'), 1)
    resolver.invalidateResolvedGroups()
    expect(resolver.resolvedGroups().free!.members.map(member => member.model)).toEqual(['free-b', 'free-c'])

    // Configured membership and observed readiness stay separate.
    const discovered = await engine.discover(FREE_ONLY, {})
    expect(discovered.chains).toEqual([{
      id: 'free',
      label: 'Free',
      dynamic: true,
      members: [
        { provider: 'fixture', model: 'free-b', state: 'ready' },
        { provider: 'fixture', model: 'free-c', state: 'ready' },
      ],
    }])
    health.push({ provider: 'fixture', model: 'free-b', coolingUntil: 5_000 })
    const cooled = await engine.discover(FREE_ONLY, {})
    expect(cooled.chains[0]!.members).toEqual([
      { provider: 'fixture', model: 'free-b', state: 'cooldown', cooldownUntil: 5_000 },
      { provider: 'fixture', model: 'free-c', state: 'ready' },
    ])
    // Discovery rows exclude paid and unknown-price routes under the free policy.
    expect(discovered.models.map(model => model.model).sort()).toEqual(['free-b', 'free-c'])
  })

  it('refuses a paid, unknown-price, or default hop when the free group is exhausted', async () => {
    const catalog: Entry[] = [free('fixture', 'free-a')]
    const resolver = new ModelChainsResolver(() => ({}), {
      builtinChains: { free: SHIPPED_FREE_CHAIN },
      expandSelector: (selector) => expandSelector(selector as GroupSelector, catalog, undefined, () => true),
      warn: () => {},
    })
    const sources: PeerRoutingSources = {
      catalogue: () => catalog,
      zeroPriceKeys: () => new Set(catalog.filter(zeroPriceKey).map(entry => `${entry.provider}/${entry.id}`)),
      privacy: () => undefined,
      rawEfforts: () => new Map(),
      chains: () => resolver.resolvedGroups(),
      routeHealth: () => [],
      now: () => 1_000,
    }
    const engine = new PeerRoutingEngine(sources, { defaultLimit: 100, maxLimit: 500 })

    // Exhaust the only free member through the catalogue, not the group.
    catalog.length = 0
    resolver.invalidateResolvedGroups()
    // With no live selector match the shipped group falls back to its cold-start
    // seed links. Those are candidates only: routing still has no live
    // zero-price fact for them, so the engine refuses every hop below.
    expect(resolver.resolvedGroups().free?.members.map(member => `${member.provider}/${member.model}`))
      .toEqual(SHIPPED_FREE_FALLBACK_LINKS.map(link => `${link.provider}/${link.model}`))

    await expect(engine.evaluate(FREE_ONLY, { provider: '', model: '', chain: 'free' }))
      .resolves.toEqual({
        allowed: false,
        reason: 'unknown-route',
        denied: `${SHIPPED_FREE_FALLBACK_LINKS[0]!.provider}/${SHIPPED_FREE_FALLBACK_LINKS[0]!.model}`,
      })
    await expect(engine.evaluate(FREE_ONLY, { provider: 'fixture', model: 'free-a', chain: 'free' }))
      .resolves.toEqual({
        allowed: false,
        reason: 'unknown-route',
        denied: `${SHIPPED_FREE_FALLBACK_LINKS[0]!.provider}/${SHIPPED_FREE_FALLBACK_LINKS[0]!.model}`,
      })

    // A paid or unpriced route can never become the fallback.
    catalog.push(paid('fixture', 'paid'), { provider: 'fixture', id: 'unpriced', tools: true, contextWindow: 131_072 })
    resolver.invalidateResolvedGroups()
    await expect(engine.evaluate(FREE_ONLY, { provider: 'fixture', model: 'paid' }))
      .resolves.toEqual({ allowed: false, reason: 'price-unproven', denied: 'fixture/paid' })
    await expect(engine.evaluate(FREE_ONLY, { provider: 'fixture', model: 'unpriced' }))
      .resolves.toEqual({ allowed: false, reason: 'price-unproven', denied: 'fixture/unpriced' })
    // An addressless selection is not "the default route".
    await expect(engine.evaluate(FREE_ONLY, { provider: '', model: '' }))
      .resolves.toEqual({ allowed: false, reason: 'unknown-route', denied: '/' })

    // A stale or ambiguous catalogue mount permits nothing: the resolver's
    // artifact is not trusted without live facts for every member.
    const stale = new PeerRoutingEngine({ ...sources, catalogue: () => [] }, { defaultLimit: 100, maxLimit: 500 })
    await expect(stale.evaluate(FREE_ONLY, { provider: '', model: '', chain: 'free' }))
      .resolves.toEqual({
        allowed: false,
        reason: 'unknown-route',
        denied: `${SHIPPED_FREE_FALLBACK_LINKS[0]!.provider}/${SHIPPED_FREE_FALLBACK_LINKS[0]!.model}`,
      })
    await expect(stale.evaluate(FREE_ONLY, { provider: 'fixture', model: 'paid' }))
      .resolves.toEqual({ allowed: false, reason: 'unknown-route', denied: 'fixture/paid' })
  })
})
