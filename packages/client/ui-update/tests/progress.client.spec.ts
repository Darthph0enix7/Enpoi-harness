/** Client progress fallback: stage mapping, monotonic clamp, filtering, locales. */
import { describe, expect, it } from 'vitest'
import { clampProgress, filterLog, parseDownloadProgress, progressFromPoll } from '../src/client/progress.ts'
import { de, en, es, fr, ja, pt, ru, zh } from '../src/client/locales.ts'
import type { UpdateRunWire } from '../src/client/rpc.ts'

function run(overrides: Partial<UpdateRunWire> = {}): UpdateRunWire {
  return {
    runId: 'run1', target: '2', channel: 'stable', mode: 'prepare', rung: 'two-phase', phase: 'preparing',
    step: 2, steps: 9, lastLine: '', startedAt: '2026-10-13T12:00:00Z', pid: 1, logPath: '/tmp/l',
    result: null, launcher: 'setsid', staged: false, logTail: [], ...overrides,
  }
}

const status = {
  state: 'available' as const,
  current: { version: '1', commit: 'a', channel: 'stable' },
  latest: { version: '2', commit: 'b', releasedAt: '2026-10-13T12:00:00Z', notes: [] },
}

describe('client progress fallback', () => {
  it('maps steps to stages and parses download bytes/speed', () => {
    expect(progressFromPoll(status, run({ step: 4 }))?.stage).toBe('verify')
    expect(progressFromPoll(status, run({ step: 7 }))?.stage).toBe('migrate')
    expect(progressFromPoll(status, run({ mode: 'apply', phase: 'applying', step: 8 }))?.stage).toBe('restart')
    expect(progressFromPoll(status, run({ phase: 'success', result: 'success', step: 9 }))?.stage).toBe('done')
    expect(progressFromPoll(status, null)?.stage).toBe('check')
    expect(parseDownloadProgress('Downloading: 270 MB of 360 MB (75%)')).toEqual({
      bytes: 270 * 1024 * 1024, totalBytes: 360 * 1024 * 1024, percent: 75,
    })
  })

  it('clamps stage/step/percent monotonic within one run and resets on a new run', () => {
    const high = progressFromPoll(status, run({ runId: 'r1', step: 7, phase: 'preparing' }))!
    expect(high.stage).toBe('migrate')
    const lowRaw = progressFromPoll(status, run({ runId: 'r1', step: 2, phase: 'preparing' }))!
    expect(lowRaw.stage).toBe('download')
    const clamped = clampProgress(high, lowRaw)
    expect(clamped.stage).toBe('migrate')
    expect(clamped.step).toBe(7)
    expect(clamped.percent).toBe(high.percent)
    // The same clamp applies through the polling path when a previous snapshot is supplied.
    const low = progressFromPoll(status, run({ runId: 'r1', step: 2, phase: 'preparing' }), high)!
    expect(low.stage).toBe('migrate')
    expect(low.step).toBe(7)
    const newRun = progressFromPoll(status, run({ runId: 'r2', step: 1, phase: 'preparing' }))!
    expect(newRun.stage).toBe('download')
  })

  it('filters details log and keeps last line when tail is empty', () => {
    expect(filterLog(['\u001b[32m✓ ok\u001b[0m', '', '...', '✓ ok'])).toEqual(['✓ ok'])
    const progress = progressFromPoll(status, run({ lastLine: 'Downloading: 10 MB of 20 MB (50%)' }))!
    expect(progress.download?.percent).toBe(50)
    expect(progress.log).toEqual(['Downloading: 10 MB of 20 MB (50%)'])
  })
})

describe('update locale dictionaries', () => {
  it('ships all eight locales with identical key sets', () => {
    const keys = Object.keys(zh).sort()
    for (const dict of [en, ja, es, fr, de, ru, pt]) {
      expect(Object.keys(dict).sort()).toEqual(keys)
    }
  })

  it('carries the stage labels in every locale', () => {
    for (const dict of [zh, en, ja, es, fr, de, ru, pt]) {
      for (const stage of ['check', 'download', 'verify', 'install', 'migrate', 'restart', 'done']) {
        expect(dict[`progress.stage.${stage}` as keyof typeof en]).toBeTruthy()
      }
    }
  })
})
