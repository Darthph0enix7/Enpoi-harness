/**
 * Run record, log parser, staged marker, and the restart reconcile: the
 * `[N/9]` contract, terminal result lines, the prepared resting state, and
 * every dead-run resolution branch.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import type { InstallIdentity } from '../src/catalog.js'
import {
  effectivePid,
  executingPhase,
  fileMtimeMs,
  isProgressStale,
  isRecoverableRun,
  progressAgeMs,
  readStagedApply,
  RUN_STALE_WINDOW_MS,
  hasStagedApply,
  isPreparedPhase,
  isProcessAlive,
  isRunActive,
  isTerminalPhase,
  lastFailureLine,
  modeFlag,
  modeLabel,
  parseRunLog,
  phaseForResult,
  preparedRecord,
  readRunLog,
  readRunPid,
  readRunRecord,
  reconcileRunRecord,
  resultFromLine,
  rungForMode,
  runMatchesMarker,
  runRecordPath,
  sameRunRecord,
  stagedApplyPath,
  stagedApplyReady,
  terminalRecord,
  writeRunRecord,
  type UpdateRunRecord,
} from '../src/run.js'
import type { EngineRunMarker } from '../src/marker.js'

const directories: string[] = []

function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-update-run-'))
  directories.push(dir)
  return dir
}

afterEach(() => {
  while (directories.length > 0) rmSync(directories.pop()!, { recursive: true, force: true })
})

function record(overrides: Partial<UpdateRunRecord> = {}): UpdateRunRecord {
  return {
    runId: 'run-1',
    target: '0.1.7-enpoi.2.84',
    channel: 'stable',
    mode: 'prepare',
    rung: 'two-phase',
    phase: 'preparing',
    step: 0,
    steps: 9,
    lastLine: '',
    startedAt: '2026-10-13T12:00:00.000Z',
    // A PID outside the probe's int32 range: a real live 4242 (which this
    // host can happen to run) must not make a "dead run" fixture look live.
    pid: 2_000_000_000,
    logPath: '/nonexistent/run.log',
    result: null,
    launcher: 'setsid',
    staged: false,
    logTail: [],
    // Serving controllers always attach the derived flag; a hand-built
    // fixture does too, so deep comparisons with readRunRecord stay whole.
    recoverable: false,
    ...overrides,
  }
}

/**
 * Stage a complete applyable update for `root`'s prefix: the engine record and
 * the tree directory with its `.dsh-install-complete` witness.
 */
function stageMarker(root: string, version = '0.1.7-enpoi.2.84'): string {
  const prefix = join(root, 'prefix')
  const file = stagedApplyPath(prefix)
  mkdirSync(join(prefix, 'harness', version), { recursive: true })
  writeFileSync(join(prefix, 'harness', version, '.dsh-install-complete'), `${JSON.stringify({ version })}\n`)
  writeFileSync(file, JSON.stringify({ version, treeDirName: version, channel: 'stable', preparedAt: '2026-10-13T12:00:00.000Z' }))
  return file
}

const identity = (version: string, commit = 'abc1234', channel = 'stable'): InstallIdentity => ({
  channel,
  version,
  commit,
})

/** A pid that is certainly dead: a short-lived child, awaited to exit. */
async function deadPid(): Promise<number> {
  const child = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' })
  const pid = child.pid!
  await new Promise<void>((resolve) => { child.on('exit', () => { resolve() }) })
  return pid
}

describe('phases, modes, and the staged marker', () => {
  it('maps modes, engine invocations, executing phases, and terminal phases', () => {
    expect(modeFlag('prepare')).toBe('--prepare')
    expect(modeFlag('apply')).toBe('--apply')
    expect(modeFlag('one-shot')).toBe('one-shot')
    expect(rungForMode('prepare')).toBe('two-phase')
    expect(rungForMode('apply')).toBe('two-phase')
    expect(rungForMode('one-shot')).toBe('one-shot')
    expect(executingPhase('prepare')).toBe('preparing')
    expect(executingPhase('apply')).toBe('applying')
    expect(executingPhase('one-shot')).toBe('preparing')
    expect(modeLabel('prepare')).toBe('prepare')
    expect(modeLabel('apply')).toBe('apply')
    expect(modeLabel('one-shot')).toBe('update')
    expect(phaseForResult('success')).toBe('success')
    expect(phaseForResult('failed')).toBe('failed')
    expect(phaseForResult('rolledback')).toBe('rolledback')
    expect(isTerminalPhase('success')).toBe(true)
    expect(isTerminalPhase('prepared')).toBe(false)
    expect(isPreparedPhase('prepared')).toBe(true)
    expect(isPreparedPhase('preparing')).toBe(false)
  })

  it('resolves the staged marker under the prefix', () => {
    const root = scratch()
    expect(stagedApplyPath(join(root, 'prefix'))).toBe(join(root, 'prefix', 'harness', '.staged-apply.json'))
    expect(hasStagedApply(join(root, 'prefix'))).toBe(false)
    stageMarker(root)
    expect(hasStagedApply(join(root, 'prefix'))).toBe(true)
  })
})

describe('parseRunLog', () => {
  it('reads step markers, the last line, the bounded tail, and no result', () => {
    const parsed = parseRunLog([
      '\u001b[1m[1/9]\u001b[0m environment: existing install under /home/dsh',
      '  \u001b[32m✓\u001b[0m cli found',
      '[2/9] source: stable channel archive',
      '[7/9] home, dependencies and migrations',
      '  ! WARNING: profile dependency refresh failed',
    ].join('\n'))
    expect(parsed.step).toBe(7)
    expect(parsed.steps).toBe(9)
    expect(parsed.result).toBeNull()
    expect(parsed.lastLine).toBe('  ! WARNING: profile dependency refresh failed')
    expect(parsed.logTail).toHaveLength(5)
    expect(parsed.logTail[0]).toBe('[1/9] environment: existing install under /home/dsh')
  })

  it('keeps the highest step and ignores a later lower marker', () => {
    const parsed = parseRunLog('[9/9] self-check\n[8/9] stale banner\n')
    expect(parsed.step).toBe(9)
  })

  it.each([
    ['Enpoi Harness successfully updated!', 'success'],
    ['dsh is already up to date: 0.1.7-enpoi.2.84 (stable channel)', 'success'],
    ['Update applied: 0.1.7-enpoi.2.84 (stable channel) — current → 0.1.7-enpoi.2.84', 'success'],
    ['dsh update FAILED; rolled back to 0.1.7-enpoi.2.81 (previous tree self-check: ok)', 'rolledback'],
    ['✗ ERROR: no install state at /home/dsh/harness/install-state.json', 'failed'],
    ['dsh update FAILED; rolled back to x, but the user-file restore did NOT complete.', 'rolledback'],
  ] as const)('classifies %j as %s', (line, result) => {
    expect(resultFromLine(line)).toBe(result)
    expect(parseRunLog(`[9/9] self-check\n${line}\n`).result).toBe(result)
  })

  it('never treats the prepare completion line as a terminal result', () => {
    expect(resultFromLine('Update prepared: 0.1.7-enpoi.2.84 (stable channel) — nothing was switched or restarted.')).toBeNull()
    expect(parseRunLog('[7/9] home, dependencies and migrations\nUpdate prepared: 0.1.7-enpoi.2.84 (stable channel) — nothing was switched or restarted.\n').result).toBeNull()
  })

  it('lets the last result line win and keeps lowercase warnings non-terminal', () => {
    expect(parseRunLog('✗ ERROR: fetch failed\ndsh update FAILED; rolled back to 0.1.7-enpoi.2.81\n').result).toBe('rolledback')
    expect(parseRunLog('  ! WARNING: profile dependency refresh failed\n').result).toBeNull()
  })

  it('caps the tail at 40 lines and survives empty input', () => {
    const many = Array.from({ length: 60 }, (_, index) => `[9/9] line ${String(index)}`).join('\n')
    expect(parseRunLog(many).logTail).toHaveLength(40)
    expect(parseRunLog('').lastLine).toBe('')
    expect(parseRunLog('').step).toBe(0)
  })

  it('reads a bounded window from a real log file and parses the tail', () => {
    const dir = scratch()
    const file = join(dir, 'run.log')
    const noise = Array.from({ length: 200 }, (_, index) => `noise line ${String(index)}`).join('\n')
    writeFileSync(file, `${noise}\n[9/9] self-check\nEnpoi Harness successfully updated!\n`)
    const parsed = readRunLog(file, 512)
    expect(parsed.result).toBe('success')
    expect(parsed.step).toBe(9)
    expect(readRunLog(join(dir, 'missing.log')).lastLine).toBe('')
  })
})

describe('run record persistence and liveness', () => {
  it('round-trips through run.json and rejects malformed documents', () => {
    const dir = scratch()
    const file = runRecordPath(dir)
    const first = record({
      mode: 'apply',
      phase: 'applying',
      step: 8,
      staged: true,
      lastLine: '[8/9] switch, service and backfill',
    })
    expect(writeRunRecord(file, first)).toBe(true)
    expect(readRunRecord(file)).toEqual(first)

    writeFileSync(file, '{"runId": 42}')
    expect(readRunRecord(file)).toBeNull()
    writeFileSync(file, 'not json')
    expect(readRunRecord(file)).toBeNull()
    expect(readRunRecord(join(dir, 'missing.json'))).toBeNull()
  })

  it('compares records for redundant-write suppression', () => {
    expect(sameRunRecord(record(), record())).toBe(true)
    expect(sameRunRecord(record(), record({ step: 3 }))).toBe(false)
  })

  it('reads the wrapper pid file and prefers it over the launch pid', () => {
    const dir = scratch()
    const file = join(dir, 'run.pid')
    writeFileSync(file, ' 12345 \n')
    expect(readRunPid(file)).toBe(12345)
    expect(readRunPid(join(dir, 'missing.pid'))).toBeNull()
    writeFileSync(file, 'nonsense')
    expect(readRunPid(file)).toBeNull()

    const home = scratch()
    const rec = record({ pid: 1 })
    expect(effectivePid(home, rec)).toBe(1)
    mkdirSync(join(home, 'update-check'), { recursive: true })
    writeFileSync(join(home, 'update-check', 'run.pid'), String(process.pid))
    expect(effectivePid(home, rec)).toBe(process.pid)
    expect(isRunActive(home, rec)).toBe(true)
    expect(isRunActive(home, record({ result: 'success' }))).toBe(false)
    expect(isRunActive(home, record({ phase: 'prepared' }))).toBe(false)
    expect(isProcessAlive(process.pid)).toBe(true)
  })

  it('normalizes a legacy record that carried the OS rung in `rung` (rung/launcher split)', () => {
    const dir = scratch()
    const file = runRecordPath(dir)
    mkdirSync(join(dir, 'update-check'), { recursive: true })
    writeFileSync(file, JSON.stringify({
      runId: 'run-old',
      target: '0.1.7-enpoi.2.84',
      channel: 'stable',
      mode: 'prepare',
      phase: 'prepared',
      step: 7,
      steps: 9,
      lastLine: '[7/9] home, dependencies and migrations',
      startedAt: '2026-10-13T12:00:00.000Z',
      pid: null,
      logPath: '/x/run.log',
      result: null,
      // The pre-split shape: the OS launcher lived in `rung`, no `launcher`.
      rung: 'setsid',
      staged: true,
      logTail: [],
    }))
    const record = readRunRecord(file)!
    expect(record).toMatchObject({
      rung: 'two-phase',
      launcher: 'setsid',
      mode: 'prepare',
      phase: 'prepared',
      staged: true,
      step: 7,
    })
    // The normalized record still round-trips.
    expect(writeRunRecord(file, record)).toBe(true)
    expect(readRunRecord(file)).toEqual(record)
  })

  it('falls back to the mode-derived rung for an unknown value', () => {
    const dir = scratch()
    const file = runRecordPath(dir)
    mkdirSync(join(dir, 'update-check'), { recursive: true })
    writeFileSync(file, JSON.stringify({
      runId: 'run-broken',
      target: 'x',
      channel: 'stable',
      mode: 'one-shot',
      phase: 'preparing',
      startedAt: '2026-10-13T12:00:00.000Z',
      logPath: '/x/run.log',
      result: null,
      rung: 'wat',
      staged: false,
      logTail: [],
    }))
    expect(readRunRecord(file)).toMatchObject({ rung: 'one-shot', launcher: 'wat', mode: 'one-shot' })
  })

  it('builds terminal and prepared records', () => {
    const at = (): Date => new Date('2026-10-13T12:30:00.000Z')
    const failed = terminalRecord(record({ lastLine: '✗ ERROR: nope' }), 'failed', at, false)
    expect(failed).toMatchObject({ phase: 'failed', result: 'failed', reason: '✗ ERROR: nope', finishedAt: '2026-10-13T12:30:00.000Z' })
    const success = terminalRecord(record({ lastLine: 'Enpoi Harness successfully updated!' }), 'success', at, false)
    expect(success).toMatchObject({ phase: 'success', result: 'success' })
    expect(success.reason).toBeUndefined()
    const prepared = preparedRecord(record({ step: 7 }), at)
    expect(prepared).toMatchObject({ phase: 'prepared', result: null, staged: true, step: 7, finishedAt: '2026-10-13T12:30:00.000Z' })
    expect(prepared.reason).toBeUndefined()
  })
})

describe('progress freshness and the staged-apply record', () => {
  it('measures the newest file mtime and never calls missing evidence stale', () => {
    const dir = scratch()
    const file = join(dir, 'run.log')
    writeFileSync(file, 'x')
    const now = Date.now()
    const age = progressAgeMs([file], now)
    expect(age).not.toBeNull()
    expect(age!).toBeLessThan(5_000)
    expect(isProgressStale(age)).toBe(false)
    expect(isProgressStale(progressAgeMs([join(dir, 'missing')], now))).toBe(false)
    expect(progressAgeMs([join(dir, 'missing')], now)).toBeNull()
    expect(isProgressStale(RUN_STALE_WINDOW_MS + 1)).toBe(true)
    expect(isProgressStale(RUN_STALE_WINDOW_MS - 1)).toBe(false)
    expect(fileMtimeMs(file)).toBeGreaterThan(0)
    expect(fileMtimeMs(join(dir, 'missing'))).toBeNull()
  })

  it('reads and validates the engine staged-apply record', () => {
    const prefix = scratch()
    expect(readStagedApply(prefix)).toBeNull()
    mkdirSync(join(prefix, 'harness'), { recursive: true })
    writeFileSync(stagedApplyPath(prefix), JSON.stringify({
      version: '0.1.7-enpoi.2.87',
      treeDirName: '0.1.7-enpoi.2.87',
      channel: 'stable',
      releaseCommit: null,
      prebuilt: true,
      preparedAt: '2026-10-13T07:25:52Z',
    }))
    expect(readStagedApply(prefix)).toEqual({
      version: '0.1.7-enpoi.2.87',
      treeDirName: '0.1.7-enpoi.2.87',
      channel: 'stable',
      preparedAt: '2026-10-13T07:25:52Z',
    })
    writeFileSync(stagedApplyPath(prefix), '{"version": ""}')
    expect(readStagedApply(prefix)).toBeNull()
    writeFileSync(stagedApplyPath(prefix), 'not json')
    expect(readStagedApply(prefix)).toBeNull()
  })

  it('requires the staged tree and its completion witness, not just the marker', () => {
    const prefix = join(scratch(), 'prefix')
    mkdirSync(join(prefix, 'harness'), { recursive: true })
    writeFileSync(stagedApplyPath(prefix), JSON.stringify({
      version: '0.1.7-enpoi.2.84',
      treeDirName: '0.1.7-enpoi.2.84',
      channel: 'stable',
      preparedAt: '2026-10-13T07:25:52Z',
    }))
    // The marker alone is not an applyable update (a rolled-back apply keeps
    // the record while archiving the tree as <dir>.failed-<ts>).
    expect(hasStagedApply(prefix)).toBe(true)
    expect(stagedApplyReady(prefix)).toBe(false)
    mkdirSync(join(prefix, 'harness', '0.1.7-enpoi.2.84'), { recursive: true })
    expect(stagedApplyReady(prefix)).toBe(false)
    writeFileSync(join(prefix, 'harness', '0.1.7-enpoi.2.84', '.dsh-install-complete'), '{}\n')
    expect(stagedApplyReady(prefix)).toBe(true)
    // A tree name outside the engine's safe segment set never reaches a path.
    writeFileSync(stagedApplyPath(prefix), JSON.stringify({
      version: 'x', treeDirName: '../etc', channel: 'stable', preparedAt: '',
    }))
    expect(stagedApplyReady(prefix)).toBe(false)
  })

  it('honours an explicit live override in reconcileRunRecord', async () => {
    const home = scratch()
    mkdirSync(join(home, 'update-check'), { recursive: true })
    writeFileSync(join(home, 'update-check', 'run.pid'), String(process.pid))
    const pidLive = record({ phase: 'preparing', step: 4 })
    // The pid probe alone would keep it; the strong-liveness override reconciles it.
    const { record: reconciled, changed } = reconcileRunRecord(pidLive, identity('0.1.7-enpoi.2.81'), {
      home,
      prefix: join(home, 'prefix'),
      now: () => new Date('2026-10-13T12:30:00.000Z'),
    }, { live: false })
    expect(changed).toBe(true)
    expect(reconciled.result).toBe('failed')
    const { changed: unchanged } = reconcileRunRecord(pidLive, identity('0.1.7-enpoi.2.81'), {
      home,
      prefix: join(home, 'prefix'),
    }, { live: true })
    expect(unchanged).toBe(false)
  })
})

describe('reconcileRunRecord', () => {
  it('keeps a live run untouched (the watcher resumes)', () => {
    const home = scratch()
    const live = record({ phase: 'applying', step: 8 })
    mkdirSync(join(home, 'update-check'), { recursive: true })
    writeFileSync(join(home, 'update-check', 'run.pid'), String(process.pid))
    const result = reconcileRunRecord(live, identity('0.1.7-enpoi.2.81'), {
      home,
      prefix: join(home, 'prefix'),
    })
    expect(result.changed).toBe(false)
    expect(result.record).toBe(live)
  })

  it('decodes a terminal log line when the watcher died before reading it', () => {
    const home = scratch()
    const logPath = join(home, 'run.log')
    writeFileSync(logPath, '[9/9] self-check\ndsh update FAILED; rolled back to 0.1.7-enpoi.2.81\n')
    const result = reconcileRunRecord(record({ mode: 'apply', phase: 'applying', logPath }), identity('0.1.7-enpoi.2.81'), {
      home,
      prefix: join(home, 'prefix'),
      now: () => new Date('2026-10-13T12:30:00.000Z'),
    })
    expect(result.changed).toBe(true)
    expect(result.record).toMatchObject({ result: 'rolledback', phase: 'rolledback', lastLine: expect.stringContaining('rolled back') })
  })

  it('keeps a prepared record while its staged marker exists (survives restarts)', () => {
    const home = scratch()
    const root = { home, prefix: join(home, 'prefix') }
    stageMarker(home)
    const prepared = record({ phase: 'prepared', staged: true, step: 7 })
    const result = reconcileRunRecord(prepared, identity('0.1.7-enpoi.2.81'), root)
    expect(result.changed).toBe(false)
    expect(result.record).toBe(prepared)
  })

  it('fails a prepared record whose staged marker disappeared before apply', () => {
    const home = scratch()
    const prepared = record({ phase: 'prepared', staged: true })
    const result = reconcileRunRecord(prepared, identity('0.1.7-enpoi.2.81'), {
      home,
      prefix: join(home, 'prefix'),
      now: () => new Date('2026-10-13T12:30:00.000Z'),
    })
    expect(result.changed).toBe(true)
    expect(result.record).toMatchObject({ result: 'failed', phase: 'failed' })
    expect(result.record.reason).toContain('does not match the target')
  })

  it('promotes a dead prepare that did stage the tree to prepared', () => {
    const home = scratch()
    const logPath = join(home, 'run.log')
    writeFileSync(logPath, '[7/9] home, dependencies and migrations\n')
    stageMarker(home)
    const result = reconcileRunRecord(record({ phase: 'preparing', logPath }), identity('0.1.7-enpoi.2.81'), {
      home,
      prefix: join(home, 'prefix'),
      now: () => new Date('2026-10-13T12:30:00.000Z'),
    })
    expect(result.changed).toBe(true)
    expect(result.record).toMatchObject({ phase: 'prepared', result: null, staged: true, lastLine: '[7/9] home, dependencies and migrations' })
  })

  it('marks success when the version reached the target (prepare or apply died before its line)', () => {
    const home = scratch()
    const result = reconcileRunRecord(
      record({ mode: 'apply', phase: 'applying', step: 9 }),
      identity('0.1.7-enpoi.2.84'),
      { home, prefix: join(home, 'prefix'), now: () => new Date('2026-10-13T12:30:00.000Z') },
    )
    expect(result.changed).toBe(true)
    expect(result.record).toMatchObject({ result: 'success', phase: 'success', finishedAt: '2026-10-13T12:30:00.000Z' })
  })

  it('marks a failed prepare with a clear reason when nothing staged and the version is old', async () => {
    const home = scratch()
    mkdirSync(join(home, 'update-check'), { recursive: true })
    writeFileSync(join(home, 'update-check', 'run.pid'), String(await deadPid()))
    const { record: reconciled, changed } = reconcileRunRecord(
      record({ phase: 'preparing', step: 4, lastLine: '[4/9] dependencies and build' }),
      identity('0.1.7-enpoi.2.81'),
      { home, prefix: join(home, 'prefix'), now: () => new Date('2026-10-13T12:30:00.000Z') },
    )
    expect(changed).toBe(true)
    expect(reconciled).toMatchObject({ result: 'failed', phase: 'failed' })
    expect(reconciled.reason).toContain('the prepare run is no longer running')
    expect(reconciled.reason).toContain('0.1.7-enpoi.2.81')
    expect(reconciled.reason).toContain('0.1.7-enpoi.2.84')
  })

  it('names the installer last failure line in the reconcile reason', () => {
    const home = scratch()
    const logPath = join(home, 'run.log')
    writeFileSync(logPath, [
      '[7/9] home, dependencies and migrations',
      'FAIL enpoi-custom-tools  — esbuild not found; cannot rebuild (source inputs changed)',
      '! WARNING: profile plugin build failed',
      '',
    ].join('\n'))
    const { record: reconciled } = reconcileRunRecord(
      record({ phase: 'preparing', step: 7, logPath }),
      identity('0.2.3-enpoi.2.1'),
      { home, prefix: join(home, 'prefix'), now: () => new Date('2026-12-05T01:26:00.000Z') },
    )
    expect(reconciled.result).toBe('failed')
    expect(reconciled.reason).toContain('esbuild not found')
    expect(reconciled.reason).toContain('does not match the target')
  })

  it('lastFailureLine skips step headers, success lines, and health rows', () => {
    expect(lastFailureLine([
      '[7/9] home, dependencies and migrations',
      '✓ Verifying Enpoi profile plugins (3s)',
      'health: PASS',
      'Error: profile dependency install failed',
    ])).toBe('Error: profile dependency install failed')
    expect(lastFailureLine(['[8/9] switch, service and backfill', 'Update applied: 1 -> 2'])).toBeNull()
    expect(lastFailureLine(['[7/9] home', '! WARNING: profile plugin build failed'])).toBe('! WARNING: profile plugin build failed')
    expect(lastFailureLine(['projection backfill run failed (continuing)'])).toBeNull()
  })

  it('marks a failed apply when the version never reached the target', async () => {
    const home = scratch()
    mkdirSync(join(home, 'update-check'), { recursive: true })
    writeFileSync(join(home, 'update-check', 'run.pid'), String(await deadPid()))
    const { record: reconciled } = reconcileRunRecord(
      record({ mode: 'apply', phase: 'applying', step: 8 }),
      identity('0.1.7-enpoi.2.81'),
      { home, prefix: join(home, 'prefix'), now: () => new Date('2026-10-13T12:30:00.000Z') },
    )
    expect(reconciled.result).toBe('failed')
    expect(reconciled.reason).toContain('the apply run is no longer running')
  })

  it('marks a dead one-shot update with the update-run wording and never prepared', async () => {
    const home = scratch()
    mkdirSync(join(home, 'update-check'), { recursive: true })
    writeFileSync(join(home, 'update-check', 'run.pid'), String(await deadPid()))
    const { record: reconciled } = reconcileRunRecord(
      record({ mode: 'one-shot', rung: 'one-shot', phase: 'preparing', step: 7 }),
      identity('0.1.7-enpoi.2.81'),
      { home, prefix: join(home, 'prefix'), now: () => new Date('2026-10-13T12:30:00.000Z') },
    )
    expect(reconciled.result).toBe('failed')
    expect(reconciled.phase).not.toBe('prepared')
    expect(reconciled.reason).toContain('the update run is no longer running')
  })

  it('is idempotent on a terminal record', () => {
    const terminal = record({ result: 'rolledback', phase: 'rolledback', reason: 'rolled back' })
    const { record: again, changed } = reconcileRunRecord(terminal, identity('0.1.7-enpoi.2.81'), {
      home: scratch(),
      prefix: scratch(),
    })
    expect(changed).toBe(false)
    expect(again).toBe(terminal)
  })

  it('reports an unknown install version verbatim', async () => {
    const home = scratch()
    mkdirSync(join(home, 'update-check'), { recursive: true })
    writeFileSync(join(home, 'update-check', 'run.pid'), String(await deadPid()))
    const { record: reconciled } = reconcileRunRecord(record(), identity(''), { home, prefix: join(home, 'prefix') })
    expect(reconciled.result).toBe('failed')
    expect(reconciled.reason).toContain('unknown')
  })
})

/** An engine marker document (the reconcile/identity tests craft fields). */
function engineMarker(overrides: Partial<EngineRunMarker> = {}): EngineRunMarker {
  return {
    runId: '1750000000-77',
    pid: 4242,
    mode: 'apply',
    step: 9,
    steps: 9,
    phase: 'done',
    startedAt: '2026-10-13T12:00:00Z',
    logPath: '',
    version: '0.1.7-enpoi.2.84',
    target: '0.1.7-enpoi.2.84',
    ...overrides,
  }
}

describe('runMatchesMarker', () => {
  it('matches on the log path, or on mode plus target/version agreement', () => {
    expect(runMatchesMarker(record({ logPath: '/x/run.log' }), engineMarker({ logPath: '/x/run.log' }))).toBe(true)
    expect(runMatchesMarker(record({ mode: 'apply', logPath: '/x/run.log' }), engineMarker({ logPath: '/y/install.log' }))).toBe(true)
    expect(runMatchesMarker(record({ mode: 'apply' }), engineMarker({ mode: 'prepare' }))).toBe(false)
    expect(runMatchesMarker(record({ mode: 'apply', target: '0.1.7-enpoi.2.84' }), engineMarker({ target: '0.1.7-enpoi.2.85', version: '0.1.7-enpoi.2.85' }))).toBe(false)
    expect(runMatchesMarker(record({ mode: 'prepare', target: '0.1.7-enpoi.2.84' }), engineMarker({ mode: 'prepare', target: '' }))).toBe(true)
    expect(runMatchesMarker(record({ mode: 'one-shot', target: '0.1.7-enpoi.2.84' }), engineMarker({ mode: 'plain', target: '0.1.7-enpoi.2.84' }))).toBe(true)
  })
})

describe('reconcileRunRecord with the engine marker', () => {
  it('honours a matching done marker before the stale identity comparison (recon D10)', () => {
    const home = scratch()
    const { record: reconciled, changed } = reconcileRunRecord(
      record({ mode: 'apply', phase: 'applying', step: 9 }),
      identity('0.1.7-enpoi.2.81'),
      { home, prefix: join(home, 'prefix'), now: () => new Date('2026-10-13T12:30:00.000Z'), marker: engineMarker() },
      { live: false },
    )
    expect(changed).toBe(true)
    expect(reconciled).toMatchObject({ result: 'success', phase: 'success', finishedAt: '2026-10-13T12:30:00.000Z' })
  })

  it('keeps the identity verdict when the marker is not done', () => {
    const home = scratch()
    const { record: reconciled } = reconcileRunRecord(
      record({ mode: 'apply', phase: 'applying', step: 8 }),
      identity('0.1.7-enpoi.2.81'),
      { home, prefix: join(home, 'prefix'), marker: engineMarker({ phase: 'running' }) },
      { live: false },
    )
    expect(reconciled.result).toBe('failed')
    expect(reconciled.reason).toContain('does not match the target')
  })

  it('keeps the identity verdict when the done marker names another run', () => {
    const home = scratch()
    const { record: reconciled } = reconcileRunRecord(
      record({ mode: 'apply', phase: 'applying', step: 8 }),
      identity('0.1.7-enpoi.2.81'),
      { home, prefix: join(home, 'prefix'), marker: engineMarker({ target: '0.1.7-enpoi.2.85', version: '0.1.7-enpoi.2.85' }) },
      { live: false },
    )
    expect(reconciled.result).toBe('failed')
  })
})

describe('recoverable (served run-record field)', () => {
  it('computes the client heuristic across result, staged, and reason permutations', () => {
    expect(isRecoverableRun(record())).toBe(false)
    expect(isRecoverableRun(record({ result: 'success', phase: 'success' }))).toBe(false)
    expect(isRecoverableRun(record({ result: 'failed', phase: 'failed' }))).toBe(false)
    expect(isRecoverableRun(record({ result: 'failed', phase: 'failed', staged: true }))).toBe(true)
    expect(isRecoverableRun(record({ result: 'rolledback', phase: 'rolledback', staged: true }))).toBe(true)
    expect(isRecoverableRun(record({ result: 'cancelled', phase: 'cancelled', reason: 'The attached update was cancelled' }))).toBe(false)
    expect(isRecoverableRun(record({ result: 'failed', phase: 'failed', reason: 'another update is already running (PID 1)' }))).toBe(true)
    expect(isRecoverableRun(record({ result: 'failed', phase: 'failed', reason: 'the run is stale' }))).toBe(true)
    expect(isRecoverableRun(record({ result: 'rolledback', phase: 'rolledback', reason: 'rolled back to 0.1.7-enpoi.2.81' }))).toBe(false)
  })

  it('serves the computed field for legacy documents without it', () => {
    const dir = scratch()
    mkdirSync(join(dir, 'update-check'), { recursive: true })
    const file = runRecordPath(dir)
    const legacy = { ...record({ result: 'failed', phase: 'failed', staged: true }), recoverable: undefined }
    writeFileSync(file, JSON.stringify(legacy))
    expect(readRunRecord(file)).toMatchObject({ recoverable: true })
    writeFileSync(file, JSON.stringify({ ...legacy, result: 'success', phase: 'success', staged: false }))
    expect(readRunRecord(file)).toMatchObject({ recoverable: false })
  })
})
