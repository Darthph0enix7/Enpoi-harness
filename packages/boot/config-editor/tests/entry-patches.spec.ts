import { describe, it, expect } from 'vitest'
import { applyEntryConfigToPatches } from '../src/index.ts'

/**
 * The incremental write path mutates the compiled patch list instead of
 * re-parsing the serialized document. These cases pin it to the document-edit
 * semantics it replaces: update the last matching top-level row, append a row
 * when none exists, and drop the config (and an otherwise empty row) on revert.
 */
describe('applyEntryConfigToPatches', () => {
  const config = (value: string): Record<string, unknown> => ({ value })

  it('updates the last matching top-level row and shares untouched rows', () => {
    const rows = [
      { id: 'other', config: config('x') },
      { id: 'enpoi-orchestration', config: config('old') },
      { id: 'enpoi-orchestration', config: config('older') },
    ]
    const next = applyEntryConfigToPatches(rows, 'enpoi-orchestration', undefined, config('new'), false)

    expect(next).toHaveLength(3)
    expect(next[0]).toBe(rows[0])
    expect(next[1]).toBe(rows[1])
    expect(next[2]!.config).toEqual(config('new'))
    // The input list is not mutated.
    expect(rows[2]!.config).toEqual(config('older'))
  })

  it('appends a row when the entry has none', () => {
    const next = applyEntryConfigToPatches([{ id: 'other' }], 'enpoi-orchestration', 'web', config('new'), false)
    expect(next).toHaveLength(2)
    expect(next[1]).toEqual({ id: 'enpoi-orchestration', name: 'web', config: config('new') })
  })

  it('only touches the row whose instance name matches', () => {
    const rows = [
      { id: 'dual', name: 'a', config: config('a') },
      { id: 'dual', name: 'b', config: config('b') },
    ]
    const next = applyEntryConfigToPatches(rows, 'dual', 'a', config('A'), false)
    expect(next[0]!.config).toEqual(config('A'))
    expect(next[1]).toBe(rows[1])
  })

  it('removes the config on revert and drops a row left with only id/name', () => {
    const next = applyEntryConfigToPatches([
      { id: 'keep', config: config('x') },
      { id: 'revert', disabled: false, config: config('y') },
      { id: 'drop', config: config('z') },
    ], 'revert', undefined, {}, true)
    expect(next[0]).toEqual({ id: 'keep', config: config('x') })
    // The config goes; a row still carrying another field stays.
    expect(next[1]).toEqual({ id: 'revert', disabled: false })
    expect(next[2]).toEqual({ id: 'drop', config: config('z') })
    // A row that is only { id } disappears, matching the document delete.
    const removed = applyEntryConfigToPatches([{ id: 'drop', config: config('z') }], 'drop', undefined, {}, true)
    expect(removed).toEqual([])
  })

  it('never reaches into insert blocks', () => {
    const rows = [{ insert: [{ id: 'enpoi-orchestration', name: 'nested', config: config('nested') }] }]
    const next = applyEntryConfigToPatches(rows, 'enpoi-orchestration', undefined, config('new'), false)
    expect(next).toHaveLength(2)
    expect(next[0]).toBe(rows[0])
  })
})
