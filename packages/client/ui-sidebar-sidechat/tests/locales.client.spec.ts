/** Every shipped locale carries the same side-chat keys and non-empty copy. */
import { describe, expect, it } from 'vitest'
import { de, en, es, fr, ja, pt, ru, zh } from '../src/client/locales.ts'

const dictionaries = { zh, en, ja, es, fr, de, ru, pt }

describe('sidebarChat locales', () => {
  it('has the same key set and non-empty text in all eight locales', () => {
    const keys = Object.keys(zh).sort()
    for (const [name, dictionary] of Object.entries(dictionaries)) {
      expect(Object.keys(dictionary).sort(), name).toEqual(keys)
      for (const key of keys) {
        expect((dictionary as Record<string, string>)[key]?.trim(), `${name}.${key}`).not.toBe('')
      }
    }
  })
})
