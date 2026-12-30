// @vitest-environment jsdom
/** Inline removal status script: only a failed connection proves the server is gone. */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { REMOVAL_STATUS_SCRIPT } from '../src/removal-status-script.ts'

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  document.body.innerHTML = ''
})

function runScript(): void {
  // The launcher injects this text into the page as a script element.
  ;(0, eval)(REMOVAL_STATUS_SCRIPT)
}

describe('removal status page script', () => {
  it('treats a 401 answer as the server still running and waits for a failed connection', async () => {
    vi.useFakeTimers()
    let calls = 0
    const fetchMock = vi.fn(async () => {
      calls += 1
      if (calls <= 3) return { ok: false, status: 401, json: async () => ({}) }
      throw new TypeError('connection refused')
    })
    vi.stubGlobal('fetch', fetchMock)
    runScript()
    for (let index = 0; index < 3; index += 1) await vi.advanceTimersByTimeAsync(500)
    expect(document.getElementById('enpoi-stick-removed')).toBeNull()
    for (let index = 0; index < 3; index += 1) await vi.advanceTimersByTimeAsync(500)
    expect(document.getElementById('enpoi-stick-removed')?.textContent).toContain('can be removed')
  })
})
