import { describe, expect, it } from 'vitest'
import { CODE_ALPHABET, deriveComparisonCode } from '../src/code.ts'

describe('comparison code', () => {
  it('derives two groups of four characters from an alphabet without look-alikes', () => {
    const code = deriveComparisonCode('0123456789abcdef', 'machine-hash')
    expect(code).toMatch(/^[A-Z2-9]{4}-[A-Z2-9]{4}$/u)
    expect(code).not.toMatch(/[IO01]/u)
    for (const char of code.replace('-', '')) expect(CODE_ALPHABET).toContain(char)
  })

  it('is deterministic and changes with the link or machine id', () => {
    expect(deriveComparisonCode('link-a', 'machine-a')).toBe(deriveComparisonCode('link-a', 'machine-a'))
    expect(deriveComparisonCode('link-a', 'machine-a')).not.toBe(deriveComparisonCode('link-b', 'machine-a'))
    expect(deriveComparisonCode('link-a', 'machine-a')).not.toBe(deriveComparisonCode('link-a', 'machine-b'))
    expect(deriveComparisonCode('link-a', null)).not.toBe(deriveComparisonCode('link-a', 'machine-a'))
  })
})
