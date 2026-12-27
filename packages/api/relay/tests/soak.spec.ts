import { describe, expect, it } from 'vitest'
import { linkStats, type LinkStream } from '../src/link.ts'
import { establishMemoryLink, makeIdentity, withTimeout } from './helpers.ts'

function prng(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0
    return state / 0x1_0000_0000
  }
}

interface Deferred {
  readonly promise: Promise<void>
  readonly resolve: () => void
}

function deferred(): Deferred {
  let resolve!: () => void
  const promise = new Promise<void>((res) => { resolve = res })
  return { promise, resolve }
}

describe('relay link soak', () => {
  it('runs 20 links with 200 streams each and leaves no streams, handlers, or timers', async () => {
    const before = process.getActiveResourcesInfo().filter(resource => resource === 'Timeout' || resource === 'Immediate').length
    const random = prng(0x5eed)
    for (let linkIndex = 0; linkIndex < 20; linkIndex += 1) {
      const alice = makeIdentity(`alice-${String(linkIndex)}`)
      const bob = makeIdentity(`bob-${String(linkIndex)}`)
      const { a, b } = await establishMemoryLink(alice, bob)
      const done = new Map<number, Deferred>()
      const streams: LinkStream[] = []
      for (let kindIndex = 0; kindIndex < 4; kindIndex += 1) {
        b.onStream(`k${String(kindIndex)}`, async (stream) => {
          const id = stream.header.id
          try {
            for await (const _chunk of stream) { /* drain */ }
            stream.end()
          } catch {
            // Cancelled streams end with a LinkError.
          } finally {
            if (typeof id === 'number') done.get(id)?.resolve()
          }
        })
      }
      for (let batchStart = 0; batchStart < 200; batchStart += 32) {
        const batchEnd = Math.min(200, batchStart + 32)
        const tasks: Array<Promise<void>> = []
        const batchDone: Array<Promise<void>> = []
        for (let streamIndex = batchStart; streamIndex < batchEnd; streamIndex += 1) {
          const id = streamIndex
          const completion = deferred()
          done.set(id, completion)
          batchDone.push(completion.promise)
          const kind = `k${String(streamIndex % 4)}`
          const size = random() < 0.05 ? 1024 * 1024 : Math.floor(random() * 64 * 1024)
          const cancel = random() < 0.25
          const stream = a.open(kind, { id })
          streams.push(stream)
          tasks.push((async () => {
            const data = new Uint8Array(size).fill(streamIndex % 251)
            if (cancel) {
              const prefix = Math.floor(random() * size)
              if (prefix > 0) await stream.send(data.subarray(0, prefix))
              stream.cancel('soak-cancel')
            } else {
              if (size > 0) await stream.send(data)
              stream.end()
            }
          })())
        }
        await withTimeout(Promise.all(tasks), 60_000, `link ${String(linkIndex)} batch sends`)
        await withTimeout(Promise.all(batchDone), 60_000, `link ${String(linkIndex)} batch receives`)
      }
      a.close('soak-done')
      b.close('soak-done')
      await Promise.all([a.closed, b.closed])
      expect(linkStats(a)).toEqual({ streams: 0, handlers: 0 })
      expect(linkStats(b)).toEqual({ streams: 0, handlers: 0 })
      for (const stream of streams) {
        await expect(stream.send(new Uint8Array([1]))).rejects.toThrow()
      }
    }
    const after = process.getActiveResourcesInfo().filter(resource => resource === 'Timeout' || resource === 'Immediate').length
    expect(after).toBeLessThanOrEqual(before + 2)
  }, 180_000)
})
