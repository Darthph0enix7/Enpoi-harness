import { describe, it, expect } from 'vitest'
import { applyEntryConfigToPatches, applyEntryConfigToText } from '../src/index.ts'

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

/**
 * The text splice makes the same one-row edit as the parsed document while
 * leaving every other byte (comments, blank lines, sibling rows) untouched. It
 * is what lets a settings write skip serializing a whole 40k-line patch.
 */
describe('applyEntryConfigToText', () => {
  const config = (value: string): Record<string, unknown> => ({ value })
  const patch = [
    '# leading comment',
    '- id: first',
    '  name: probe',
    '  config:',
    '    value: old',
    '',
    '# between rows',
    '- id: second',
    '  config:',
    '    value: other',
    '- id: first',
    '  config:',
    '    value: older',
    '',
  ].join('\n')

  it('rewrites only the last matching row and keeps all comments', () => {
    const next = applyEntryConfigToText(patch, 'first', undefined, config('new'))!
    expect(next).toBe([
      '# leading comment',
      '- id: first',
      '  name: probe',
      '  config:',
      '    value: old',
      '',
      '# between rows',
      '- id: second',
      '  config:',
      '    value: other',
      '- id: first',
      '  config:',
      '    value: new',
      '',
    ].join('\n'))
  })

  it('matches the row name and preserves a name-less row', () => {
    // The last matching row wins; a name-less last row still matches, exactly
    // like the parsed-document edit (`!item.has('name')`).
    const named = applyEntryConfigToText(patch, 'first', 'probe', config('named'))!
    expect(named).toContain('- id: first\n  name: probe\n  config:\n    value: old')
    expect(named).toContain('- id: first\n  config:\n    value: named')
    const bare = applyEntryConfigToText('- id: x\n  config:\n    a: 1\n', 'x', undefined, config('b'))!
    expect(bare).toBe('- id: x\n  config:\n    value: b\n')
  })

  it('removes the config on revert, drops an empty row and keeps sibling bytes', () => {
    const reverted = applyEntryConfigToText(patch, 'first', undefined, undefined)!
    // Both rows carry only id/name once the config goes, so both disappear
    // (exactly what the document edit deletes); sibling bytes stay.
    expect(reverted).toBe([
      '# leading comment',
      '',
      '# between rows',
      '- id: second',
      '  config:',
      '    value: other',
      '',
    ].join('\n'))
    // A row carrying another field stays without its config block.
    expect(applyEntryConfigToText('- id: x\n  disabled: false\n  config:\n    a: 1\n', 'x', undefined, undefined))
      .toBe('- id: x\n  disabled: false\n')
    // The last row of a document reverts to an empty patch list, not a null document.
    expect(applyEntryConfigToText('- id: x\n  config:\n    a: 1\n', 'x', undefined, undefined)).toBe('[]\n')
  })

  it('appends a top-level row when the entry has none', () => {
    expect(applyEntryConfigToText('- id: other\n  config:\n    a: 1\n', 'new', undefined, config('x'), { append: true }))
      .toBe('- id: other\n  config:\n    a: 1\n- id: new\n  config:\n    value: x\n')
    // An empty flow sequence is the whole document: the row replaces it.
    expect(applyEntryConfigToText('[]\n', 'new', 'web', config('x'), { append: true }))
      .toBe('- id: new\n  name: web\n  config:\n    value: x\n')
    // Without the opt-in, no match is still a full-path edit.
    expect(applyEntryConfigToText('[]\n', 'new', undefined, config('x'))).toBeUndefined()
  })

  it('leaves a flow/JSON document to the parsed full path', () => {
    const flow = '[{"id":"default-model","name":"cordis:model","config":{"provider":"test","model":"original"}}]'
    // Neither appending nor replacing is line-safe on a flow document.
    expect(applyEntryConfigToText(flow, 'default-model', undefined, config('x'), { append: true })).toBeUndefined()
    expect(applyEntryConfigToText(flow, 'other', undefined, config('x'), { append: true })).toBeUndefined()
  })

  it('refuses to append an id an insert block or inline row already carries', () => {
    const insert = '- insert:\n    - id: new\n      config:\n        a: 1\n'
    expect(applyEntryConfigToText(insert, 'new', undefined, config('x'), { append: true })).toBeUndefined()
    expect(applyEntryConfigToText('- {id: new, config: {a: 1}}\n', 'new', undefined, config('x'), { append: true }))
      .toBeUndefined()
  })

  it('returns undefined when no top-level row matches', () => {
    expect(applyEntryConfigToText(patch, 'missing', undefined, config('x'))).toBeUndefined()
    expect(applyEntryConfigToText('- insert:\n    - id: first\n', 'first', undefined, config('x'))).toBeUndefined()
  })

  it('renders nested config and restores !!js expression scalars', () => {
    const next = applyEntryConfigToText('- id: x\n  config:\n    a: 1\n', 'x', undefined, {
      nested: { live: 8 },
      expr: { __jsExpr: 'ctx.settings' },
    })!
    expect(next).toBe('- id: x\n  config:\n    nested:\n      live: 8\n    expr: !!js ctx.settings\n')
  })
})
