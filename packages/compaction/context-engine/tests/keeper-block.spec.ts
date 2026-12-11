import { describe, expect, it } from 'vitest'
import { renderKeeperBlock, type KeeperBlockLedgerRow } from '../src/index.ts'

function row(overrides: Partial<KeeperBlockLedgerRow> & { id: string; kind: string }): KeeperBlockLedgerRow {
  return { status: 'active', createdAt: '2026-01-01T00:00:00Z', ...overrides }
}

describe('renderKeeperBlock', () => {
  const ledger: KeeperBlockLedgerRow[] = [
    row({ id: 'v1', kind: 'vision', data: { statement: 'Ship the context system' } }),
    row({ id: 'd1', kind: 'directive', data: { quote: 'Never touch ~/.dsh' } }),
    row({ id: 'd2', kind: 'directive', status: 'superseded', data: { quote: 'old rule' } }),
    row({ id: 'dec1', kind: 'decision', data: { what: 'Use SQLite WAL', supersedes: 'L-9' } }),
    row({ id: 'ch1', kind: 'change', data: { what: 'ledger' } }),
    row({ id: 'f1', kind: 'fix', data: { what: 'race' } }),
    row({ id: 'o1', kind: 'openItem', data: { what: 'embeddings' } }),
  ]

  it('renders every D3 section and the index counts', () => {
    const block = renderKeeperBlock({
      ledger,
      narrative: { summary: ['Everything is wired.', 'Bench is green.'] },
      budget: 4_000,
    })
    expect(block.markdown).toContain('## Project vision & goals')
    expect(block.markdown).toContain('## Current state')
    expect(block.markdown).toContain('## Active user directives')
    expect(block.markdown).toContain('## Recent decisions')
    expect(block.markdown).toContain('## Open items')
    expect(block.markdown).toContain('## Index')
    expect(block.markdown).toContain('Never touch ~/.dsh')
    expect(block.markdown).not.toContain('old rule')
    expect(block.markdown).toContain('supersedes L-9')
    expect(block.counts).toMatchObject({ vision: 1, directives: 1, decisions: 1, changes: 1, fixes: 1, openItems: 1 })
  })

  it('stays within the budget and reports truncation', () => {
    const many = Array.from({ length: 40 }, (_, index) =>
      row({ id: `d${String(index)}`, kind: 'directive', data: { quote: `directive ${String(index)} ${'x'.repeat(300)}` } }))
    const block = renderKeeperBlock({ ledger: many, budget: 300 })
    expect(block.tokens).toBeLessThanOrEqual(300)
    expect(block.truncated).toBe(true)
  })

  it('is deterministic', () => {
    const first = renderKeeperBlock({ ledger, narrative: { summary: ['state'] }, budget: 2_000 })
    const second = renderKeeperBlock({ ledger, narrative: { summary: ['state'] }, budget: 2_000 })
    expect(first.markdown).toBe(second.markdown)
  })
})
