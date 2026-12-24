/** Stale chain members (doc 115 §2): dropped with a warning instead of failing the request. */
import { describe, expect, it } from 'vitest'
import { ModelChainsResolver, parseChainEntry } from '../src/index.ts'

const CATALOGUE: Record<string, 'available' | 'missing' | 'deprecated'> = {
  'kilo/free-a': 'available',
  'opencode-go/subq-savant-1.4-free': 'deprecated',
}

function routeState(provider: string, model: string): 'available' | 'missing' | 'deprecated' | 'unknown' {
  return CATALOGUE[`${provider}/${model}`] ?? 'missing'
}

describe('model-chains stale member skipping', () => {
  it('skips a stale explicit link, keeps the next member, and reports it once', () => {
    const warnings: string[] = []
    const stale: { chainId: string; provider: string; model: string; reason: string }[] = []
    const resolver = new ModelChainsResolver(() => ({}), {
      builtinChains: {
        free: {
          links: [
            { provider: 'opencode-go', model: 'subq-savant-1.4-free' },
            { provider: 'kilo', model: 'free-a' },
          ],
        },
      },
      routeState,
      warn: line => { warnings.push(line) },
      onStaleMember: info => { stale.push(info) },
    })
    const resolved = resolver.resolve('free')
    expect(resolved?.links).toEqual([{ provider: 'kilo', model: 'free-a' }])
    expect(stale).toEqual([{ chainId: 'free', provider: 'opencode-go', model: 'subq-savant-1.4-free', reason: 'deprecated in the live catalogue' }])
    expect(warnings.some(line => line.includes('skipped stale member') && line.includes('opencode-go/subq-savant-1.4-free'))).toBe(true)
    resolver.resolve('free')
    expect(stale).toHaveLength(1)
  })

  it('keeps the declared group empty when every member is stale', () => {
    const stale: string[] = []
    const resolver = new ModelChainsResolver(() => ({
      dead: { links: [{ provider: 'opencode-go', model: 'subq-savant-1.4-free' }] },
    }), {
      routeState,
      warn: () => {},
      onStaleMember: info => { stale.push(`${info.provider}/${info.model}`) },
    })
    const empty = resolver.resolve('dead')
    expect(empty).toMatchObject({ id: 'dead', links: [] })
    expect(stale).toEqual(['opencode-go/subq-savant-1.4-free'])
  })

  it('skips a stale plain provider/model route reference', () => {
    const stale: string[] = []
    const resolver = new ModelChainsResolver(() => ({}), {
      routeState,
      warn: () => {},
      onStaleMember: info => { stale.push(`${info.provider}/${info.model}`) },
    })
    expect(resolver.resolve('opencode-go/subq-savant-1.4-free')).toBeUndefined()
    expect(resolver.resolve('kilo/free-a')).toMatchObject({ links: [{ provider: 'kilo', model: 'free-a' }] })
    expect(stale).toEqual(['opencode-go/subq-savant-1.4-free'])
  })

  it('reports a retired route as unusable and keeps an unknown one usable', () => {
    const resolver = new ModelChainsResolver(() => ({}), {
      routeState: (provider, model) => provider === 'unlisted' ? 'unknown' : routeState(provider, model),
      warn: () => {},
    })
    expect(resolver.usable('opencode-go', 'subq-savant-1.4-free')).toBe(false)
    expect(resolver.usable('kilo', 'gone')).toBe(false)
    expect(resolver.usable('kilo', 'free-a')).toBe(true)
    expect(resolver.usable('unlisted', 'any')).toBe(true)
    expect(new ModelChainsResolver(() => ({}), { warn: () => {} }).usable('kilo', 'gone')).toBe(true)
  })

  it('drops a stale member from the resolved-groups projection with a warning', () => {
    const resolver = new ModelChainsResolver(() => ({
      free: {
        links: [
          { provider: 'opencode-go', model: 'subq-savant-1.4-free' },
          { provider: 'kilo', model: 'free-a' },
        ],
      },
    }), { routeState, warn: () => {} })
    const groups = resolver.resolvedGroups()
    expect(groups.free?.members).toEqual([{ provider: 'kilo', model: 'free-a' }])
    expect(groups.free?.warnings.some(line => line.includes('skipped stale member'))).toBe(true)
    expect(parseChainEntry('free', { links: [{ provider: 'kilo', model: 'free-a' }] }, () => {})?.links).toHaveLength(1)
  })
})
