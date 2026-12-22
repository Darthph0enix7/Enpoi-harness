import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  DRAIN_POLL_INTERVAL_MS,
  drainDonePath,
  drainRequestPath,
  startDrainRequestWatcher,
  type DrainDonePayload,
} from '../src/drain-control.ts'

const dirs: string[] = []

function home(): string {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-drain-'))
  dirs.push(dir)
  mkdirSync(join(dir, 'state'), { recursive: true })
  return dir
}

afterEach(() => {
  vi.useRealTimers()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('startDrainRequestWatcher', () => {
  it('claims a matching request once, drains, writes drain.done, and exits 0', async () => {
    vi.useFakeTimers()
    const dir = home()
    let drains = 0
    const exits: number[] = []
    const dones: DrainDonePayload[] = []
    const stop = startDrainRequestWatcher({
      home: dir,
      pid: 1234,
      intervalMs: DRAIN_POLL_INTERVAL_MS,
      now: () => 1_700_000_000_000,
      onDrain: async () => { drains += 1 },
      exit: (code) => { exits.push(code) },
      onDone: (payload) => { dones.push(payload) },
    })
    writeFileSync(drainRequestPath(dir), JSON.stringify({ pid: 1234, reason: 'restart', requestedAt: 'x' }))
    await vi.advanceTimersByTimeAsync(DRAIN_POLL_INTERVAL_MS)
    await Promise.resolve()
    expect(drains).toBe(1)
    expect(existsSync(drainRequestPath(dir))).toBe(false)
    expect(existsSync(`${drainRequestPath(dir)}.consumed-1234`)).toBe(false)
    const done = JSON.parse(readFileSync(drainDonePath(dir), 'utf8')) as DrainDonePayload
    expect(done).toEqual({ pid: 1234, drainedAt: new Date(1_700_000_000_000).toISOString() })
    expect(exits).toEqual([0])
    expect(dones).toEqual([done])
    // A second request after the drain never re-runs the hook.
    writeFileSync(drainRequestPath(dir), JSON.stringify({ pid: 1234, reason: 'again' }))
    await vi.advanceTimersByTimeAsync(DRAIN_POLL_INTERVAL_MS * 2)
    expect(drains).toBe(1)
    stop()
  })

  it('ignores a request naming another pid and honours stop()', async () => {
    vi.useFakeTimers()
    const dir = home()
    let drains = 0
    const stop = startDrainRequestWatcher({
      home: dir,
      pid: 1234,
      intervalMs: 10,
      onDrain: () => { drains += 1 },
      exit: () => {},
    })
    writeFileSync(drainRequestPath(dir), JSON.stringify({ pid: 999, reason: 'other' }))
    await vi.advanceTimersByTimeAsync(50)
    expect(drains).toBe(0)
    expect(existsSync(drainRequestPath(dir))).toBe(true)
    stop()
    rmSync(drainRequestPath(dir), { force: true })
    writeFileSync(drainRequestPath(dir), JSON.stringify({ pid: 1234, reason: 'own' }))
    await vi.advanceTimersByTimeAsync(50)
    expect(drains).toBe(0)
  })
})
