/** Honest startup refusal: never claim "still starting" once startup failed. */
import { describe, expect, it } from 'vitest'
import { refusesAtStartup, startupRefusalNotice } from '../src/startupNotice.js'

const bootSafe = (name: string): boolean => name === 'help' || name === 'new' || name === 'resume' || name === 'quit'

describe('startup refusal notices', () => {
  it('names the failure and its fixing command once startup failed', () => {
    const notice = startupRefusalNotice('Enpoi', 'no running Enpoi Host found — start it with `dsh service start`')
    expect(notice.key).toBe('startup-failed-notice')
    expect(notice.params.err).toContain('`dsh service start`')
  })

  it('keeps the starting notice only while startup is still pending', () => {
    expect(startupRefusalNotice('Enpoi', undefined)).toEqual({
      key: 'startup-not-ready',
      params: { backend: 'Enpoi' },
    })
  })

  it('refuses /resume with an honest answer when startup failed', () => {
    expect(refusesAtStartup('resume', false, 'no running Enpoi Host found', bootSafe)).toBe(true)
    expect(refusesAtStartup('sessions', false, 'no running Enpoi Host found', bootSafe)).toBe(true)
    // Pure-local commands still run; the composer refusal names the failure.
    expect(refusesAtStartup('help', false, 'no running Enpoi Host found', bootSafe)).toBe(false)
    expect(refusesAtStartup(undefined, false, 'no running Enpoi Host found', bootSafe)).toBe(true)
  })

  it('allows boot-safe commands only while startup is pending, and everything when ready', () => {
    expect(refusesAtStartup('resume', false, undefined, bootSafe)).toBe(false)
    expect(refusesAtStartup('new', false, undefined, bootSafe)).toBe(false)
    expect(refusesAtStartup('status', false, undefined, bootSafe)).toBe(true)
    expect(refusesAtStartup(undefined, false, undefined, bootSafe)).toBe(true)
    expect(refusesAtStartup('resume', true, 'stale failure', bootSafe)).toBe(false)
    expect(refusesAtStartup(undefined, true, 'stale failure', bootSafe)).toBe(false)
  })
})
