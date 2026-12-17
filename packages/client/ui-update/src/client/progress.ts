/**
 * Browser-side progress model for the polling fallback (and for monotonic
 * clamping of pushed frames). Mirrors the host stage mapping so a host that
 * predates the stream still renders the same stage panel.
 *
 * @module @deepseek-ai/dsh-client-ui-update/client/progress
 */
import {
  RUN_STEP_TOTAL_WIRE,
  UPDATE_STAGES,
  type UpdateCheckStatusWire,
  type UpdateDownloadWire,
  type UpdateProgressWire,
  type UpdateRunWire,
  type UpdateStage,
} from './rpc.ts'

export { UPDATE_STAGES }
export type { UpdateDownloadWire, UpdateProgressWire, UpdateStage }

const SIZE_WATCH_PROGRESS = /(\d+(?:\.\d+)?)\s*MB\s+of\s+(\d+(?:\.\d+)?)\s*MB\s*\(\s*(\d+(?:\.\d+)?)\s*%\s*\)/i
const FAST_PATH_PROGRESS = /\[[^\]]*\]\s*(\d+(?:\.\d+)?)\s*%\s*·\s*(\d+(?:\.\d+)?)\s*\/\s*(\d+(?:\.\d+)?)\s*MB/i
const CLI_DOWNLOAD_PROGRESS = /\[download\]\s*(\d+(?:\.\d+)?)\s*%/i
const SPEED = /(\d+(?:\.\d+)?)\s*(MB|KB)\/s/i
const MB = 1024 * 1024
const KB = 1024

function clampPercent(value: number): number {
  if (!Number.isFinite(value)) return 0
  return Math.max(0, Math.min(100, Math.round(value)))
}

/**
 * Parse download progress from one log line (mirror of the host parser).
 * @param line - the run's last line.
 * @returns parsed download progress, or undefined.
 */
export function parseDownloadProgress(line: string): UpdateDownloadWire | undefined {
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

const CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f]/g
const ANSI = /\u001b\[[0-9;?]*[ -/]*[@-~]/g

/**
 * Filter a log tail for the Details pane: drop progress redraws and duplicate
 * consecutive lines, strip control sequences, bound the tail.
 * @param lines - raw log lines, oldest first.
 * @param limit - maximum lines kept (default 40).
 * @returns filtered lines, oldest first.
 */
export function filterLog(lines: readonly string[], limit = 40): string[] {
  const out: string[] = []
  for (const raw of lines) {
    const line = raw.replace(ANSI, '').replace(CONTROL, '').replace(/\s+$/, '')
    if (line.trim() === '') continue
    if (/^[\s.·#=<>-]+$/.test(line)) continue
    if (out.at(-1) === line) continue
    out.push(line)
  }
  return out.slice(-Math.max(1, limit))
}

function stageForRun(run: UpdateRunWire): UpdateStage {
  if (run.result === 'success') return 'done'
  if (run.phase === 'prepared') return 'restart'
  if (run.phase === 'starting') return 'download'
  if (run.mode === 'apply' || run.phase === 'applying') {
    if (run.step >= 8) return 'restart'
    if (run.step >= 7) return 'migrate'
    return run.step > 0 ? 'install' : 'download'
  }
  if (run.rung === 'one-shot' && run.step >= 8) return 'restart'
  if (run.step <= 0) return 'download'
  if (run.step <= 2) return 'download'
  if (run.step <= 4) return 'verify'
  if (run.step <= 6) return 'install'
  if (run.step <= 7) return 'migrate'
  return 'restart'
}

/**
 * Build a progress snapshot from polled status/run (host fallback path).
 * @param status - latest check status, or null.
 * @param run - latest run record, or null.
 * @param previous - prior snapshot for monotonic clamping (optional).
 * @returns the progress snapshot.
 */
export function progressFromPoll(
  status: UpdateCheckStatusWire | null,
  run: UpdateRunWire | null,
  previous: UpdateProgressWire | null = null,
): UpdateProgressWire | null {
  if (status === null && run === null) return previous
  if (run === null) {
    return {
      runId: null,
      stage: 'check',
      stageIndex: 0,
      stageCount: UPDATE_STAGES.length,
      step: 0,
      steps: RUN_STEP_TOTAL_WIRE,
      percent: 0,
      log: [],
      ...(status?.error === undefined ? {} : { error: status.error }),
      active: false,
    }
  }
  const stage = stageForRun(run)
  const steps = run.steps > 0 ? run.steps : RUN_STEP_TOTAL_WIRE
  const download = stage === 'download' || stage === 'verify' ? parseDownloadProgress(run.lastLine) : undefined
  const stepPercent = steps <= 0 ? 0 : clampPercent((run.step / steps) * 100)
  const percent = download !== undefined ? download.percent : run.result === 'success' ? 100 : stepPercent
  const error = run.result !== null && run.result !== 'success'
    ? (run.reason ?? (run.lastLine !== '' ? run.lastLine : `update ${run.result}`))
    : undefined
  const raw: UpdateProgressWire = {
    runId: run.runId,
    stage,
    stageIndex: UPDATE_STAGES.indexOf(stage),
    stageCount: UPDATE_STAGES.length,
    step: run.step,
    steps,
    percent,
    ...(download === undefined ? {} : { download }),
    log: filterLog(run.logTail.length > 0 ? run.logTail : (run.lastLine === '' ? [] : [run.lastLine])),
    ...(error === undefined ? {} : { error }),
    active: run.result === null && run.phase !== 'prepared',
  }
  return clampProgress(previous, raw)
}

/**
 * Clamp a fresh snapshot against the previous one within the same runId:
 * stage index, step and percent never move backwards.
 * @param previous - prior snapshot, or null.
 * @param next - fresh snapshot.
 * @returns the monotonic snapshot.
 */
export function clampProgress(previous: UpdateProgressWire | null, next: UpdateProgressWire): UpdateProgressWire {
  if (previous === null || previous.runId !== next.runId) return next
  const stageIndex = Math.max(previous.stageIndex, next.stageIndex)
  const stage = UPDATE_STAGES[stageIndex] ?? next.stage
  return {
    ...next,
    stage,
    stageIndex,
    step: Math.max(previous.step, next.step),
    percent: Math.max(previous.percent, next.percent),
  }
}
