import { describe, expect, it } from 'vitest'
import { readSubagentLimitSettings, SubagentRuntime, type SubagentSettingsHandle } from '../src/index.ts'

/** A minimal `Volatile<number>` stand-in that always answers one value. */
function volatile(value: number): { get: () => number } {
  return { get: () => value }
}

/** A runtime-shaped object carrying only the fields the limit getters read. */
function runtimeWith(settings: SubagentSettingsHandle | undefined): SubagentRuntime {
  const fake = {
    config: {
      maxDepth: volatile(1),
      maxActiveSubagents: volatile(8),
      settlementReportMaxChars: volatile(12_000),
      settlementReportMaxImages: volatile(4),
      settlementReportHardMaxChars: volatile(200_000),
      settlementReportOutlineMaxChars: volatile(1_500),
      settlementSpillMaxLineChars: volatile(1_800),
      settlementSpillTimeoutMs: volatile(5_000),
      stallTimeoutMs: volatile(900_000),
    },
    ctx: { get: (name: string) => name === 'settings' ? settings : undefined },
  }
  return Object.assign(Object.create(SubagentRuntime.prototype) as object, fake) as unknown as SubagentRuntime
}

function settingsWith(subagents: Record<string, unknown>): SubagentSettingsHandle {
  return {
    describe: () => [{ ns: 'enpoi-orchestration', value: { parameters: { subagents } } }],
  }
}

describe('subagent limit settings', () => {
  it('reads the operator group and converts stall seconds to milliseconds', () => {
    expect(readSubagentLimitSettings(settingsWith({
      maxDepth: 2,
      maxActive: 3,
      stallTimeoutSec: 120,
      settlementReportMaxChars: 6_000,
    }))).toEqual({
      maxDepth: 2,
      maxActive: 3,
      stallTimeoutMs: 120_000,
      settlementReportMaxChars: 6_000,
    })
  })

  it('ignores malformed leaves and a missing document', () => {
    expect(readSubagentLimitSettings(settingsWith({ maxDepth: -1, maxActive: 0, stallTimeoutSec: 'x' }))).toEqual({})
    expect(readSubagentLimitSettings({ describe: () => [{ ns: 'other', value: {} }] })).toEqual({})
    expect(readSubagentLimitSettings(undefined)).toEqual({})
    expect(readSubagentLimitSettings({ describe: () => { throw new Error('boom') } })).toEqual({})
  })

  it('prefers settings over the loader config, and the config over the code default', () => {
    const configured = runtimeWith(undefined)
    expect(configured.maxActiveSubagents).toBe(8)
    expect(configured.resolveMaxDepth(undefined)).toBe(1)
    expect(configured.stallTimeoutMs).toBe(900_000)

    const overridden = runtimeWith(settingsWith({ maxDepth: 3, maxActive: 2, stallTimeoutSec: 60 }))
    expect(overridden.maxActiveSubagents).toBe(2)
    expect(overridden.resolveMaxDepth(undefined)).toBe(3)
    expect(overridden.stallTimeoutMs).toBe(60_000)
    // An explicit per-call depth is still the most specific choice.
    expect(overridden.resolveMaxDepth(5)).toBe(5)
    expect(overridden.resolveMaxDepth('provider-managed')).toBeUndefined()
  })

  it('applies settings to the settlement caps too', () => {
    const overridden = runtimeWith(settingsWith({
      settlementReportMaxChars: 7_000,
      settlementReportMaxImages: 2,
      settlementReportHardMaxChars: 90_000,
      settlementReportOutlineMaxChars: 900,
      settlementSpillMaxLineChars: 1_000,
      settlementSpillTimeoutMs: 2_500,
    }))
    expect(overridden.settlementReportMaxChars).toBe(7_000)
    expect(overridden.settlementReportMaxImages).toBe(2)
    expect(overridden.settlementReportHardMaxChars).toBe(90_000)
    expect(overridden.settlementReportOutlineMaxChars).toBe(900)
    expect(overridden.settlementSpillMaxLineChars).toBe(1_000)
    expect(overridden.settlementSpillTimeoutMs).toBe(2_500)
  })
})
