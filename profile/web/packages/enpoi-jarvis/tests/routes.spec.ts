/** Shared route resolution (doc 115 §1/§2): chain ids, first ready member, stale refs, allowedRoutes. */
import { expect, it } from 'vitest'
import {
  reportRouteDiagnostic, resolveRouteReference, routeAllowedByPatterns, type ModelChainsLike,
} from '../src/routes.ts'

interface Services {
  modelChains?: ModelChainsLike
  catalogRules?: { catalogue?: () => readonly { provider: string; id: string; deprecated?: boolean }[]; decide?: (p: string, m: string) => { deprecated?: boolean } | undefined }
  llm?: { resolveModelInfo?: (p: string, m: string) => Promise<unknown>; routeHealth?: () => readonly { provider: string; model: string; coolingUntil?: number }[] }
  diagnostics?: { report: (request: { kind?: string; message?: string }) => void }
}

function fakeCtx(services: Services) {
  return {
    get: (name: string) => (services as Record<string, unknown>)[name],
  } as never
}

const CATALOGUE = [
  { provider: 'opencode-go', id: 'subq-savant-1.4-free', deprecated: true },
  { provider: 'opencode-go', id: 'deepseek-v4.1-flash' },
  { provider: 'kilo', id: 'free-a' },
]

it('resolves a chain id to its first ready member and carries the chain id', async () => {
  const ctx = fakeCtx({
    modelChains: {
      declared: () => true,
      resolveWhenReady: async () => ({
        id: 'free',
        links: [
          { provider: 'opencode-go', model: 'subq-savant-1.4-free' },
          { provider: 'kilo', model: 'free-a' },
        ],
      }),
    },
    catalogRules: {
      catalogue: () => CATALOGUE,
      decide: (provider, model) => CATALOGUE.find(entry => entry.provider === provider && entry.id === model),
    },
  })
  const resolved = await resolveRouteReference(ctx, 'free')
  expect(resolved).toMatchObject({ ok: true, provider: 'kilo', model: 'free-a', chain: 'free', source: 'chain', route: 'kilo/free-a' })
})

it('skips cooling members and refuses a chain with no ready member', async () => {
  const coolingCtx = fakeCtx({
    modelChains: {
      declared: id => id === 'free',
      resolveWhenReady: async () => ({
        id: 'free',
        links: [{ provider: 'kilo', model: 'free-a' }, { provider: 'opencode-go', model: 'deepseek-v4.1-flash' }],
      }),
    },
    catalogRules: {
      catalogue: () => CATALOGUE,
      decide: (p, m) => CATALOGUE.find(e => e.provider === p && e.id === m),
    },
    llm: { routeHealth: () => [{ provider: 'kilo', model: 'free-a', coolingUntil: Date.now() + 60_000 }] },
  })
  expect(await resolveRouteReference(coolingCtx, 'free')).toMatchObject({ ok: true, provider: 'opencode-go', model: 'deepseek-v4.1-flash', chain: 'free' })

  const staleCtx = fakeCtx({
    modelChains: {
      declared: () => true,
      resolveWhenReady: async () => ({ id: 'dead', links: [{ provider: 'opencode-go', model: 'subq-savant-1.4-free' }] }),
    },
    catalogRules: {
      catalogue: () => CATALOGUE,
      decide: (p, m) => CATALOGUE.find(e => e.provider === p && e.id === m),
    },
  })
  const refused = await resolveRouteReference(staleCtx, 'dead')
  expect(refused.ok).toBe(false)
  if (!refused.ok) expect(refused.reason).toContain('stale')
})

it('accepts provider/model routes with slash-bearing model ids and refuses stale or unknown references', async () => {
  const ctx = fakeCtx({
    catalogRules: {
      catalogue: () => CATALOGUE,
      decide: (p, m) => CATALOGUE.find(e => e.provider === p && e.id === m),
    },
  })
  expect(await resolveRouteReference(ctx, 'kilo/free-a')).toMatchObject({ ok: true, provider: 'kilo', model: 'free-a', source: 'route' })
  const stale = await resolveRouteReference(ctx, 'opencode-go/subq-savant-1.4-free')
  expect(stale).toMatchObject({ ok: false })
  if (!stale.ok) expect(stale.reason).toMatch(/deprecated|stale/u)
  const missing = await resolveRouteReference(ctx, 'opencode-go/gone')
  expect(missing).toMatchObject({ ok: false })
  const unknownChain = await resolveRouteReference(ctx, 'no-such-group')
  expect(unknownChain).toMatchObject({ ok: false })
  if (!unknownChain.ok) expect(unknownChain.reason).toMatch(/unknown chain or route/u)
  const noSlash = await resolveRouteReference(ctx, 'justwords')
  expect(noSlash).toMatchObject({ ok: false })
})

it('accepts chain ids, member routes and wildcards in allowedRoutes semantics', () => {
  expect(routeAllowedByPatterns('free', [])).toBe(true)
  expect(routeAllowedByPatterns('free', ['free'])).toBe(true)
  expect(routeAllowedByPatterns('free', ['kilo/free-*'], { ok: true, provider: 'kilo', model: 'free-a', chain: 'free', source: 'chain', route: 'kilo/free-a' })).toBe(true)
  expect(routeAllowedByPatterns('free', ['opencode-go/*'], { ok: true, provider: 'kilo', model: 'free-a', chain: 'free', source: 'chain', route: 'kilo/free-a' })).toBe(false)
  expect(routeAllowedByPatterns('kilo/free-a', ['kilo/*'])).toBe(true)
  expect(routeAllowedByPatterns('kilo/free-a', ['*'])).toBe(true)
})

it('reports a diagnostics row naming a stale reference', () => {
  const reports: { kind?: string; message?: string }[] = []
  const ctx = fakeCtx({ diagnostics: { report: request => { reports.push(request) } } })
  reportRouteDiagnostic(ctx, 'model-routes/stale-route', 'configured job route "x/y" is stale', () => {})
  expect(reports).toEqual([{ kind: 'model-routes/stale-route', message: 'configured job route "x/y" is stale' }])
})
