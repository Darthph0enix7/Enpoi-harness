/**
 * Wire types for remote device administration (`peer.admin.*`).
 *
 * These calls let an authenticated, full-control (`debug` exposure) paired
 * device read a target's build/update status and drive the target's own
 * two-phase updater and graceful restart path. Nothing here downloads or
 * installs anything itself: every action delegates to the target's mounted
 * `updateCheck` service / restart command, so the existing lock, staged
 * record, rollback, and health-check semantics stay the single source of
 * truth.
 *
 * @module @deepseek-ai/dsh-api-peer/admin/types
 */

/** The three update actions a caller may request on a target. */
export type PeerAdminUpdateAction = 'check' | 'prepare' | 'apply'

/** Update posture the target reports for its own install. */
export interface PeerAdminUpdateState {
  /** `unavailable` when the host has no update service mounted. */
  readonly service: 'ready' | 'unavailable'
  /** Check state from the update service (`unknown` before the first check). */
  readonly state: string
  readonly currentVersion: string
  readonly channel: string
  readonly latestVersion?: string
  /** True when a complete update tree is staged and ready to apply. */
  readonly prepared: boolean
  readonly preparedVersion?: string
  /** Current run phase when a run record exists (`preparing`, `applying`, `prepared`, terminal...). */
  readonly phase?: string
  readonly runId?: string
  readonly runTarget?: string
  readonly result?: string
  readonly error?: string
  readonly checkedAt?: string
}

/** OS facts reported by `peer.admin.info`. */
export interface PeerAdminOsInfo {
  readonly platform: string
  readonly type: string
  readonly release: string
  readonly version: string
  readonly arch: string
  readonly hostname: string
}

/** `peer.admin.info` value: everything the dashboard shows for one device. */
export interface PeerAdminInfoValue {
  readonly ok: true
  /** Device name bound to the authenticated pairing alias. */
  readonly device: string
  readonly alias: string
  readonly version: string
  readonly channel: string
  readonly commit: string
  readonly os: PeerAdminOsInfo
  /** Seconds since the harness process started. */
  readonly uptimeSec: number
  /** Epoch milliseconds of the current harness process start (last restart). */
  readonly lastRestartAt: number
  /** Light-sleep posture of the target (`unknown` when the power plugin is absent). */
  readonly sleepMode: 'awake' | 'sleeping' | 'unknown'
  readonly update: PeerAdminUpdateState
}

/** One update run as `peer.admin.update` reports it. */
export interface PeerAdminUpdateRun {
  readonly runId: string
  readonly target: string
  readonly channel: string
  readonly mode: string
  readonly phase: string
  readonly step: number
  readonly steps: number
  readonly staged: boolean
  readonly result: string | null
  readonly reason?: string
  readonly lastLine?: string
}

/** `peer.admin.update` value. `apply`/`prepare` return as soon as the run is scheduled. */
export interface PeerAdminUpdateValue {
  readonly ok: true
  readonly action: PeerAdminUpdateAction
  readonly accepted: boolean
  readonly note?: string
  readonly state: PeerAdminUpdateState
  readonly run?: PeerAdminUpdateRun
}

/** `peer.admin.restart` value: the schedule outcome, never proof of teardown. */
export interface PeerAdminRestartValue {
  readonly ok: true
  readonly scheduled: boolean
  readonly mode: 'after-turn'
  readonly waitAll: boolean
  readonly note: string
  readonly deadlineAt?: number
}

/** Optional request for the admin methods (alias hint for bearer disambiguation). */
export interface PeerAdminInfoRequest {
  readonly alias?: string
}

/** Request for `peer.admin.update`. */
export interface PeerAdminUpdateRequest {
  readonly alias?: string
  readonly action: PeerAdminUpdateAction
  /** Set only after the owner explicitly said yes to this exact action; recorded in the target audit entry. */
  readonly userConfirmed?: boolean
}

/** Request for `peer.admin.restart`. */
export interface PeerAdminRestartRequest {
  readonly alias?: string
  /** Bound on the whole-service idle drain before the restart falls back to the marked scope; seconds. */
  readonly maxWaitSec?: number
  /** Free-form operator reason recorded in the restart marker. */
  readonly reason?: string
  /** Set only after the owner explicitly said yes to this exact action; recorded in the target audit entry. */
  readonly userConfirmed?: boolean
}

/** Structural view of the local update service `peer.admin` delegates to. */
export interface PeerAdminUpdateService {
  status(): unknown
  checkNow(): Promise<unknown>
  start(): Promise<unknown>
  apply(): unknown
  run(): unknown
}

/** One device row the owner dashboard reports. */
export interface PeerAdminDeviceRow {
  /** Stable key the UI actions address (`'self'` for this device, otherwise the pairing alias). */
  readonly key: string
  readonly alias: string
  readonly device: string
  readonly self: boolean
  readonly endpoint?: string
  readonly online: boolean
  readonly lastError?: string
  /** Latest admin info; absent when the device did not answer or predates this surface. */
  readonly info?: PeerAdminInfoValue
  readonly error?: { readonly code: string; readonly message: string; readonly hint?: string }
}

/** `peerAdmin.status` value: every paired device plus this device. */
export interface PeerAdminDashboardValue {
  readonly self: PeerAdminDeviceRow
  readonly devices: readonly PeerAdminDeviceRow[]
  readonly checkedAt: number
}

/** `peerAdmin.info` request. */
export interface PeerAdminDeviceRequest {
  /** `'self'` or a pairing alias / key from {@link PeerAdminDashboardValue}. */
  readonly device: string
}

/** `peerAdmin.update` request. */
export interface PeerAdminDeviceUpdateRequest {
  readonly device: string
  readonly action: PeerAdminUpdateAction
}

/** `peerAdmin.restart` request. */
export interface PeerAdminDeviceRestartRequest {
  readonly device: string
  readonly maxWaitSec?: number
  readonly reason?: string
}

/** `peerAdmin.update` value: local and remote actions share this envelope. */
export interface PeerAdminDeviceUpdateValue {
  readonly ok: boolean
  readonly device: string
  readonly self: boolean
  readonly action: PeerAdminUpdateAction
  readonly accepted: boolean
  readonly note?: string
  readonly state?: PeerAdminUpdateState
  readonly run?: PeerAdminUpdateRun
  readonly error?: { readonly code: string; readonly message: string; readonly hint?: string }
}

/** `peerAdmin.restart` value: local and remote actions share this envelope. */
export interface PeerAdminDeviceRestartValue {
  readonly ok: boolean
  readonly device: string
  readonly self: boolean
  readonly scheduled: boolean
  readonly note: string
  readonly deadlineAt?: number
  readonly error?: { readonly code: string; readonly message: string; readonly hint?: string }
}
