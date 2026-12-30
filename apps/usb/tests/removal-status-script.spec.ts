// @vitest-environment jsdom
/** Inline removal status script: only a failed connection proves the server is gone. */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { REMOVAL_STATUS_SCRIPT } from '../src/removal-status-script.ts'

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  Reflect.deleteProperty(globalThis, '__enpoiStickFinish')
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
    // A 401 alone does not say whether the chats were saved.
    expect(document.getElementById('enpoi-stick-removed')?.textContent).toBe('The program ended. This page can be closed.')
  })

  it.each([
    [true, 'can be removed'],
    [false, 'could not be saved'],
  ])('uses the finish answer the page received (saved: %s)', async (saved, text) => {
    vi.useFakeTimers()
    vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('connection refused') }))
    vi.stubGlobal('__enpoiStickFinish', { saved })
    runScript()
    for (let index = 0; index < 3; index += 1) await vi.advanceTimersByTimeAsync(500)
    expect(document.getElementById('enpoi-stick-removed')?.textContent).toContain(text)
  })

  it('forgets an abandoned finish', async () => {
    vi.useFakeTimers()
    const answers = [{ finishing: true, finished: false, saved: true }, { finishing: false, finished: false }]
    vi.stubGlobal('fetch', vi.fn(async () => {
      const body = answers.shift()
      if (body === undefined) throw new TypeError('connection refused')
      return { ok: true, status: 200, json: async () => body }
    }))
    runScript()
    for (let index = 0; index < 5; index += 1) await vi.advanceTimersByTimeAsync(500)
    expect(document.getElementById('enpoi-stick-removed')?.textContent).toBe('The program ended. This page can be closed.')
  })
})
