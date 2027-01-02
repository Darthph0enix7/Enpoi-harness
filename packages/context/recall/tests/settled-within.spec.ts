import { describe, expect, it } from 'vitest'
import { settledWithin } from '../src/settled-within.ts'

describe('settledWithin', () => {
  it('returns a result that arrives in time', async () => {
    expect(await settledWithin(Promise.resolve('vector'), 1000)).toBe('vector')
  })

  it('stops waiting at the deadline while the work continues', async () => {
    let finish!: (value: string) => void
    const work = new Promise<string>((resolve) => { finish = resolve })
    expect(await settledWithin(work, 5)).toBeUndefined()
    finish('late')
    expect(await work).toBe('late')
  })

  it('treats failure and abort as no result', async () => {
    expect(await settledWithin(Promise.reject(new Error('load failed')), 1000)).toBeUndefined()
    const controller = new AbortController()
    const waiting = settledWithin(new Promise<string>(() => {}), 60_000, controller.signal)
    controller.abort()
    expect(await waiting).toBeUndefined()
    expect(await settledWithin(new Promise<string>(() => {}), 60_000, controller.signal)).toBeUndefined()
  })
})
