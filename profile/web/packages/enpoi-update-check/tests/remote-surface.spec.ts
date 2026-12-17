/**
 * Route-surface guard: every endpoint the module header advertises must exist
 * as a decorated method. The first release of the cancel endpoint shipped the
 * controller and the client call but not the method itself — the UI got a 404
 * on every device. This spec fails loudly when the list and the class drift.
 */

import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { UpdateCheckService } from '../src/remote.js'

const SOURCE = join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'remote.ts')

describe('updateCheck remote surface', () => {
  it('exposes every endpoint named in the module header', () => {
    const header = readFileSync(SOURCE, 'utf8')
    const advertised = [...header.matchAll(/`updateCheck\/([A-Za-z]+)`/g)].map(match => match[1])
    expect(advertised.length).toBeGreaterThanOrEqual(7)
    for (const method of advertised) {
      expect(typeof Reflect.get(UpdateCheckService.prototype, method), `updateCheck/${method} missing on the service class`).toBe('function')
    }
  })

  it('keeps the documented endpoint set exact', () => {
    const methods = Object.getOwnPropertyNames(UpdateCheckService.prototype).filter(name => name !== 'constructor')
    expect(methods.sort()).toEqual(['apply', 'cancel', 'checkNow', 'clearStale', 'dismiss', 'follow', 'run', 'start', 'status'])
  })
})

describe('updateCheck unified flow endpoints', () => {
  it('start re-checks the newest release before pinning the run', async () => {
    const order: string[] = []
    const record = { runId: 'r1', result: null }
    const self = {
      core: { checkNow: async () => { order.push('check'); return { state: 'available' } } },
      hub: { invalidate: () => { order.push('hub') } },
      runs: { start: async () => { order.push('start'); return record } },
    }
    const result = await UpdateCheckService.prototype.start.call(self as unknown as UpdateCheckService)
    expect(result).toBe(record)
    expect(order).toEqual(['check', 'hub', 'start'])
  })

  it('follow yields the opening frame then a changed frame on invalidation', async () => {
    const instance = Object.create(UpdateCheckService.prototype) as UpdateCheckService & {
      core: { snapshot: () => unknown }
      hub: { current: number; wait: (since: number, signal: AbortSignal, timeoutMs: number) => Promise<void> }
      runs: { run: () => unknown }
    }
    let step = 2
    const calls: number[] = []
    instance.core = { snapshot: () => ({ state: 'available', current: { version: '1', commit: 'a', channel: 'stable' } }) }
    instance.runs = { run: () => ({
      runId: 'r1', target: '2', channel: 'stable', mode: 'prepare', rung: 'two-phase', phase: 'preparing',
      step, steps: 9, lastLine: '', startedAt: '2026-10-13T12:00:00Z', pid: 1, logPath: '/tmp/l', result: null,
      launcher: 'setsid', staged: false, logTail: [],
    }) }
    instance.hub = {
      current: 0,
      wait: async (since) => {
        calls.push(since)
        if (calls.length === 1) { step = 7; instance.hub.current = 1 }
        else if (calls.length === 2) { controller.abort() }
      },
    }
    Object.assign(instance, { model: new (await import('../src/progress.js')).ProgressModel(() => new Date('2026-10-13T12:00:00Z')) })
    const controller = new AbortController()
    const frames: number[] = []
    for await (const frame of instance.follow(controller.signal)) {
      frames.push(frame.progress.step)
      if (frames.length >= 2) controller.abort()
    }
    expect(frames.slice(0, 2)).toEqual([2, 7])
    expect(calls.length).toBeGreaterThanOrEqual(1)
  })
})
