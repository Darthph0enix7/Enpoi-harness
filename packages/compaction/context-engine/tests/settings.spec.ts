import { describe, expect, it } from 'vitest'
import {
  contextSettingsSchema,
  defaultContextSettings,
  resolveContextSettings,
} from '../src/settings.ts'

describe('context settings namespace', () => {
  it('ships the D3 §13 defaults', () => {
    const settings = defaultContextSettings()
    expect(settings.enabled).toBe(true)
    expect(settings.engine).toBe('legacy')
    expect(settings.budget).toMatchObject({
      rMax: 0.65,
      rMin: 0.20,
      w0: 65_536,
      w1: 1_048_576,
      hardFactor: 1.4,
      safetyMarginRatio: 0.02,
      postFoldRatio: 0.5,
      tailRatio: 0.2,
      tailToolKeep: 'auto',
      digestBatchRatio: 0.15,
      exponent: 1,
      overrides: {},
    })
    expect(settings.keeper).toMatchObject({ enabled: true, chain: 'free', holdTimeoutSec: 600, blockRatio: 0.04, blockMin: 2_000, blockMax: 16_000, outputFloorTokens: 768 })
    expect(settings.modelSwitch).toMatchObject({ keeperTimeoutMs: 120_000 })
    expect(settings.subagents).toMatchObject({ keeper: 'deterministic' })
    expect(settings.compartments).toMatchObject({ pasteKeepChars: 2_000, detReportChars: 2_000, factsTokens: 4_000, budgetRatio: 0.18 })
    expect(settings.board).toMatchObject({ ratio: 0.05, min: 2_000, max: 12_000, subagentsWrite: false })
    expect(settings.recall).toMatchObject({
      hintCount: 4, hintTokens: 1_200, snippetChars: 1_200, recencyHalfLifeDays: 30, supersedeSim: 0.86,
    })
    expect(settings.embeddings).toMatchObject({ model: 'auto', idleUnloadSec: 300, indexDuringTurns: false })
    expect(settings.media).toMatchObject({ index: 'captions', maxMB: 200 })
    expect(settings.storage.maxProjectMB).toBe(512)
    expect(settings.spill).toMatchObject({ inlineTokens: 'auto', expireUnreferencedDays: 30 })
  })

  it('merges partial overrides without losing defaults', () => {
    const settings = resolveContextSettings({
      engine: 'v2',
      budget: { rMax: 0.7, overrides: { 'p/m': { soft: 150_000 } } },
      board: { max: 4_000 },
    })
    expect(settings.engine).toBe('v2')
    expect(settings.budget.rMax).toBe(0.7)
    expect(settings.budget.rMin).toBe(0.20)
    expect(settings.budget.overrides['p/m']).toEqual({ soft: 150_000 })
    expect(settings.board.max).toBe(4_000)
  })

  it('rejects an unknown engine value', () => {
    expect(() => resolveContextSettings({ engine: 'v3' })).toThrow()
  })

  it('exposes a schemastery schema that serializes', () => {
    const json = contextSettingsSchema.toJSON()
    expect(json).toBeTruthy()
    expect(JSON.stringify(json).length).toBeGreaterThan(100)
  })
})

describe('v2 new-install default (prepared)', () => {
  it('keeps every existing document and shipped default on legacy until the switch is flipped', async () => {
    const { resolveNewInstallContextSettings, V2_DEFAULT_FOR_NEW_INSTALLS } = await import('../src/settings.ts')
    expect(V2_DEFAULT_FOR_NEW_INSTALLS).toBe(false)
    expect(resolveNewInstallContextSettings({}).engine).toBe('legacy')
    expect(defaultContextSettings().engine).toBe('legacy')
  })

  it('selects v2 only for a new install with no explicit engine', async () => {
    const { resolveNewInstallContextSettings } = await import('../src/settings.ts')
    expect(resolveNewInstallContextSettings({}, true).engine).toBe('v2')
    expect(resolveNewInstallContextSettings({ budget: { rMax: 0.5 } }, true).engine).toBe('v2')
  })

  it('never overrides an explicitly stored engine', async () => {
    const { resolveNewInstallContextSettings } = await import('../src/settings.ts')
    expect(resolveNewInstallContextSettings({ engine: 'legacy' }, true).engine).toBe('legacy')
    expect(resolveNewInstallContextSettings({ engine: 'v2' }, false).engine).toBe('v2')
  })
})
