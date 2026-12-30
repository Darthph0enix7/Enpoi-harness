/** Bounded finish flush: many stalled sessions stay inside the total deadline. */
import { describe, expect, it } from 'vitest'
import { flushAll } from '../src/finish-flush.ts'

describe('flushAll', () => {
  it('bounds many stalled sessions by the total deadline', async () => {
    const sessions = {
      list: () => Array.from({ length: 10 }, (_, index) => index),
      flush: () => new Promise<boolean>(() => {}),
    }
    const get = (key: string): unknown => key === 'sessions' ? sessions : undefined
    const started = Date.now()
    const result = await flushAll({ deadline: started + 300, stepLimit: 100, get })
    const elapsed = Date.now() - started
    expect(result.ok).toBe(false)
    expect(elapsed).toBeLessThan(600)
  })

  it('gives a slow but healthy stick the page step limit', async () => {
    let calls = 0
    const sessions = {
      list: () => [1],
      flush: async () => {
        calls += 1
        await new Promise<void>((resolve) => { setTimeout(resolve, 150) })
        return true
      },
    }
    const get = (key: string): unknown => key === 'sessions' ? sessions : undefined
    const result = await flushAll({ deadline: Date.now() + 1000, stepLimit: 400, get })
    expect(result.ok).toBe(true)
    expect(calls).toBe(1)
  })
})
