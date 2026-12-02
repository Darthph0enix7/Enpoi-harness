/**
 * Host update check and two-phase update run over the Enpoi Host's
 * `updateCheck` Remote — the same endpoints the Web `ui-update` surface polls.
 *
 * Nothing here decides whether an update exists: the Host's
 * `enpoi-update-check` plugin owns the catalog fetch, the install/channel
 * comparison, and the single-flight update process. The TUI only reads the
 * status, asks for a check, and relays the operator's explicit prepare /
 * apply / skip / cancel actions. Every failure is reported to the caller; a
 * missing endpoint surfaces as the shared {@link HostUnavailableError}.
 *
 * Wire form: `client.rpc('updateCheck/status', {})`; `dismiss` mirrors the
 * descriptor's single `request` parameter (`{ request: { version } }`).
 *
 * @module enpoi/updates
 */

import { hostRpc } from './enpoi-admin.js'

/** Check states the Host reports. */
export type HostUpdateState = 'unknown' | 'current' | 'available' | 'dismissed'

/** Newest-release summary carried by an available status. */
export interface HostUpdateLatest {
  readonly version: string
  readonly commit?: string
  readonly releasedAt?: string
  readonly notes: readonly string[]
}

/** `updateCheck/status`, `checkNow`, and `dismiss` reply. */
export interface HostUpdateStatus {
  readonly state?: HostUpdateState
  readonly current?: {
    readonly version?: string
    readonly commit?: string
    readonly channel?: string
  }
  readonly latest?: HostUpdateLatest
  readonly checkedAt?: string
  readonly error?: string
}

/** Run phases the Host reports. */
export type HostUpdatePhase =
  | 'starting'
  | 'preparing'
  | 'prepared'
  | 'applying'
  | 'success'
  | 'failed'
  | 'rolledback'
  | 'cancelled'

/** Terminal run outcomes. */
export type HostUpdateResult = 'success' | 'failed' | 'rolledback' | 'cancelled'

/** One update run record (`updateCheck/run`, `start`, `apply`). */
export interface HostUpdateRun {
  readonly runId?: string
  readonly target?: string
  readonly channel?: string
  readonly mode?: 'prepare' | 'apply' | 'one-shot'
  readonly rung?: 'two-phase' | 'one-shot'
  readonly phase?: HostUpdatePhase
  readonly step?: number
  readonly steps?: number
  readonly lastLine?: string
  readonly startedAt?: string
  readonly pid?: number | null
  readonly logPath?: string
  readonly result?: HostUpdateResult | null
  readonly launcher?: string
  readonly staged?: boolean
  readonly logTail?: readonly string[]
  readonly finishedAt?: string
  readonly reason?: string
  readonly recoverable?: boolean
  readonly observed?: boolean
}

/** One engine-cancel attempt (`updateCheck/cancel`). */
export interface HostUpdateCancelOutcome {
  readonly status?: 'cancelled' | 'refused' | 'noop' | 'failed'
  readonly message?: string
  readonly record?: HostUpdateRun | null
}

/** The update-check status. */
export async function readHostUpdateStatus(): Promise<HostUpdateStatus> {
  return await hostRpc<HostUpdateStatus>('updateCheck/status', {})
}

/** Run one check now (single-flight with the Host's own timer). */
export async function checkHostUpdate(): Promise<HostUpdateStatus> {
  return await hostRpc<HostUpdateStatus>('updateCheck/checkNow', {})
}

/** Record one release as skipped. */
export async function dismissHostUpdate(version: string): Promise<HostUpdateStatus> {
  return await hostRpc<HostUpdateStatus>('updateCheck/dismiss', { request: { version } })
}

/** The current run record, or null when none exists. */
export async function readHostUpdateRun(): Promise<HostUpdateRun | null> {
  const value = await hostRpc<HostUpdateRun | null>('updateCheck/run', {})
  return value ?? null
}

/** Prepare the available release (`dsh update --prepare`). */
export async function startHostUpdate(): Promise<HostUpdateRun> {
  return await hostRpc<HostUpdateRun>('updateCheck/start', {})
}

/** Apply the staged release (`dsh update --apply`). */
export async function applyHostUpdate(): Promise<HostUpdateRun> {
  return await hostRpc<HostUpdateRun>('updateCheck/apply', {})
}

/** Ask the engine to cancel the live run. */
export async function cancelHostUpdate(): Promise<HostUpdateCancelOutcome> {
  return await hostRpc<HostUpdateCancelOutcome>('updateCheck/cancel', {})
}

/** Clear stale run state and return the healed record. */
export async function clearStaleHostUpdate(): Promise<HostUpdateRun | null> {
  const value = await hostRpc<HostUpdateRun | null>('updateCheck/clearStale', {})
  return value ?? null
}

/** Whether a run phase means the engine is working right now. */
export function isHostUpdateExecuting(run: HostUpdateRun | null | undefined): boolean {
  const phase = run?.phase
  return phase === 'starting' || phase === 'preparing' || phase === 'applying'
}
