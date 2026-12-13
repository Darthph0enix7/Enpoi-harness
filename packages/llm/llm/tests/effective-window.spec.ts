import { describe, expect, it } from 'vitest'
import { effectiveWindowOf } from '../src/effective-window.ts'
import type { LlmResolvedModelInfo } from '../src/types.ts'

/** Minimal exact-resolution fixture; only capacity fields are under test. */
function info(overrides: Partial<LlmResolvedModelInfo> = {}, context?: LlmResolvedModelInfo['context']): LlmResolvedModelInfo {
  return {
    provider: 'cliproxyapi',
    id: 'claude-opus-5-5',
    name: 'Claude Opus 5.5',
    ...context === undefined ? {} : { context },
    ...overrides,
  }
}

describe('effectiveWindowOf', () => {
  it('uses a disclosed combined window as the prompt budget', () => {
    const window = effectiveWindowOf(info({}, { contextWindow: 200_000, source: 'installed' }))
    expect(window.contextWindow).toBe(200_000)
    expect(window.promptTokens).toBe(200_000)
    expect(window.contextDefaulted).toBe(false)
    expect(window.source).toBe('installed')
  })

  it('never binds on a default-source window alone', () => {
    const window = effectiveWindowOf(info({}, { contextWindow: 262_144, source: 'default' }))
    expect(window.contextWindow).toBeUndefined()
    expect(window.contextDefaulted).toBe(true)
    expect(window.promptTokens).toBeUndefined()
  })

  it('prefers a disclosed input-only cap over a larger combined window', () => {
    const window = effectiveWindowOf(info({}, {
      contextWindow: 1_000_000,
      maxInputTokens: 320_000,
      maxInputTokensSource: 'configured',
      source: 'configured',
    }))
    expect(window.promptTokens).toBe(320_000)
    expect(window.maxInputTokens).toBe(320_000)
  })

  it('keeps an input-only cap usable even when the combined window is a default', () => {
    const window = effectiveWindowOf(info({}, {
      contextWindow: 262_144,
      maxInputTokens: 65_536,
      maxInputTokensSource: 'discovered',
      source: 'default',
    }))
    expect(window.contextWindow).toBeUndefined()
    expect(window.promptTokens).toBe(65_536)
  })

  it('ignores a default-source input cap the same way as a default window', () => {
    const window = effectiveWindowOf(info({}, {
      contextWindow: 200_000,
      maxInputTokens: 32_000,
      maxInputTokensSource: 'default',
      source: 'installed',
    }))
    expect(window.maxInputTokens).toBeUndefined()
    expect(window.promptTokens).toBe(200_000)
  })

  it('reports no capacity when the adapter resolved none', () => {
    const window = effectiveWindowOf(info())
    expect(window.promptTokens).toBeUndefined()
    expect(window.contextWindow).toBeUndefined()
    expect(window.contextDefaulted).toBe(true)
  })

  it('carries output capability and its default provenance for sizing consumers', () => {
    const window = effectiveWindowOf(info({
      maxOutputTokens: 128_000,
      maxOutputTokensSource: 'installed',
    }, { contextWindow: 1_000_000, source: 'installed' }))
    expect(window.maxOutputTokens).toBe(128_000)
    expect(window.maxOutputTokensDefaulted).toBe(false)
  })
})
