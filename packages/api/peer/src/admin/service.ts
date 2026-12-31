/**
 * Remote device administration host surface (`peer.admin.*`).
 *
 * Three calls ride the same pairing store and credential context the session
 * and exec APIs use, and every one requires the pairing's full-control
 * (`debug`) exposure — the same gate the debug surface uses:
 *
 * - `info`: build identity, OS, uptime/last restart, light-sleep mode, and the
 *   target's own update posture (check state, available/prepared version, run
 *   phase).
 * - `update`: `check` (re-read the release catalog), `prepare` (download and
 *   stage with the target's two-phase `dsh update --prepare`), or `apply`
 *   (switch, restart, self-check, rollback — the target's own updater owns
 *   every step). `prepare`/`apply` return as soon as the run is scheduled; the
 *   caller polls `info` to observe reconnection.
 * - `restart`: schedule the existing graceful after-turn restart (every live
 *   turn drains first), never a raw process kill.
 *
 * Every attempt appends one line to the bounded audit log on the target, so an
 * operator can see which paired device asked for what.
 *
 * @module @deepseek-ai/dsh-api-peer/admin/service
 */

import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { arch, hostname, platform, release, type, version } from 'node:os'
import { dirname, join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { Remote, RemoteError, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import { dshHomePath, installStatePath } from '@deepseek-ai/dsh-home-paths'
import { HARNESS_VERSION } from '../version.ts'
import type { PeerPairingsStore } from '../pairings.ts'
import { authenticateExecCaller } from '../remote-exec/auth.ts'
import { ExecAuditLog, DEFAULT_EXEC_AUDIT_PATH, type ExecAuditEntry } from '../remote-exec/audit.ts'
import type {
  PeerAdminInfoRequest,
  PeerAdminInfoValue,
  PeerAdminRestartRequest,
  PeerAdminRestartValue,
  PeerAdminUpdateRequest,
  PeerAdminUpdateRun,
  PeerAdminUpdateService,
  PeerAdminUpdateState,
  PeerAdminUpdateValue,
} from './types.ts'

/** Dependency seams for {@link PeerAdminService}. */
export interface PeerAdminServiceDeps {
  /** The serving host's pairing store (shared with the session API). */
  readonly pairings: PeerPairingsStore
  /** Harness home holding `harness/install-state.json` and `state/`; defaults to `$DSH_HOME`. */
  readonly home?: string
  /** Update service lookup; defaults to the mounted `updateCheck` service. */
  readonly update?: () => PeerAdminUpdateService | undefined
  /** Restart scheduler; defaults to writing the existing after-turn restart marker. */
  readonly restart?: (request: { readonly maxWaitSec?: number; readonly reason?: string; readonly caller: string }) => {
    readonly deadlineAt: number
    readonly unit: string
    readonly profile: string
  }
  /** Light-sleep state lookup; defaults to the mounted `power` service. */
  readonly sleepMode?: () => 'awake' | 'sleeping' | 'unknown'
  /** Audit log; defaults under `$DSH_HOME/connections`. */
  readonly audit?: ExecAuditLog
  /** Clock seam for tests. */
  readonly now?: () => number
  /** Uptime seam in seconds for tests. */
  readonly uptimeSec?: () => number
}

/** Default bound on the whole-service idle drain, matching the restart tool. */
const DEFAULT_RESTART_MAX_WAIT_SEC = 600
/** Default unit when the install state records none. */
const DEFAULT_UNIT = 'dsh-web.service'
/** Default profile whose watcher owns the restart marker. */
const DEFAULT_PROFILE = 'web'
/** Restart-marker schema version (`apps/cli/src/restart-after-turn.ts`). */
const RESTART_MARKER_VERSION = 1
/** Marker session scope for a whole-service restart. */
const SERVICE_SCOPE_SESSION = 'service'

/** Typed access to an optional Cordis service without importing its module. */
function contextService<T>(ctx: Context, key: string): T | undefined {
  const get = (ctx as unknown as { get?: (name: string) => unknown }).get
  if (typeof get !== 'function') return undefined
  const value = get.call(ctx, key)
  return value === undefined ? undefined : value as T
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** Read one non-empty string field from a JSON document, or undefined. */
function readJsonField(path: string, key: string): string | undefined {
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'))
    if (typeof parsed !== 'object' || parsed === null) return undefined
    const value = (parsed as Record<string, unknown>)[key]
    return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined
  } catch {
    return undefined
  }
}

/** Narrow one unknown update-service status snapshot without trusting its shape. */
function readStatus(raw: unknown): {
  readonly state: string
  readonly currentVersion: string
  readonly channel: string
  readonly latestVersion?: string
  readonly checkedAt?: string
  readonly error?: string
} {
  const record = typeof raw === 'object' && raw !== null ? raw as Record<string, unknown> : {}
  const current = typeof record.current === 'object' && record.current !== null
    ? record.current as Record<string, unknown>
    : {}
  const latest = typeof record.latest === 'object' && record.latest !== null
    ? record.latest as Record<string, unknown>
    : undefined
  const state = typeof record.state === 'string' ? record.state : 'unknown'
  const latestVersion = typeof latest?.version === 'string' ? latest.version : undefined
  const checkedAt = typeof record.checkedAt === 'string' ? record.checkedAt : undefined
  const error = typeof record.error === 'string' ? record.error : undefined
  return {
    state,
    currentVersion: typeof current.version === 'string' ? current.version : '',
    channel: typeof current.channel === 'string' ? current.channel : 'stable',
    ...(latestVersion === undefined ? {} : { latestVersion }),
    ...(checkedAt === undefined ? {} : { checkedAt }),
    ...(error === undefined ? {} : { error }),
  }
}

/** Narrow one unknown run record; undefined when absent. */
function readRun(raw: unknown): PeerAdminUpdateRun | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined
  const record = raw as Record<string, unknown>
  if (typeof record.runId !== 'string' || typeof record.phase !== 'string') return undefined
  const result = typeof record.result === 'string' ? record.result : null
  const target = typeof record.target === 'string' ? record.target : ''
  const channel = typeof record.channel === 'string' ? record.channel : 'stable'
  const mode = typeof record.mode === 'string' ? record.mode : 'prepare'
  const step = typeof record.step === 'number' && Number.isFinite(record.step) ? record.step : 0
  const steps = typeof record.steps === 'number' && Number.isFinite(record.steps) ? record.steps : 0
  const staged = record.staged === true
  const reason = typeof record.reason === 'string' ? record.reason : undefined
  const lastLine = typeof record.lastLine === 'string' ? record.lastLine : undefined
  return {
    runId: record.runId,
    target,
    channel,
    mode,
    phase: record.phase,
    step,
    steps,
    staged,
    result,
    ...(reason === undefined ? {} : { reason }),
    ...(lastLine === undefined ? {} : { lastLine }),
  }
}

/** Assemble the update posture from the status snapshot plus the current run. */
function updateStateOf(statusRaw: unknown, run: PeerAdminUpdateRun | undefined): PeerAdminUpdateState {
  const status = readStatus(statusRaw)
  const prepared = run !== undefined && run.result === null && run.staged === true && run.phase === 'prepared'
  return {
    service: 'ready',
    state: status.state,
    currentVersion: status.currentVersion,
    channel: status.channel,
    ...(status.latestVersion === undefined ? {} : { latestVersion: status.latestVersion }),
    prepared,
    ...(prepared ? { preparedVersion: run.target } : {}),
    ...(run === undefined ? {} : { phase: run.phase, runId: run.runId, runTarget: run.target }),
    ...(run?.result === undefined || run.result === null ? {} : { result: run.result }),
    ...(status.error === undefined ? {} : { error: status.error }),
    ...(status.checkedAt === undefined ? {} : { checkedAt: status.checkedAt }),
  }
}

const UNAVAILABLE_UPDATE: PeerAdminUpdateState = {
  service: 'unavailable',
  state: 'unavailable',
  currentVersion: '',
  channel: 'stable',
  prepared: false,
}

/** Local facts reported by {@link readLocalDeviceInfo}. */
export interface LocalDeviceFacts {
  readonly version: string
  readonly channel: string
  readonly commit: string
  readonly os: PeerAdminInfoValue['os']
  readonly uptimeSec: number
  readonly lastRestartAt: number
  readonly sleepMode: 'awake' | 'sleeping' | 'unknown'
  readonly update: PeerAdminUpdateState
}

/** Optional seams for {@link readLocalDeviceInfo}. */
export interface LocalDeviceInfoOptions {
  readonly home?: string
  readonly update?: PeerAdminUpdateService | undefined
  readonly sleepMode?: 'awake' | 'sleeping' | 'unknown'
  readonly now?: () => number
  readonly uptimeSec?: () => number
}

/**
 * Read this process's own device facts (version, channel, commit, OS, uptime,
 * last restart, sleep mode, update posture) without any pairing context. Shared
 * by `peer.admin.info` and the caller-side `self` device tools.
 * @param options - home and service seams; defaults to the running host.
 * @returns the local facts and update posture.
 */
export function readLocalDeviceInfo(options: LocalDeviceInfoOptions = {}): LocalDeviceFacts {
  const home = options.home ?? dshHomePath()
  const identityPath = installStatePath(home)
  const versionText = readJsonField(identityPath, 'version') ?? HARNESS_VERSION
  const channel = (readJsonField(identityPath, 'channel') ?? 'stable') === 'beta' ? 'beta' : 'stable'
  const commit = readJsonField(identityPath, 'commit') ?? ''
  const now = options.now ?? Date.now
  const uptimeSec = Math.max(0, Math.floor((options.uptimeSec ?? (() => process.uptime()))()))
  let update: PeerAdminUpdateState
  const service = options.update
  if (service === undefined) {
    update = { ...UNAVAILABLE_UPDATE, currentVersion: versionText, channel }
  } else {
    let statusRaw: unknown
    let runRaw: unknown
    try { statusRaw = service.status() } catch { statusRaw = undefined }
    try { runRaw = service.run() } catch { runRaw = undefined }
    update = updateStateOf(statusRaw, readRun(runRaw))
    if (update.currentVersion === '') update = { ...update, currentVersion: versionText }
  }
  return {
    version: versionText,
    channel,
    commit,
    os: {
      platform: platform(),
      type: type(),
      release: release(),
      version: version(),
      arch: arch(),
      hostname: hostname(),
    },
    uptimeSec,
    lastRestartAt: now() - uptimeSec * 1000,
    sleepMode: options.sleepMode ?? 'unknown',
    update,
  }
}

/** Detect the mounted power service's light-sleep state (`unknown` when absent). */
export function localSleepMode(ctx: Context): 'awake' | 'sleeping' | 'unknown' {
  const power = contextService<{ status?: () => { state?: unknown } }>(ctx, 'power')
  try {
    const state = power?.status?.().state
    return state === 'awake' || state === 'sleeping' ? state : 'unknown'
  } catch {
    return 'unknown'
  }
}

/** Detect the mounted update-check service on this host. */
export function localUpdateService(ctx: Context): PeerAdminUpdateService | undefined {
  return contextService<PeerAdminUpdateService>(ctx, 'updateCheck')
}

type AuthorizedPairing = ReturnType<typeof authenticateExecCaller>['pairing']

/**
 * Remote device administration service (wire namespace `peer.admin`).
 * @typert service peerAdminService
 */
export class PeerAdminService extends TypertRemoteService {
  private readonly deps: PeerAdminServiceDeps
  private readonly audit: ExecAuditLog
  private readonly now: () => number
  private readonly uptimeSec: () => number

  /**
   * @param ctx - owning context.
   * @param deps - pairing store plus optional seams.
   */
  constructor(ctx: Context, deps: PeerAdminServiceDeps) {
    super(ctx, 'peerAdminService', { namespace: 'peer.admin' })
    this.deps = deps
    this.audit = deps.audit ?? new ExecAuditLog(DEFAULT_EXEC_AUDIT_PATH)
    this.now = deps.now ?? Date.now
    this.uptimeSec = deps.uptimeSec ?? (() => process.uptime())
  }

  private home(): string {
    return this.deps.home ?? dshHomePath()
  }

  /**
   * Authenticate the caller through the pairing store and require the
   * full-control exposure (`debug`). A pair without it is refused with the
   * same structured code the debug surface uses.
   */
  private authorize(aliasHint: string | undefined): AuthorizedPairing {
    const { pairing } = authenticateExecCaller(this.deps.pairings, aliasHint)
    if (pairing.exposure !== 'debug') {
      throw new RemoteError('peer/forbidden', 'remote device administration requires full-control (debug) exposure for this pairing', {
        reason: 'exposure',
      })
    }
    return pairing
  }

  private auditAction(pairing: AuthorizedPairing, action: string, outcome: string, extra: Partial<ExecAuditEntry> = {}): void {
    this.audit.append({
      at: this.now(),
      kind: 'admin',
      caller: pairing.peer,
      alias: pairing.alias,
      outcome,
      action,
      ...extra,
    })
  }

  private updateService(): PeerAdminUpdateService | undefined {
    if (this.deps.update !== undefined) return this.deps.update()
    return contextService<PeerAdminUpdateService>(this.ctx, 'updateCheck')
  }

  private buildInfo(pairing: AuthorizedPairing): PeerAdminInfoValue {
    const update = this.deps.update !== undefined ? this.deps.update() : localUpdateService(this.ctx)
    const sleepMode = this.deps.sleepMode !== undefined ? this.deps.sleepMode() : localSleepMode(this.ctx)
    const facts = readLocalDeviceInfo({
      home: this.home(),
      ...(update === undefined ? {} : { update }),
      sleepMode,
      now: this.now,
      uptimeSec: this.uptimeSec,
    })
    return {
      ok: true,
      device: pairing.peer,
      alias: pairing.alias,
      version: facts.version,
      channel: facts.channel,
      commit: facts.commit,
      os: facts.os,
      uptimeSec: facts.uptimeSec,
      lastRestartAt: facts.lastRestartAt,
      sleepMode: facts.sleepMode,
      update: facts.update,
    }
  }

  /**
   * Read the target's build, OS, uptime, sleep mode, and update posture.
   * @param request - optional alias hint; the bearer token already selects the pairing.
   * @returns the device info.
   */
  @Remote('info')
  info(request?: PeerAdminInfoRequest): PeerAdminInfoValue {
    const pairing = this.authorize(request?.alias)
    this.auditAction(pairing, 'info', 'ok')
    return this.buildInfo(pairing)
  }

  /**
   * Drive the target's own update machinery.
   * @param request - action `check` | `prepare` | `apply` plus optional alias hint.
   * @returns the accepted action, the resulting update posture, and the run record.
   */
  @Remote('update')
  async update(request: PeerAdminUpdateRequest): Promise<PeerAdminUpdateValue> {
    const raw: unknown = request
    if (typeof raw !== 'object' || raw === null) {
      throw new RemoteError('gateway/bad-request', 'peer.admin.update requires a request object', {})
    }
    const action = (raw as { action?: unknown }).action
    if (action !== 'check' && action !== 'prepare' && action !== 'apply') {
      throw new RemoteError('gateway/bad-request', 'peer.admin.update action must be check, prepare, or apply', {})
    }
    const pairing = this.authorize((raw as { alias?: unknown }).alias as string | undefined)
    const userConfirmed = (raw as { userConfirmed?: unknown }).userConfirmed === true
    const service = this.updateService()
    if (service === undefined) {
      this.auditAction(pairing, `update:${action}`, 'refused', userConfirmed ? { userConfirmed: true } : {})
      throw new RemoteError('peer/unavailable', 'the target has no update service mounted (older build or headless host)', {
        reason: 'update-service-unavailable',
      })
    }
    try {
      let stateRaw: unknown
      let runRaw: unknown
      if (action === 'check') {
        stateRaw = await service.checkNow()
        runRaw = service.run()
      } else if (action === 'prepare') {
        runRaw = await service.start()
        stateRaw = service.status()
      } else {
        runRaw = service.apply()
        stateRaw = service.status()
      }
      const run = readRun(runRaw)
      const state = updateStateOf(stateRaw, run)
      this.auditAction(pairing, `update:${action}`, 'ok', userConfirmed ? { userConfirmed: true } : {})
      return {
        ok: true,
        action,
        accepted: action === 'check' ? true : run !== undefined,
        ...(action === 'check'
          ? { note: 'update check completed on the target' }
          : action === 'prepare'
            ? { note: 'update prepare scheduled on the target; poll info for the downloaded version' }
            : { note: 'update apply scheduled on the target; the device will restart and reconnect' }),
        state,
        ...(run === undefined ? {} : { run }),
      }
    } catch (error) {
      this.auditAction(pairing, `update:${action}`, 'failed', userConfirmed ? { userConfirmed: true } : {})
      if (error instanceof RemoteError) throw error
      throw new RemoteError('gateway/internal', `peer.admin.update ${action} failed on the target: ${errorText(error)}`, { action })
    }
  }

  /**
   * Schedule the target's graceful after-turn restart.
   * @param request - optional alias hint, idle-wait bound, and reason.
   * @returns the schedule outcome.
   */
  @Remote('restart')
  restart(request?: PeerAdminRestartRequest): PeerAdminRestartValue {
    const pairing = this.authorize(request?.alias)
    const rawWait = request?.maxWaitSec
    const maxWaitSec = typeof rawWait === 'number' && Number.isFinite(rawWait) && rawWait > 0
      ? Math.min(Math.floor(rawWait), 86_400)
      : DEFAULT_RESTART_MAX_WAIT_SEC
    const reason = typeof request?.reason === 'string' ? request.reason.slice(0, 200) : undefined
    const userConfirmed = request?.userConfirmed === true
    try {
      const outcome = this.deps.restart !== undefined
        ? this.deps.restart({ maxWaitSec, ...(reason === undefined ? {} : { reason }), caller: pairing.peer })
        : writeRestartMarker(this.home(), {
          maxWaitSec,
          ...(reason === undefined ? {} : { reason }),
          caller: pairing.peer,
        }, this.now)
      this.auditAction(pairing, 'restart', 'scheduled', userConfirmed ? { userConfirmed: true } : {})
      return {
        ok: true,
        scheduled: true,
        mode: 'after-turn',
        waitAll: true,
        note: `restart scheduled on ${pairing.peer} after live turns drain (unit ${outcome.unit}); the device restarts and reconnects`,
        deadlineAt: outcome.deadlineAt,
      }
    } catch (error) {
      this.auditAction(pairing, 'restart', 'failed', userConfirmed ? { userConfirmed: true } : {})
      throw new RemoteError('gateway/internal', `peer.admin.restart failed on the target: ${errorText(error)}`, {})
    }
  }
}

/**
 * Write the existing after-turn restart marker for a whole-service restart.
 * The profile's watcher consumes it once every live turn is idle (bounded by
 * `maxWaitSec`), then fires the unit restart — the same path the UI restart
 * action and `harness_restart` use.
 * @param home - harness home holding `state/` and `harness/install-state.json`.
 * @param options - wait bound, reason, and caller identity.
 * @param now - clock seam.
 * @returns the unit/profile and the marker deadline.
 */
/** Transient Windows rename failures retried by {@link renameAtomicWithWindowsRetry}. */
const WINDOWS_TRANSIENT_RENAME_ERRORS: ReadonlySet<string> = new Set(['EACCES', 'EBUSY', 'EPERM'])

/** Synchronous backoff used by the marker write retry. */
function sleepSync(ms: number): void {
  const shared = new Int32Array(new SharedArrayBuffer(4))
  Atomics.wait(shared, 0, 0, ms)
}

/**
 * Atomic rename with bounded retry for transient Windows interference
 * (`EACCES`/`EBUSY`/`EPERM`), matching `@deepseek-ai/dsh-atomic-write`'s
 * rename policy in a synchronous helper.
 * @param from - completed temporary file.
 * @param to - final marker path.
 * @param options - platform, rename, and sleep seams for tests.
 */
export function renameAtomicWithWindowsRetry(
  from: string,
  to: string,
  options: {
    readonly platform?: NodeJS.Platform
    readonly rename?: (source: string, destination: string) => void
    readonly sleep?: (ms: number) => void
  } = {},
): void {
  const platform = options.platform ?? process.platform
  const rename = options.rename ?? renameSync
  const sleep = options.sleep ?? sleepSync
  let delay = 20
  for (let attempt = 0;; attempt += 1) {
    try {
      rename(from, to)
      return
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null)?.code
      if (platform !== 'win32' || code === undefined
        || !WINDOWS_TRANSIENT_RENAME_ERRORS.has(code) || attempt >= 8) {
        throw error
      }
    }
    sleep(delay)
    delay = Math.min(delay * 2, 200)
  }
}

export function writeRestartMarker(
  home: string,
  options: { readonly maxWaitSec: number; readonly reason?: string; readonly caller: string },
  now: () => number = Date.now,
): { readonly deadlineAt: number; readonly unit: string; readonly profile: string } {
  const identityPath = installStatePath(home)
  const env = process.env
  const unit = readJsonField(identityPath, 'serviceUnit') ?? (env.DSH_RESTART_UNIT !== undefined && env.DSH_RESTART_UNIT !== '' ? env.DSH_RESTART_UNIT : DEFAULT_UNIT)
  const envProfile = env.DSH_PROFILE
  const profile = envProfile !== undefined && envProfile !== '' ? envProfile : DEFAULT_PROFILE
  const requestedAt = now()
  const deadlineAt = requestedAt + options.maxWaitSec * 1000
  const marker = {
    version: RESTART_MARKER_VERSION,
    sessionId: SERVICE_SCOPE_SESSION,
    unit,
    profile,
    requestedAt,
    deadline: deadlineAt,
    requestedBy: `peer.admin.restart (${options.caller})${options.reason === undefined ? '' : `: ${options.reason}`}`,
    waitAll: true,
  }
  const path = join(home, 'state', 'restart-after-turn.json')
  mkdirSync(dirname(path), { recursive: true })
  const temporary = `${path}.${String(process.pid)}.tmp`
  writeFileSync(temporary, `${JSON.stringify(marker, undefined, 2)}\n`)
  renameAtomicWithWindowsRetry(temporary, path)
  return { deadlineAt, unit, profile }
}
