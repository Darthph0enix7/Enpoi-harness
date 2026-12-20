import { describe, expect, it } from 'vitest'
import {
  BRIEFING_HEADER,
  assembleProjectBriefing,
  briefingRoleEnabled,
  estimateBriefingTokens,
  resolveBriefingTokens,
  truncateBriefing,
  type BriefingSettings,
} from '../src/briefing'

const settings: BriefingSettings = { enabled: true, defaultForRoles: true }

describe('project briefing', () => {
  it('scales the budget to the child window with a 12k ceiling and 600 floor', () => {
    expect(resolveBriefingTokens(1_000_000)).toBe(12_000)
    expect(resolveBriefingTokens(64_000)).toBe(5_120)
    expect(resolveBriefingTokens(2_000)).toBe(600)
    expect(resolveBriefingTokens(undefined)).toBe(12_000)
    expect(resolveBriefingTokens(64_000, 1_500)).toBe(1_500)
    expect(resolveBriefingTokens(64_000, 0)).toBe(5_120)
  })

  it('assembles board + keeper + pointers and omits empty parts', () => {
    const full = assembleProjectBriefing({ board: '# Board\nVision: one hub', keeper: 'Goal: ship' }, 6_000)
    expect(full).toContain(BRIEFING_HEADER)
    expect(full).toContain('Vision: one hub')
    expect(full).toContain('## Current state')
    expect(full).toContain('Goal: ship')
    expect(full).toContain('ctx_search')
    expect(full).toContain('board_read')
    expect(assembleProjectBriefing({}, 6_000)).toBe('')
    expect(assembleProjectBriefing({ board: 'only board' }, 6_000)).not.toContain('Current state')
    expect(assembleProjectBriefing({ keeper: 'only keeper' }, 6_000)).not.toContain('only board')
  })

  it('truncation keeps every heading', () => {
    const text = `# Board\n${'body line\n'.repeat(400)}## Focus\nmore body\n### Next\n${'tail\n'.repeat(100)}`
    const out = truncateBriefing(text, 80)
    expect(out.truncated).toBe(true)
    expect(out.text).toContain('# Board')
    expect(out.text).toContain('## Focus')
    expect(out.text).toContain('### Next')
    expect(out.text).toContain('truncated')
    expect(estimateBriefingTokens(out.text)).toBeLessThanOrEqual(120)
  })

  it('gates roles when a role list is configured', () => {
    expect(briefingRoleEnabled(settings, 'fixer')).toBe(true)
    expect(briefingRoleEnabled(settings, undefined)).toBe(true)
    expect(briefingRoleEnabled({ ...settings, enabled: false }, 'fixer')).toBe(false)
    const scoped: BriefingSettings = { enabled: true, roles: ['fixer', 'explorer'], defaultForRoles: false }
    expect(briefingRoleEnabled(scoped, 'fixer')).toBe(true)
    expect(briefingRoleEnabled(scoped, 'librarian')).toBe(false)
    expect(briefingRoleEnabled(scoped, undefined)).toBe(false)
  })
})
