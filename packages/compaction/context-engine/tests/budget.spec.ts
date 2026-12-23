import { describe, expect, it } from 'vitest'
import fc from 'fast-check'
import { budgetRatio, raiseBudgetForFixedLayers, resolveBudget } from '../src/budget.ts'
import { defaultContextSettings, type ContextSettings } from '../src/settings.ts'

const settings = defaultContextSettings()

function resolve(window: number, overrides = {}) {
  return resolveBudget({ window, outputReserve: Math.round(window * 0.08), settings, overrides })
}

describe('budget curve table', () => {
  const rows = [
    { window: 32_000, soft: 20_800, hard: 25_600, target: 10_400, tail: 4_160 },
    { window: 64_000, soft: 41_600, hard: 51_200, target: 20_800, tail: 8_320 },
    { window: 128_000, soft: 68_800, hard: 102_400, target: 34_400, tail: 13_760 },
    { window: 200_000, soft: 93_000, hard: 160_000, target: 46_500, tail: 18_600 },
    { window: 400_000, soft: 141_000, hard: 320_000, target: 70_500, tail: 28_200 },
    { window: 1_000_000, soft: 200_000, hard: 800_000, target: 100_000, tail: 40_000 },
  ]
  for (const row of rows) {
    it(`resolves ${String(row.window)} within the D3 table`, () => {
      const budget = resolve(row.window)
      expect(budget.soft).toBeGreaterThanOrEqual(row.soft * 0.94)
      expect(budget.soft).toBeLessThanOrEqual(row.soft * 1.05)
      expect(budget.target).toBeGreaterThanOrEqual(row.target * 0.94)
      expect(budget.target).toBeLessThanOrEqual(row.target * 1.05)
      expect(budget.tail).toBeGreaterThanOrEqual(row.tail * 0.94)
      expect(budget.tail).toBeLessThanOrEqual(row.tail * 1.05)
      expect(budget.hard).toBeGreaterThanOrEqual(row.hard * 0.9)
      expect(budget.hard).toBeLessThanOrEqual(row.hard * 1.1)
    })
  }

  it('caps the 32k soft limit by rMax', () => {
    expect(budgetRatio(32_000, settings)).toBe(0.65)
    expect(resolveBudget({ window: 32_000, outputReserve: 0, settings }).soft).toBe(20_800)
  })

  it('reaches rMin at and above the curve end', () => {
    expect(budgetRatio(1_048_576, settings)).toBeCloseTo(0.2, 5)
    expect(budgetRatio(4_000_000, settings)).toBeCloseTo(0.2, 5)
  })


  it('keeps the shipped endpoints when the shape exponent moves', () => {
    const shaped: ContextSettings = {
      ...settings,
      budget: { ...settings.budget, exponent: 2 },
    }
    // Endpoints stay pinned; the interior share moves above the linear curve.
    expect(budgetRatio(settings.budget.w0, shaped)).toBeCloseTo(settings.budget.rMax, 6)
    expect(budgetRatio(settings.budget.w1, shaped)).toBeCloseTo(settings.budget.rMin, 6)
    const mid = Math.sqrt(settings.budget.w0 * settings.budget.w1)
    expect(budgetRatio(mid, shaped)).toBeGreaterThan(budgetRatio(mid, settings))
  })

  it('honours an edited 1M soft-limit anchor through rMin', () => {
    const edited: ContextSettings = {
      ...settings,
      budget: { ...settings.budget, rMin: 0.25 },
    }
    expect(budgetRatio(1_048_576, edited)).toBeCloseTo(0.25, 6)
    expect(resolveBudget({ window: 1_048_576, outputReserve: 0, settings: edited }).soft).toBe(262_144)
    // Derived limits follow the edited anchor.
    expect(resolveBudget({ window: 1_048_576, outputReserve: 0, settings: edited }).target).toBe(131_072)
  })
})

describe('fixed-layer floor', () => {
  it('raises soft/hard/target above fixed layers and the protected tail', () => {
    const budget = resolveBudget({ window: 128_000, settings })
    const effective = raiseBudgetForFixedLayers(budget, 40_000, 8_192, 20_000)
    expect(effective.raised).toBe(true)
    expect(effective.fixedTokens).toBe(40_000)
    expect(effective.protectedTailTokens).toBe(20_000)
    expect(effective.floorTokens).toBe(60_000)
    expect(effective.fits).toBe(true)
    expect(effective.budget.target).toBeGreaterThanOrEqual(60_000)
    expect(effective.budget.target).toBeLessThan(effective.budget.soft)
    expect(effective.budget.soft).toBeLessThan(effective.budget.hard)
    expect(effective.budget.hard).toBeLessThanOrEqual(budget.maxHard ?? budget.window ?? 0)
  })

  it('leaves a budget alone when the fixed layers already leave working room', () => {
    const budget = resolve(131_072)
    const effective = raiseBudgetForFixedLayers(budget, 4_000, 8_192)
    expect(effective.raised).toBe(false)
    expect(effective.fits).toBe(true)
    expect(effective.budget).toEqual(budget)
  })

  it('never lifts hard past the physical ceiling and keeps target < soft < hard', () => {
    for (const window of [32_768, 128_000, 200_000, 1_000_000]) {
      for (const share of [0.2, 0.4, 0.6]) {
        const budget = resolveBudget({ window, settings })
        const effective = raiseBudgetForFixedLayers(
          budget, Math.round(window * share), settings.budget.minWorkingTokens, budget.tail,
        )
        expect(effective.budget.hard).toBeLessThanOrEqual(budget.maxHard ?? window)
        expect(effective.budget.hard).toBeLessThanOrEqual(window)
        expect(effective.budget.target).toBeLessThan(effective.budget.soft)
        expect(effective.budget.soft).toBeLessThan(effective.budget.hard)
        expect(effective.fits).toBe(true)
      }
    }
  })

  it('shrinks the protected tail before raising limits', () => {
    const budget = resolveBudget({ window: 200_000, settings })
    const effective = raiseBudgetForFixedLayers(budget, 150_000, 8_192, 30_000)
    expect(effective.shrunkTailTokens).toBeGreaterThan(0)
    expect(effective.protectedTailTokens).toBeLessThan(30_000)
    expect(effective.fits).toBe(true)
    expect(effective.budget.hard).toBeLessThanOrEqual(budget.maxHard ?? 200_000)
    expect(effective.budget.target).toBeLessThan(effective.budget.soft)
    expect(effective.budget.soft).toBeLessThan(effective.budget.hard)
  })

  it('reports a fixed-layer overflow clearly instead of exceeding the window', () => {
    const budget = resolveBudget({ window: 32_000, outputReserve: 2_560, settings })
    const effective = raiseBudgetForFixedLayers(budget, 30_000, 8_192, 0)
    expect(effective.fits).toBe(false)
    expect(effective.overflowTokens).toBeGreaterThan(0)
    expect(effective.budget.hard).toBeLessThanOrEqual(budget.maxHard ?? 32_000)
    expect(effective.budget.target).toBeLessThan(effective.budget.soft)
    expect(effective.budget.soft).toBeLessThan(effective.budget.hard)
  })
})

describe('budget invariants', () => {
  it('keeps soft non-decreasing in W', () => {
    fc.assert(fc.property(fc.integer({ min: 1_000, max: 2_000_000 }), fc.integer({ min: 1_000, max: 2_000_000 }), (a, b) => {
      const low = Math.min(a, b)
      const high = Math.max(a, b)
      expect(resolve(low).soft).toBeLessThanOrEqual(resolve(high).soft)
    }))
  })

  it('never exceeds the physical input budget and orders target < soft < hard', () => {
    fc.assert(fc.property(fc.integer({ min: 8_000, max: 2_000_000 }), fc.integer({ min: 0, max: 200_000 }), (window, reserve) => {
      const budget = resolveBudget({ window, outputReserve: reserve, settings })
      const physical = window - reserve - Math.round(window * settings.budget.safetyMarginRatio)
      expect(budget.hard).toBeLessThanOrEqual(Math.max(0, physical))
      expect(budget.target).toBeLessThanOrEqual(budget.soft)
      if (budget.soft > 0 && physical >= budget.soft) expect(budget.soft).toBeLessThanOrEqual(budget.hard)
    }))
  })

  it('clamps degenerate inputs', () => {
    const zero = resolveBudget({ window: 0, settings })
    expect(zero).toMatchObject({ soft: 0, hard: 0, target: 0, tail: 0 })
    const missingReserve = resolveBudget({ window: 64_000, settings })
    expect(missingReserve.hard).toBeGreaterThan(0)
    expect(Number.isFinite(missingReserve.hard)).toBe(true)
  })

  it('keeps board and keeper clamps inside the settings bounds', () => {
    for (const window of [32_000, 64_000, 1_000_000]) {
      const budget = resolve(window)
      expect(budget.board).toBeGreaterThanOrEqual(settings.board.min)
      expect(budget.board).toBeLessThanOrEqual(settings.board.max)
      expect(budget.keeper).toBeGreaterThanOrEqual(settings.keeper.blockMin)
      expect(budget.keeper).toBeLessThanOrEqual(settings.keeper.blockMax)
    }
  })

  it('scales tailToolKeep and spillInline from the soft budget', () => {
    expect(resolve(64_000).tailToolKeep).toBe(8)
    expect(resolve(1_000_000).tailToolKeep).toBeGreaterThan(8)
    expect(resolve(1_000_000).spillInline).toBeGreaterThan(resolve(64_000).spillInline)
  })
})

describe('budget overrides', () => {
  const full: ContextSettings = settings

  it('replaces the curve soft output and derives dependent keys from it', () => {
    const budget = resolveBudget({
      window: 1_000_000,
      outputReserve: 0,
      settings: full,
      overrides: { session: { soft: 150_000 } },
    })
    expect(budget.soft).toBe(150_000)
    expect(budget.target).toBe(75_000)
    expect(budget.tail).toBe(30_000)
  })

  it('accepts direct hard/target/tail overrides', () => {
    const budget = resolveBudget({
      window: 1_000_000,
      outputReserve: 0,
      settings: full,
      overrides: { session: { soft: 150_000, hard: 170_000, target: 60_000, tail: 20_000 } },
    })
    expect(budget).toMatchObject({ soft: 150_000, hard: 170_000, target: 60_000, tail: 20_000 })
  })

  it('applies precedence session > preset > keyed > model > provider', () => {
    const budget = resolveBudget({
      window: 1_000_000,
      outputReserve: 0,
      settings: full,
      overrides: {
        identity: { provider: 'p', model: 'm', preset: 'preset-a', session: 'session-a' },
        provider: { soft: 110_000 },
        model: { soft: 120_000 },
        keyed: { 'p/m': { soft: 130_000 } },
        preset: { soft: 140_000 },
        session: { soft: 150_000 },
      },
    })
    expect(budget.soft).toBe(150_000)

    const withoutSession = resolveBudget({
      window: 1_000_000,
      outputReserve: 0,
      settings: full,
      overrides: {
        identity: { provider: 'p', model: 'm', preset: 'preset-a' },
        provider: { soft: 110_000 },
        model: { soft: 120_000 },
        keyed: { 'p/m': { soft: 130_000 } },
        preset: { soft: 140_000 },
      },
    })
    expect(withoutSession.soft).toBe(140_000)
  })

  it('reads keyed shipped overrides without multiplying them', () => {
    const withKey = defaultContextSettings()
    withKey.budget.overrides['p/m'] = { soft: 150_000 }
    const budget = resolveBudget({
      window: 1_000_000,
      outputReserve: 0,
      settings: withKey,
      overrides: { identity: { provider: 'p', model: 'm' } },
    })
    expect(budget.soft).toBe(150_000)
  })

  it('derives hard from hardRatio and target from targetRatio (W64b)', () => {
    const edited: ContextSettings = {
      ...settings,
      budget: { ...settings.budget, hardRatio: 0.7, targetRatio: 0.4 },
    }
    const budget = resolveBudget({ window: 200_000, outputReserve: 10_000, settings: edited })
    expect(budget.hard).toBe(140_000)
    expect(budget.target).toBe(Math.round(budget.soft * 0.4))
    // The physical input budget always wins.
    const tight = resolveBudget({ window: 100_000, outputReserve: 20_000, settings: edited })
    expect(tight.hard).toBeLessThanOrEqual(100_000 - 20_000 - 2_000)
  })

  it('records the effective window the limits were resolved against (W64)', () => {
    const budget = resolveBudget({ window: 219_986, outputReserve: 8_000, settings: full })
    expect(budget.window).toBe(219_986)
    expect(budget.hard).toBeLessThanOrEqual(budget.window ?? 0)
  })

  it('never lets a hard override exceed the physical input budget', () => {
    const budget = resolveBudget({
      window: 64_000,
      outputReserve: 8_000,
      settings: full,
      overrides: { session: { hard: 999_999 } },
    })
    expect(budget.hard).toBe(64_000 - 8_000 - Math.round(64_000 * 0.02))
  })
})
