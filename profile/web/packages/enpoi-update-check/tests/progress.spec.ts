/**
 * Progress model: stage ordering (check → download → verify → install →
 * migrate → restart → done), monotonic clamping within a run, download
 * bytes/speed parsing, and the filtered Details log.
 */
import { describe, expect, it } from 'vitest'
import {
  deriveProgress, filterProgressLog, parseDownloadProgress, ProgressModel, ProgressTracker,
  UPDATE_STAGES, type RawProgress,
} from '../src/progress.js'
import type { UpdateRunRecord } from '../src/run.js'
import type { UpdateCheckStatus } from '../src/service.js'

const status: UpdateCheckStatus = {
  state: 'available',
  current: { version: '0.1.7-enpoi.2.81', commit: 'abc1234', channel: 'stable' },
  latest: { version: '0.1.7-enpoi.2.84', commit: 'def5678', releasedAt: '2026-10-13T12:00:00Z', notes: [] },
}

function run(overrides: Partial<UpdateRunRecord> = {}): UpdateRunRecord {
  return {
    runId: 'run1',
    target: '0.1.7-enpoi.2.84',
    channel: 'stable',
    mode: 'prepare',
    rung: 'two-phase',
    phase: 'preparing',
    step: 1,
    steps: 9,
    lastLine: '',
    startedAt: '2026-10-13T12:00:00.000Z',
    pid: 4242,
    logPath: '/tmp/run.log',
    result: null,
    launcher: 'setsid',
    staged: false,
    logTail: [],
    ...overrides,
  }
}

describe('download progress parsing', () => {
  it('parses the size-watch byte form', () => {
    expect(parseDownloadProgress('Downloading prebuilt harness: 270 MB of 360 MB (75%) (123s)')).toEqual({
      bytes: 270 * 1024 * 1024,
      totalBytes: 360 * 1024 * 1024,
      percent: 75,
    })
  })

  it('parses the fast-path form with speed', () => {
    const parsed = parseDownloadProgress('Fetching prebuilt release: [████░░] 33% · 120.0/360.0 MB · 12.3 MB/s (33s)')
    expect(parsed).toMatchObject({ percent: 33, speedBytesPerSec: Math.round(12.3 * 1024 * 1024) })
    expect(parsed?.bytes).toBe(Math.round(120 * 1024 * 1024))
  })

  it('parses the CLI downloader line and clamps odd percentages', () => {
    expect(parseDownloadProgress('[download] 75% (270.0/360.0 MB, 12.3 MB/s)')).toEqual({
      percent: 75,
      speedBytesPerSec: Math.round(12.3 * 1024 * 1024),
    })
    expect(parseDownloadProgress('[download] 140%')).toEqual({ percent: 100 })
    expect(parseDownloadProgress('nothing to parse')).toBeUndefined()
  })
})

describe('filtered details log', () => {
  it('strips control codes, progress redraws, and consecutive duplicates', () => {
    const filtered = filterProgressLog([
      '\u001b[32m[1/9] environment\u001b[0m',
      '',
      '....',
      '[1/9] environment',
      '  ✓ node 24',
      '  ✓ node 24',
      '   ',
    ])
    expect(filtered).toEqual(['[1/9] environment', '  ✓ node 24'])
  })
})

describe('stage mapping and monotonicity', () => {
  it('maps the engine step band to the ordered stages', () => {
    expect(UPDATE_STAGES).toEqual(['check', 'download', 'verify', 'install', 'migrate', 'restart', 'done'])
    expect(deriveProgress(status, run({ step: 1 }), '').stage).toBe('download')
    expect(deriveProgress(status, run({ step: 4 }), '').stage).toBe('verify')
    expect(deriveProgress(status, run({ step: 6 }), '').stage).toBe('install')
    expect(deriveProgress(status, run({ step: 7 }), '').stage).toBe('migrate')
    expect(deriveProgress(status, run({ mode: 'apply', phase: 'applying', step: 8 }), '').stage).toBe('restart')
    expect(deriveProgress(status, run({ phase: 'prepared', step: 7 }), '').stage).toBe('restart')
    expect(deriveProgress(status, run({ phase: 'success', result: 'success', step: 9 }), '').stage).toBe('done')
    expect(deriveProgress(status, null, '').stage).toBe('check')
  })

  it('never moves stage, step, or percent backwards within one run', () => {
    const tracker = new ProgressTracker()
    const first: RawProgress = { stage: 'verify', step: 4, steps: 9, percent: 44, log: [], active: true }
    expect(tracker.observe('run1', first)).toMatchObject({ stage: 'verify', stageIndex: 2, step: 4, percent: 44 })
    // A late record reports a lower step/stage: clamped.
    const late: RawProgress = { stage: 'download', step: 2, steps: 9, percent: 22, log: [], active: true }
    expect(tracker.observe('run1', late)).toMatchObject({ stage: 'verify', stageIndex: 2, step: 4, percent: 44 })
    // Progress advances normally.
    const next: RawProgress = { stage: 'migrate', step: 7, steps: 9, percent: 78, log: [], active: true }
    expect(tracker.observe('run1', next)).toMatchObject({ stage: 'migrate', stageIndex: 4, step: 7, percent: 78 })
    // A new run resets the watermark.
    const fresh: RawProgress = { stage: 'download', step: 1, steps: 9, percent: 11, log: [], active: true }
    expect(tracker.observe('run2', fresh)).toMatchObject({ stage: 'download', stageIndex: 1, step: 1, percent: 11 })
  })

  it('builds frames with error text and no run resets to check', () => {
    const model = new ProgressModel(() => new Date('2026-10-13T12:00:00Z'))
    const frame = model.frame(status, run({ result: 'failed', phase: 'failed', reason: 'boom', step: 3 }))
    expect(frame.progress).toMatchObject({ runId: 'run1', error: 'boom', active: false })
    expect(frame.kind).toBe('snapshot')
    const rest = model.frame(status, null)
    expect(rest.progress).toMatchObject({ runId: null, stage: 'check', step: 0 })
  })
})
