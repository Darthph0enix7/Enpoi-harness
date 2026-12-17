/**
 * enpoi-update-check — the unified, monotonic update progress model.
 *
 * One snapshot shape serves the push stream (`updateCheck/follow`) and the
 * polling fallback (`updateCheck.run` + `status`): named stages
 * (check → download → verify → install → migrate → restart → done), download
 * bytes/percent/speed parsed from the engine log, a filtered Details log, and
 * an explicit error. The stage/step/percent never move backwards within one
 * runId: the ordering bug is fixed at the source (here), so no client has to
 * guess whether a late line is a regression.
 *
 * @module dsh-enpoi-update-check/progress
 */

import {
  RUN_STEP_TOTAL,
  isPreparedPhase,
  type UpdatePhase,
  type UpdateRunRecord,
} from './run.js'
import type { UpdateCheckStatus } from './service.js'

/** Ordered progress stages the panel renders. */
export const UPDATE_STAGES = ['check', 'download', 'verify', 'install', 'migrate', 'restart', 'done'] as const

/** One progress stage. */
export type UpdateStage = typeof UPDATE_STAGES[number]

/** Download progress parsed from the engine's throttled progress lines. */
export interface UpdateDownloadProgress {
  readonly bytes?: number
  readonly totalBytes?: number
  readonly percent: number
  readonly speedBytesPerSec?: number
}

/** The filtered, displayable progress frame pushed to clients. */
export interface UpdateProgress {
  readonly runId: string | null
  readonly stage: UpdateStage
  readonly stageIndex: number
  readonly stageCount: number
  readonly step: number
  readonly steps: number
  readonly percent: number
  readonly download?: UpdateDownloadProgress
  readonly log: readonly string[]
  readonly error?: string
  readonly active: boolean
}

/** The whole wire frame: check status, run record, and its progress. */
export interface UpdateProgressFrame {
  readonly kind: 'snapshot'
  readonly at: string
  readonly status: UpdateCheckStatus
  readonly run: UpdateRunRecord | null
  readonly progress: UpdateProgress
}

const MB = 1024 * 1024
const KB = 1024

const SIZE_WATCH_PROGRESS = /(\d+(?:\.\d+)?)\s*MB\s+of\s+(\d+(?:\.\d+)?)\s*MB\s*\(\s*(\d+(?:\.\d+)?)\s*%\s*\)/i
const FAST_PATH_PROGRESS = /\[[^\]]*\]\s*(\d+(?:\.\d+)?)\s*%\s*·\s*(\d+(?:\.\d+)?)\s*\/\s*(\d+(?:\.\d+)?)\s*MB/i
const CLI_DOWNLOAD_PROGRESS = /\[download\]\s*(\d+(?:\.\d+)?)\s*%/i
const SPEED = /(\d+(?:\.\d+)?)\s*(MB|KB)\/s/i

function clampPercent(value: number): number {
  if (!Number.isFinite(value)) return 0
  return Math.max(0, Math.min(100, Math.round(value)))
}

/**
 * Parse download progress from one log line (the engine's three progress
 * forms). Pure string matching: never throws.
 * @param line - the last log line, verbatim.
 * @returns the parsed download progress, or undefined when the line carries none.
 */
export function parseDownloadProgress(line: string): UpdateDownloadProgress | undefined {
  let percent: number | null = null
  let bytes: number | undefined
  let totalBytes: number | undefined
  const sizeWatch = SIZE_WATCH_PROGRESS.exec(line)
  const fastPath = sizeWatch === null ? FAST_PATH_PROGRESS.exec(line) : null
  const cli = sizeWatch === null && fastPath === null ? CLI_DOWNLOAD_PROGRESS.exec(line) : null
  if (sizeWatch !== null) {
    percent = Number(sizeWatch[3])
    bytes = Math.round(Number(sizeWatch[1]) * MB)
    totalBytes = Math.round(Number(sizeWatch[2]) * MB)
  } else if (fastPath !== null) {
    percent = Number(fastPath[1])
    bytes = Math.round(Number(fastPath[2]) * MB)
    totalBytes = Math.round(Number(fastPath[3]) * MB)
  } else if (cli !== null) {
    percent = Number(cli[1])
  }
  if (percent === null || !Number.isFinite(percent)) return undefined
  const speed = SPEED.exec(line)
  const speedBytesPerSec = speed === null
    ? undefined
    : Math.round(Number(speed[1]) * (speed[2]?.toUpperCase() === 'KB' ? KB : MB))
  return {
    ...(bytes === undefined ? {} : { bytes }),
    ...(totalBytes === undefined ? {} : { totalBytes }),
    percent: clampPercent(percent),
    ...(speedBytesPerSec === undefined ? {} : { speedBytesPerSec }),
  }
}

/** Strip ANSI escapes and control characters from one log line. */
function stripControl(line: string): string {
  // eslint-disable-next-line no-control-regex
  return line.replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, '').replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '')
}

/**
 * Filter a raw log tail into displayable Details lines: control codes and
 * bare spinner/progress-bar redraws are dropped, whitespace is collapsed, and
 * consecutive duplicates are folded. Bounded to the newest `limit` lines.
 * @param lines - raw log tail, oldest first.
 * @param limit - maximum lines returned (default 40).
 * @returns the filtered lines, oldest first.
 */
export function filterProgressLog(lines: readonly string[], limit = 40): string[] {
  const out: string[] = []
  for (const raw of lines) {
    const line = stripControl(raw).replace(/\s+$/, '')
    if (line.trim() === '') continue
    // Bare progress redraws belong in the download block, not in Details.
    if (/^[\s.·#=<>-]+$/.test(line)) continue
    if (out.at(-1) === line) continue
    out.push(line)
  }
  return out.slice(-Math.max(1, limit))
}

/** The stage a non-terminal phase/step maps to. */
function stageForPhase(phase: UpdatePhase, step: number, mode: UpdateRunRecord['mode'], rung: UpdateRunRecord['rung']): UpdateStage {
  if (phase === 'success') return 'done'
  if (phase === 'prepared') return 'restart'
  if (phase === 'starting') return 'download'
  // A one-shot run switches in the same log band; both rungs use the same
  // numbered steps (1 environment … 7 migrations, 8 switch, 9 self-check).
  if (mode === 'apply' || phase === 'applying') {
    if (step >= 8) return 'restart'
    if (step >= 7) return 'migrate'
    return step > 0 ? 'install' : 'download'
  }
  if (rung === 'one-shot' && step >= 8) return 'restart'
  if (step <= 0) return 'download'
  if (step <= 2) return 'download'
  if (step <= 4) return 'verify'
  if (step <= 6) return 'install'
  if (step <= 7) return 'migrate'
  return 'restart'
}

/** Raw (unclamped) progress derived from one status + run pair. */
export interface RawProgress {
  readonly stage: UpdateStage
  readonly step: number
  readonly steps: number
  readonly percent: number
  readonly download?: UpdateDownloadProgress
  readonly log: readonly string[]
  readonly error?: string
  readonly active: boolean
}

/**
 * Derive raw progress from the check status and run record. Monotonicity is
 * the tracker's job; this is the pure stage mapping.
 * @param status - the current check status.
 * @param run - the current run record, or null.
 * @param nowIso - timestamp used only when no run exists.
 * @returns the derived progress (without the monotonic clamp).
 */
export function deriveProgress(status: UpdateCheckStatus, run: UpdateRunRecord | null, nowIso: string): RawProgress {
  void nowIso
  if (run === null) {
    const errorText = status.error
    return {
      stage: 'check',
      step: 0,
      steps: RUN_STEP_TOTAL,
      percent: 0,
      log: [],
      ...(errorText === undefined ? {} : { error: errorText }),
      active: false,
    }
  }
  const phase = run.phase
  const stage = stageForPhase(phase, run.step, run.mode, run.rung)
  const steps = run.steps > 0 ? run.steps : RUN_STEP_TOTAL
  const active = run.result === null && !isPreparedPhase(phase)
  const download = stage === 'download' || stage === 'verify' ? parseDownloadProgress(run.lastLine) : undefined
  const stepPercent = steps <= 0 ? 0 : clampPercent((run.step / steps) * 100)
  const percent = download !== undefined ? download.percent : run.result === 'success' ? 100 : stepPercent
  const error = run.result !== null && run.result !== 'success'
    ? (run.reason ?? (run.lastLine !== '' ? run.lastLine : `update ${run.result}`))
    : undefined
  return {
    stage,
    step: run.step,
    steps,
    percent,
    ...(download === undefined ? {} : { download }),
    log: filterProgressLog(run.logTail.length > 0 ? run.logTail : (run.lastLine === '' ? [] : [run.lastLine])),
    ...(error === undefined ? {} : { error }),
    active,
  }
}

/**
 * Monotonic progress: within one runId the highest stage, step, and percent
 * ever observed are remembered and every later snapshot is clamped to them, so
 * a stale/out-of-order record can never move the panel backwards. A new runId
 * (or the absence of a run) resets the watermark.
 */
export class ProgressTracker {
  private runId: string | null = null
  private stageIndex = 0
  private step = 0
  private percent = 0

  /**
   * Clamp one derived progress snapshot against the watermark.
   * @param runId - owning run id, or null when no run exists.
   * @param raw - the freshly derived progress.
   * @param steps - declared step total.
   * @returns the clamped progress with `runId` attached.
   */
  observe(runId: string | null, raw: RawProgress): UpdateProgress {
    if (runId !== this.runId) {
      this.runId = runId
      this.stageIndex = 0
      this.step = 0
      this.percent = 0
    }
    const rawStageIndex = UPDATE_STAGES.indexOf(raw.stage)
    this.stageIndex = Math.max(this.stageIndex, rawStageIndex)
    this.step = Math.max(this.step, raw.step)
    this.percent = Math.max(this.percent, raw.percent)
    const stage = UPDATE_STAGES[this.stageIndex] ?? 'check'
    const download = raw.download === undefined
      ? undefined
      : { ...raw.download, percent: Math.max(raw.download.percent, 0) }
    return {
      runId,
      stage,
      stageIndex: this.stageIndex,
      stageCount: UPDATE_STAGES.length,
      step: this.step,
      steps: raw.steps,
      percent: this.percent,
      ...(download === undefined ? {} : { download }),
      log: raw.log,
      ...(raw.error === undefined ? {} : { error: raw.error }),
      active: raw.active,
    }
  }
}

/**
 * One complete frame builder over a status + run pair with a persistent
 * tracker. Used by the stream follow loop and exported for tests.
 */
export class ProgressModel {
  private readonly tracker = new ProgressTracker()
  private readonly now: () => Date

  /**
   * @param now - clock seam.
   */
  constructor(now: () => Date = () => new Date()) {
    this.now = now
  }

  /**
   * Build the next frame for one status/run pair.
   * @param status - current check status.
   * @param run - current run record, or null.
   * @returns the monotonic frame.
   */
  frame(status: UpdateCheckStatus, run: UpdateRunRecord | null): UpdateProgressFrame {
    const at = this.now().toISOString()
    const raw = deriveProgress(status, run, at)
    const progress = this.tracker.observe(run?.runId ?? null, raw)
    return { kind: 'snapshot', at, status, run, progress }
  }
}
