/**
 * feedback-triage unit suite: the prompt, the tolerant JSON extractor, and the
 * service seam (a fake runner proving fail-soft nulls and pass-through).
 * The real isolated-session run is exercised by integration on a device.
 */

import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { buildTriagePrompt, Config, DEFAULT_TRIAGE_ROUTE, FeedbackTriageSession, parseTriage, resolveTriageRoute, TRIAGE_CATEGORIES, triageAgentOptions } from '../src/index.ts'

describe('buildTriagePrompt', () => {
  it('embeds the message, category, and sections and pins the contract', () => {
    const prompt = buildTriagePrompt({
      message: 'the diff view is unreadable',
      category: 'product-interaction',
      sections: { system: { app: { name: 'deepseek-harness', version: '1.2.3', commit: '' }, platform: 'darwin', arch: 'arm64', node: 'v22', providers: [], defaultModel: null } },
    })
    expect(prompt).toContain('the diff view is unreadable')
    expect(prompt).toContain('product-interaction')
    expect(prompt).toContain('"platform": "darwin"')
    expect(prompt).toContain('"severity"')
    for (const category of TRIAGE_CATEGORIES) expect(prompt).toContain(category)
  })
})

describe('parseTriage', () => {
  const valid = { category: 'service-stability', severity: 'high', summary: 'the update rolled back twice' }

  it('parses a bare JSON object', () => {
    expect(parseTriage(JSON.stringify(valid))).toEqual(valid)
  })

  it('parses fenced and prose-wrapped JSON', () => {
    expect(parseTriage(`Here is the answer:\n\`\`\`json\n${JSON.stringify(valid)}\n\`\`\`\nDone.`)).toEqual(valid)
    expect(parseTriage(`Sure — ${JSON.stringify({ ...valid, details: 'extra' })} — thanks`)).toEqual({ ...valid, details: 'extra' })
  })

  it('rejects anything outside the strict contract', () => {
    expect(parseTriage('no json here')).toBeNull()
    expect(parseTriage(JSON.stringify({ ...valid, category: 'made-up' }))).toBeNull()
    expect(parseTriage(JSON.stringify({ ...valid, severity: 'critical' }))).toBeNull()
    expect(parseTriage(JSON.stringify({ ...valid, summary: '   ' }))).toBeNull()
    expect(parseTriage(JSON.stringify({ ...valid, details: 42 }))).toBeNull()
    expect(parseTriage('{"category":"service-stability","severity":"high"')).toBeNull()
  })
})

describe('FeedbackTriageSession service', () => {
  it('delegates to the runner seam and returns its answer', async () => {
    const service = new FeedbackTriageSession(new Context())
    service.runner = async () => ({ category: 'resource-cost', severity: 'low', summary: 'slow scan' })
    expect(await service.triage({ message: 'scan is slow', sections: {} }))
      .toEqual({ category: 'resource-cost', severity: 'low', summary: 'slow scan' })
  })

  it('returns null when the runner throws or returns null (fail-soft)', async () => {
    const service = new FeedbackTriageSession(new Context())
    service.runner = async () => { throw new Error('model down') }
    expect(await service.triage({ message: 'x', sections: {} })).toBeNull()
    service.runner = async () => null
    expect(await service.triage({ message: 'x', sections: {} })).toBeNull()
  })
})

describe('feedback triage default route', () => {
  it('defaults to the free model group and stays configurable', () => {
    expect(DEFAULT_TRIAGE_ROUTE).toEqual({ provider: '', model: '', chain: 'free' })
    expect(Config({} as never)).toMatchObject({ provider: '', model: '', chain: 'free' })
    expect(Config({ provider: 'acme', model: 'own', chain: 'stable' } as never)).toMatchObject({
      provider: 'acme', model: 'own', chain: 'stable',
    })
  })
})

describe('resolveTriageRoute', () => {
  it('resolves the free group head live, skipping cooling members', () => {
    const ctx = new Context()
    ctx.provide('modelChains', {
      resolve: (id: string) => id === 'free'
        ? { id, links: [{ provider: 'kilo', model: 'cooling/free' }, { provider: 'kilo', model: 'ready/free' }] }
        : undefined,
    } as never)
    ctx.provide('llm', {
      routeHealth: () => [{ provider: 'kilo', model: 'cooling/free', coolingUntil: Date.now() + 60_000 }],
    } as never)
    expect(resolveTriageRoute(ctx, '', '', 'free')).toEqual({ provider: 'kilo', model: 'ready/free', chain: 'free' })
    // No group service: the frozen fallback answers the read.
    expect(resolveTriageRoute(new Context(), '', '', 'free')).toEqual({
      provider: 'kilo', model: 'baidu/ernie-5.5-flash-preview:free', chain: 'free',
    })
    // An explicit operator route stays concrete and configurable.
    expect(resolveTriageRoute(ctx, 'acme', 'paid', 'free')).toEqual({ provider: 'acme', model: 'paid', chain: 'free' })
  })
})

describe('triageAgentOptions', () => {
  it('builds live group options whose resolver moves to another member when the head is cooling', () => {
    const ctx = new Context()
    let cooling = false
    ctx.provide('modelChains', {
      resolve: (id: string) => id === 'free'
        ? { id, links: [{ provider: 'kilo', model: 'alpha' }, { provider: 'kilo', model: 'beta' }] }
        : undefined,
    } as never)
    ctx.provide('llm', {
      listProviders: () => [],
      routeHealth: () => cooling ? [{ provider: 'kilo', model: 'alpha', coolingUntil: Date.now() + 60_000 }] : [],
    } as never)
    const options = triageAgentOptions(ctx, { provider: '', model: '', chain: 'free' })
    expect(options.provider).toBe('kilo')
    expect(options.model).toBe('alpha')
    expect(options.groupIntent?.()).toEqual({ provider: '', model: '', chain: 'free' })
    cooling = true
    expect(options.provider).toBe('kilo')
    expect(options.model).toBe('beta')
    expect(options.resolveGroupHead?.('free')).toEqual({ provider: 'kilo', model: 'beta' })
  })
})
