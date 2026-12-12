/** The loader unwraps a module default, so a default apply shadows inject/Config. */
import { expect, it } from 'vitest'
import * as recall from '../src/index.ts'

it('exports a plugin namespace the loader can unwrap', () => {
  expect('default' in recall).toBe(false)
  expect(recall.inject).toContain('tools')
  expect(typeof recall.apply).toBe('function')
  expect(recall.name).toBe('context-recall')
  expect(recall.Config).toBeDefined()
})
