/**
 * The `/setup` guide's system-analysis bridge.
 *
 * The browser half talks to the private `/system-analysis/*` HTTP routes. The
 * TUI cannot (no browser cookie flow here), so it uses the equivalent
 * owner-only Typert Remote namespace `systemAnalysis/*` the Host exposes over
 * the same Gateway every other admin call uses. That namespace forwards the
 * SAME singleton the Web chip drives, so one run, one stored profile, one
 * decision — a TUI accept/reject is what the Web would show next load.
 *
 * Failure posture: the guide must never be blocked by the analysis. A missing
 * attach record, an older Host without the namespace, or a disabled
 * first-run-analysis plugin all become {@link AnalysisUnavailable}; the screen
 * says so and keeps the forward control.
 *
 * @module dsh-tui/onboardingAnalysis
 */

import { resolveAttach, rpcOnce } from './agent/enpoi-client.js'

/** One analysis run as the Host reports it. */
export interface OnboardingAnalysisJob {
  readonly state: 'idle' | 'running' | 'succeeded' | 'failed'
  readonly stage: string
  readonly stageIndex: number
  readonly stageCount: number
  readonly pct: number
  readonly error?: string
  readonly hasProfile: boolean
  readonly decision: 'seen' | 'accepted' | 'rejected' | null
}

/** A successful read or action. */
export interface AnalysisOk {
  readonly ok: true
  readonly job: OnboardingAnalysisJob
}

/** The Host does not offer the analysis (or is not reachable). */
export interface AnalysisUnavailable {
  readonly ok: false
  readonly unavailable: true
  readonly message: string
}

/** The Host answered, but refused or failed the call. */
export interface AnalysisFailure {
  readonly ok: false
  readonly unavailable: false
  readonly message: string
}

/** One call outcome; the screen renders all three without throwing. */
export type AnalysisResult = AnalysisOk | AnalysisUnavailable | AnalysisFailure

/** Methods this bridge calls. */
export type AnalysisAction = 'start' | 'accept' | 'reject' | 'seen'

/** Trim a Host error to something a one-line TUI field can show. */
function shortMessage(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error)
  return text.length > 180 ? `${text.slice(0, 177)}…` : text
}

/** Whether an error means "this Host simply has no analysis surface". */
function looksUnavailable(error: unknown): boolean {
  const text = error instanceof Error ? error.message : String(error)
  return /not mounted|system-analysis\/unavailable|unknown (remote|method|namespace)|not found|no Enpoi Host attach/i.test(text)
}

/** Validate one wire job; an unknown shape is a failure, never a crash. */
function parseJob(value: unknown): OnboardingAnalysisJob | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const job = value as Record<string, unknown>
  const state = job.state
  if (state !== 'idle' && state !== 'running' && state !== 'succeeded' && state !== 'failed') return undefined
  const decision = job.decision
  return {
    state,
    stage: typeof job.stage === 'string' ? job.stage : '',
    stageIndex: typeof job.stageIndex === 'number' ? Math.max(0, Math.floor(job.stageIndex)) : 0,
    stageCount: typeof job.stageCount === 'number' ? Math.max(0, Math.floor(job.stageCount)) : 0,
    pct: typeof job.pct === 'number' ? Math.min(100, Math.max(0, Math.round(job.pct))) : 0,
    hasProfile: job.hasProfile === true,
    decision: decision === 'seen' || decision === 'accepted' || decision === 'rejected' ? decision : null,
    ...typeof job.error === 'string' ? { error: job.error } : {},
  }
}

/** Call one `systemAnalysis/*` method with the owner attach record. */
async function call(method: string, args: Record<string, unknown> = {}): Promise<AnalysisResult> {
  const attach = await resolveAttach()
  if (attach === undefined) {
    return { ok: false, unavailable: true, message: 'Enpoi Host server not reachable — start it with `dsh service start` (or set ENPOI_HOST_URL)' }
  }
  try {
    const value = await rpcOnce(attach, method, args)
    const job = parseJob(value)
    return job === undefined
      ? { ok: false, unavailable: false, message: 'the Host returned an unexpected analysis payload' }
      : { ok: true, job }
  } catch (error) {
    return looksUnavailable(error)
      ? { ok: false, unavailable: true, message: shortMessage(error) }
      : { ok: false, unavailable: false, message: shortMessage(error) }
  }
}

/** Read the current run view. */
export async function readAnalysisStatus(): Promise<AnalysisResult> {
  return await call('systemAnalysis/status')
}

/** Start the singleton run (the Host ignores a second start while one is live). */
export async function startAnalysis(): Promise<AnalysisResult> {
  return await call('systemAnalysis/start')
}

/** Keep the stored profile. */
export async function acceptAnalysis(): Promise<AnalysisResult> {
  return await call('systemAnalysis/accept')
}

/** Discard the stored profile. */
export async function rejectAnalysis(): Promise<AnalysisResult> {
  return await call('systemAnalysis/reject')
}

/** Record the one-time seen marker (unused by this screen, kept symmetric). */
export async function markAnalysisSeen(): Promise<AnalysisResult> {
  return await call('systemAnalysis/seen')
}
