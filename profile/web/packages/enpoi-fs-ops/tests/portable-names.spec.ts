import { describe, expect, it } from 'vitest'
import { isWindowsReservedName, normalizePathSeparators } from '../src/index.ts'

describe('portable fs-ops names and separators', () => {
  it('rejects Windows reserved device names including extensions', () => {
    for (const name of ['CON', 'con', 'PRN', 'AUX', 'NUL', 'COM1', 'com9.txt', 'LPT1', 'lpt9.log']) {
      expect(isWindowsReservedName(name), name).toBe(true)
    }
    for (const name of ['CONx', 'COM10', 'console', 'nul.txt.bak'.replace('nul', 'null')]) {
      expect(isWindowsReservedName(name), name).toBe(false)
    }
  })

  it('normalizes separators per platform', () => {
    expect(normalizePathSeparators('a\\b\\c.ts', 'linux')).toBe('a/b/c.ts')
    expect(normalizePathSeparators('a/b/c.ts', 'win32')).toBe('a\\b\\c.ts')
    expect(normalizePathSeparators('/srv/app', 'linux')).toBe('/srv/app')
  })
})
