/** The shared authoring-seat resolver used by every preset call site. */
import { describe, expect, it } from 'vitest'
import {
  AUTHORING_PRESET_ROLE,
  isAuthoringPreset,
  isAuthoringPresetId,
  resolveAuthoringPresetId,
} from '../src/authoring.ts'

describe('authoring preset resolver', () => {
  it('prefers a declaration that carries the role marker over a fallback id', () => {
    expect(resolveAuthoringPresetId([
      { id: 'creator' },
      { id: 'studio', role: AUTHORING_PRESET_ROLE },
    ])).toBe('studio')
  })

  it('accepts the boolean authoring marker', () => {
    expect(isAuthoringPreset({ id: 'studio', authoring: true })).toBe(true)
    expect(resolveAuthoringPresetId([{ id: 'studio', authoring: true }])).toBe('studio')
  })

  it.each([
    ['creator', 'creator'],
    ['cordis', 'cordis'],
  ])('falls back to the historical %s id', (id, expected) => {
    expect(resolveAuthoringPresetId([{ id: 'standard' }, { id }])).toBe(expected)
  })

  it('resolves nothing when the roster offers no authoring seat', () => {
    expect(resolveAuthoringPresetId([{ id: 'standard' }, { id: 'minimal' }])).toBeUndefined()
  })

  it('recognises both historical ids for analytics that only receive the id', () => {
    expect(isAuthoringPresetId('creator')).toBe(true)
    expect(isAuthoringPresetId('cordis')).toBe(true)
    expect(isAuthoringPresetId('standard')).toBe(false)
  })
})
