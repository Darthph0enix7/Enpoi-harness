/**
 * Cross-platform update engine with the same safety model as install.sh:
 * exclusive update lock, run marker, staging + backup, `--prepare`/`--apply`,
 * `--cancel`, health-proof-gated switch with rollback, and retention
 * (`DSH_KEEP_VERSIONS`, `DSH_KEEP_FAILED`, `.cache` cleanup, backup pruning).
 */
import fsDefault from 'node:fs'
import path from 'node:path'
import { createEnv, userPathPlan } from './adapters/env.mjs'
import { acquireLock, defaultPidAlive, isOwnerAlive, releaseLock, updateLockPath } from './adapters/lock.mjs'
import { exists, mkdirp, renameWithRetry, rmWithRetry } from './adapters/fs.mjs'
import { ensureFirewallAccess } from './adapters/net.mjs'
import { resolveActiveTree, switchActive, writeActivePointer, updateCompatLink } from './pointer.mjs'
import { createProfileUndo, seedOrRefreshProfile } from './profile-seed.mjs'
import { emitShims, SUPERVISOR_LAUNCHER } from './shims.mjs'
import {
  clearStagedApply,
  clearUpdateCancel,
  clearUpdateRunMarker,
  envKeepFailed,
  envKeepVersions,
  isUpdateCancelRequested,
  readInstallState,
  readStagedApply,
  readStagedApplyBackup,
  requestUpdateCancel,
  writeInstallState,
  writeStagedApply,
  writeStagedApplyBackup,
  writeStagedApplyRollback,
  clearStagedApplyRollback,
  writeUpdateRunMarker,
  stagedApplyBackupPath,
} from './state.mjs'
import { normalizeContext } from './install.mjs'
import { resolveLatestReleaseTag, resolveReleaseSource } from './release-fetch.mjs'
import {
  createBackup,
  defaultHealthProof,
  readTreeVersion,
  restoreBackup,
  runCommandPlan,
  serviceFor,
  stageTree,
  timestampCompact,
  uniquePath,
  validateTree,
  waitForHttpAlive,
  writeStateRecord,
} from './core.mjs'
import {
  cleanupStaging,
  pruneBackups,
  pruneCache,
  pruneFailedVersions,
  pruneOldVersions,
} from './retention.mjs'

export function nowIso(now = Date.now()) {
  return new Date(now).toISOString()
}

function runMarkerFields(ctx, extra) {
  return {
    runId: `${String(Math.floor(ctx.now() / 1000))}-${String(ctx.pid)}`,
    pid: ctx.pid,
    step: 0,
    steps: 6,
    phase: 'running',
    startedAt: nowIso(ctx.now()),
    logPath: updateLogPath(ctx),
    version: '',
    target: '',
    ...extra,
  }
}

function updateLogPath(ctx) {
  return path.join(ctx.prefix, 'logs', 'install.log')
}

function appendUpdateLog(ctx, message) {
  try {
    const file = updateLogPath(ctx)
    mkdirp(path.dirname(file), { fs: ctx.fs })
    ctx.fs.appendFileSync(file, `[${nowIso(ctx.now())}] ${message}\n`)
  } catch { /* logging must never fail the update */ }
}

function setPhase(ctx, phase, extra = {}) {
  try {
    writeUpdateRunMarker(ctx.prefix, { phase, ...extra }, { fs: ctx.fs, now: ctx.now() })
  } catch { /* the marker is diagnostic */ }
  appendUpdateLog(ctx, `phase=${phase}${typeof extra.version === 'string' ? ` version=${extra.version}` : ''}${typeof extra.step === 'number' ? ` step=${String(extra.step)}` : ''}`)
}

function acquireUpdateLock(ctx, options) {
  const lockPath = updateLockPath(ctx.prefix)
  const lock = acquireLock(lockPath, {
    fs: ctx.fs,
    pid: ctx.pid,
    host: ctx.hostname,
    now: ctx.now(),
    isPidAlive: ctx.isPidAlive,
    staleMs: options.staleMs,
  })
  return { lockPath, lock }
}

/** Default follow poll cadence (ms). */
export const FOLLOW_POLL_MS = 500
/** Default follow deadline (ms) before returning a busy timeout. */
export const FOLLOW_TIMEOUT_MS = 30 * 60 * 1000

/** Marker phases that name a finished run (the lock release confirms it). */
const TERMINAL_MARKER_PHASES = new Set(['done', 'succeeded', 'prepared', 'failed', 'rolledback', 'cancelled'])

function readUpdateMarker(ctx) {
  try {
    const raw = ctx.fs.readFileSync(path.join(ctx.prefix, 'harness', '.update-run.json'), 'utf8')
    const parsed = JSON.parse(raw)
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : undefined
  } catch {
    return undefined
  }
}

function readUpdateLockFile(ctx, lockPath) {
  try {
    const parsed = JSON.parse(ctx.fs.readFileSync(lockPath, 'utf8'))
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : undefined
  } catch {
    return undefined
  }
}

function sameLockOwner(current, holder) {
  if (current === undefined || holder === undefined || holder === null) return false
  if (typeof holder.nonce === 'string' && typeof current.nonce === 'string') return current.nonce === holder.nonce
  return typeof current.pid === 'number' && current.pid === holder.pid
}

function defaultFollowSleep(ms) {
  return new Promise((resolve) => { setTimeout(resolve, ms) })
}

/**
 * Tail a live update another terminal/run already owns instead of failing
 * busy. Polls the run marker (`.update-run.json`) and the cross-platform lock
 * (`harness/.update.lock`) until the run ends, emitting one progress line per
 * phase/step change, then returns the attached outcome. Multiple terminals all
 * subscribe to the single running update.
 */
export async function followActiveUpdate(ctx, options, lock, lockPath) {
  const pollMs = Number.isFinite(options.pollMs) && options.pollMs > 0 ? options.pollMs : FOLLOW_POLL_MS
  const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs >= 0 ? options.timeoutMs : FOLLOW_TIMEOUT_MS
  const sleep = typeof options.sleep === 'function' ? options.sleep : defaultFollowSleep
  const holder = lock.holder
  const holderPid = typeof holder?.pid === 'number' ? holder.pid : undefined
  const isPidAlive = ctx.isPidAlive ?? defaultPidAlive
  const lockAlive = (owner) => isOwnerAlive(owner, {
    host: ctx.hostname,
    now: ctx.now(),
    isPidAlive,
    ...(options.staleMs === undefined ? {} : { staleMs: options.staleMs }),
  })
  let lastKey = ''
  let elapsed = 0
  let phase
  let marker
  for (;;) {
    marker = readUpdateMarker(ctx)
    // Ignore a stale marker from an earlier run: the holder's own process
    // stamps the marker with its pid before doing any work.
    if (marker !== undefined && holderPid !== undefined && typeof marker.pid === 'number' && marker.pid !== holderPid) {
      marker = undefined
    }
    phase = marker !== undefined && typeof marker.phase === 'string' ? marker.phase : undefined
    const step = marker !== undefined && typeof marker.step === 'number' ? marker.step : undefined
    const steps = marker !== undefined && typeof marker.steps === 'number' && marker.steps > 0 ? marker.steps : undefined
    const version = marker !== undefined && typeof marker.version === 'string' && marker.version !== ''
      ? marker.version
      : marker !== undefined && typeof marker.target === 'string' && marker.target !== ''
        ? marker.target
        : undefined
    if (phase !== undefined) {
      const key = `${phase}\u0000${String(step ?? '')}`
      if (key !== lastKey) {
        lastKey = key
        const stepText = step !== undefined && step > 0 ? ` step ${String(step)}${steps === undefined ? '' : `/${String(steps)}`}` : ''
        ctx.log(`dsh update: ${phase}${stepText}${version === undefined ? '' : ` (${version})`}`)
      }
    }
    const currentOwner = readUpdateLockFile(ctx, lockPath)
    const stillHeld = sameLockOwner(currentOwner, holder) && lockAlive(currentOwner ?? holder)
    if (phase !== undefined && TERMINAL_MARKER_PHASES.has(phase)) {
      return attachedOutcome(phase, version, holder)
    }
    if (!stillHeld) {
      // The lock released; the marker's last phase is the outcome when it is
      // terminal, otherwise the run ended without reporting one.
      if (phase !== undefined && TERMINAL_MARKER_PHASES.has(phase)) return attachedOutcome(phase, version, holder)
      return {
        ok: false,
        attached: true,
        ...(phase === undefined ? {} : { phase }),
        holder,
        error: `update: the running update exited without reporting a result${phase === undefined ? '' : ` (phase ${phase})`}`,
      }
    }
    if (elapsed >= timeoutMs) {
      return {
        ok: false,
        busy: true,
        attached: true,
        timeout: true,
        ...(phase === undefined ? {} : { phase }),
        holder,
        error: `update: another update is still running after ${String(elapsed)}ms`,
      }
    }
    await sleep(pollMs)
    elapsed += pollMs
  }
}

function attachedOutcome(phase, version, holder) {
  const base = {
    attached: true,
    phase,
    holder,
    ...(version === undefined ? {} : { version, target: version }),
  }
  if (phase === 'done' || phase === 'succeeded') return { ok: true, ...base }
  if (phase === 'prepared') return { ok: true, prepared: true, ...base }
  if (phase === 'cancelled') return { ok: false, cancelled: true, ...base, error: 'update: the running update was cancelled' }
  if (phase === 'rolledback') return { ok: false, rolledBack: true, ...base, error: 'update: the running update rolled back' }
  return { ok: false, ...base, error: `update: the running update ${phase}` }
}

/** `dsh update --check`: compare the installed version with the latest known release. */
export async function checkUpdate(ctx, options = {}) {
  ctx = normalizeContext(ctx)
  const state = readInstallState(ctx.prefix, { fs: ctx.fs })
  const current = typeof state?.version === 'string' ? state.version : null
  let latest = options.latestVersion ?? options.latest ?? null
  let releaseTag = null
  let warning
  if (latest === null && options.fetchLatest === true) {
    const resolved = await resolveLatestReleaseTag({
      env: ctx.env,
      fetchImpl: options.fetchImpl ?? ctx.fetchImpl,
    })
    if (resolved.ok) {
      releaseTag = resolved.tag
      latest = resolved.tag.startsWith('v') ? resolved.tag.slice(1) : resolved.tag
    } else {
      warning = resolved.error
    }
  }
  return {
    ok: true,
    current,
    latest: latest ?? current,
    available: Boolean(latest && current !== null && current !== latest),
    ...(releaseTag === null ? {} : { releaseTag }),
    ...(warning === undefined ? {} : { warning }),
  }
}

/** `dsh update --cancel`: request cancellation of a live run (or report none). */
export function cancelUpdate(ctx, options = {}) {
  ctx = normalizeContext(ctx)
  const marker = (() => {
    try { return JSON.parse(ctx.fs.readFileSync(path.join(ctx.prefix, 'harness', '.update-run.json'), 'utf8')) } catch { return undefined }
  })()
  const alive = typeof marker?.pid === 'number' && (options.isPidAlive ?? ctx.isPidAlive ?? ((pid) => { try { process.kill(pid, 0); return true } catch { return false } }))(marker.pid)
  if (marker !== undefined && alive && marker.pid !== ctx.pid) {
    const payload = requestUpdateCancel(ctx.prefix, { fs: ctx.fs, pid: ctx.pid, now: ctx.now() })
    return { ok: true, requested: true, cancelled: false, pid: marker.pid, request: payload }
  }
  clearUpdateCancel(ctx.prefix, { fs: ctx.fs })
  return { ok: true, requested: false, cancelled: false, reason: marker === undefined ? 'no running update' : 'the recorded run is no longer alive' }
}

/**
 * Stage the new tree and write `.staged-apply.json` + `.staged-apply-backup.json`.
 * Runs under the caller's lock. Does not switch the pointer.
 */
async function produceStaged(ctx, options) {
  const fsImpl = ctx.fs
  const state = readInstallState(ctx.prefix, { fs: fsImpl })
  if (state === undefined) return { ok: false, error: 'update: no managed install (no install-state.json)' }
  const active = resolveActiveTree(ctx.prefix, { fs: fsImpl, platform: ctx.platform })
  const previousVersion = active?.version ?? (typeof state.version === 'string' ? state.version : undefined)
  if (previousVersion === undefined) return { ok: false, error: 'update: no active version could be resolved' }
  if (isUpdateCancelRequested(ctx.prefix, { fs: fsImpl })) {
    clearUpdateCancel(ctx.prefix, { fs: fsImpl })
    setPhase(ctx, 'cancelled')
    return { ok: false, cancelled: true, error: 'update cancelled before staging' }
  }
  let sourceTree = options.sourceTree ?? options.source
  let release
  if (!sourceTree) {
    release = await resolveReleaseSource(ctx, {
      ...options,
      fetchImpl: options.fetchImpl ?? ctx.fetchImpl,
      downloadImpl: options.downloadImpl ?? ctx.downloadImpl,
      releaseTag: options.releaseTag,
    })
    if (!release.ok) return { ok: false, error: release.error }
    sourceTree = release.sourceTree
  }
  const valid = validateTree(sourceTree, { fs: fsImpl, requireMarker: false })
  if (valid.ok === false) {
    release?.cleanup?.()
    return { ok: false, error: `update: source tree is incomplete (${Object.entries(valid.checks).filter(([, ok]) => !ok).map(([name]) => name).join(', ')})` }
  }
  const version = options.targetVersion ?? options.version ?? release?.version ?? readTreeVersion(sourceTree)
  if (typeof version !== 'string' || version === '' || version.includes('/') || version.includes('\\') || version.startsWith('.')) {
    release?.cleanup?.()
    return { ok: false, error: 'update: invalid target version' }
  }
  const channel = options.channel ?? state.channel ?? 'stable'
  const harness = path.join(ctx.prefix, 'harness')
  mkdirp(harness, { fs: fsImpl })
  setPhase(ctx, 'staging', { version, target: version, step: 1 })

  const stageName = `.staging-${version}`
  const stageDir = path.join(harness, stageName)
  try {
    fsImpl.writeFileSync(`${stageDir}.owner`, `${JSON.stringify({ pid: ctx.pid, host: ctx.hostname, version, startedAt: nowIso(ctx.now()) })}\n`)
  } catch { /* advisory */ }
  let staged
  try {
    staged = stageTree(sourceTree, stageDir, { fs: fsImpl, now: ctx.now() })
  } finally {
    release?.cleanup?.()
  }
  if (!staged.ok) return { ok: false, error: `update: ${staged.error}` }

  setPhase(ctx, 'backup', { version, target: version, step: 2 })
  const backupRecord = createBackup(ctx, {
    version,
    treeDirName: version,
    now: ctx.now(),
    stamp: timestampCompact(ctx.now()),
  })
  writeStagedApplyBackup(ctx.prefix, backupRecord, { fs: fsImpl, now: ctx.now() })
  const record = writeStagedApply(ctx.prefix, {
    version,
    treeDirName: version,
    channel,
    releaseCommit: options.commit ?? state.commit ?? null,
    prebuilt: options.prebuilt !== false,
  }, { fs: fsImpl, now: ctx.now() })
  setPhase(ctx, 'staged', { version, target: version, step: 3 })
  return {
    ok: true,
    version,
    previousVersion,
    channel,
    record,
    backupRecord,
    stageDir,
    stageName,
  }
}

/**
 * Apply a prepared staged update. Switches only after staging, stops the
 * service, then proves health; on a failed proof the pointer, state, backup
 * and service are rolled back and the failed tree is retained per
 * `DSH_KEEP_FAILED` (default 0 -> removed).
 */
export async function applyStagedUpdate(ctx, options = {}) {
  ctx = normalizeContext(ctx)
  const fsImpl = ctx.fs
  const lockPath = updateLockPath(ctx.prefix)
  let lock
  if (options.lockOwned !== true) {
    const acquired = acquireLock(lockPath, {
      fs: fsImpl,
      pid: ctx.pid,
      host: ctx.hostname,
      now: ctx.now(),
      isPidAlive: ctx.isPidAlive,
      staleMs: options.staleMs,
    })
    if (!acquired.ok) return { ok: false, busy: true, holder: acquired.holder, error: 'update: another update/clean holds the lock' }
    lock = acquired
  }
  const release = () => { if (lock?.ok) releaseLock(lockPath, lock.owner, { fs: fsImpl }) }

  try {
    const record = options.record ?? readStagedApply(ctx.prefix, { fs: fsImpl })
    if (record === undefined || typeof record.version !== 'string' || typeof record.treeDirName !== 'string') {
      return { ok: false, error: 'update --apply: no prepared update (.staged-apply.json absent)' }
    }
    const version = record.version
    const treeDirName = record.treeDirName
    const harness = path.join(ctx.prefix, 'harness')
    const stageDir = path.join(harness, `.staging-${treeDirName}`)
    const stagedValid = validateTree(stageDir, { fs: fsImpl })
    if (!stagedValid.ok) {
      return { ok: false, error: `update --apply: staged tree ${stageDir} is incomplete (${JSON.stringify(stagedValid.checks)})` }
    }
    if (isUpdateCancelRequested(ctx.prefix, { fs: fsImpl })) {
      clearUpdateCancel(ctx.prefix, { fs: fsImpl })
      setPhase(ctx, 'cancelled', { version, target: version })
      return { ok: false, cancelled: true, error: 'update cancelled before the switch' }
    }
    const state = readInstallState(ctx.prefix, { fs: fsImpl })
    if (state === undefined) return { ok: false, error: 'update --apply: no install-state.json' }
    const backupRecord = options.backupRecord ?? readStagedApplyBackup(ctx.prefix, { fs: fsImpl })
    const previous = resolveActiveTree(ctx.prefix, { fs: fsImpl, platform: ctx.platform })
    const previousVersion = previous?.version ?? (typeof state.version === 'string' ? state.version : undefined)
    const previousStateRaw = (() => { try { return JSON.parse(fsImpl.readFileSync(path.join(harness, 'install-state.json'), 'utf8')) } catch { return undefined } })()
    const keepVersions = options.keepVersions ?? envKeepVersions(ctx.env)
    const keepFailed = options.keepFailed ?? envKeepFailed(ctx.env)
    const port = Number.isInteger(state.webPort) ? state.webPort : 3080
    const adapter = serviceFor(ctx, { supervisorScript: path.join(ctx.binDir, SUPERVISOR_LAUNCHER), port })
    const warnings = []
    if (adapter.supported && typeof adapter.ensureTaskSettings === 'function') {
      try {
        const refreshed = adapter.ensureTaskSettings()
        if (refreshed?.ok === false) {
          const message = `service task settings refresh failed: ${refreshed.error ?? 'unknown error'}`
          warnings.push(message)
          ctx.log(message)
          appendUpdateLog(ctx, message)
        }
      } catch (error) {
        const message = `service task settings refresh failed: ${error instanceof Error ? error.message : String(error)}`
        warnings.push(message)
        ctx.log(message)
        appendUpdateLog(ctx, message)
      }
    }
    const statusBefore = adapter.supported && typeof adapter.status === 'function'
      ? (() => { try { return adapter.status() } catch { return undefined } })()
      : undefined
    const wasRunning = statusBefore?.running === true
    const startService = () => {
      try {
        if (typeof adapter.restart === 'function') return adapter.restart()
        if (typeof adapter.start === 'function') return adapter.start()
        return { ok: false, error: 'service adapter has no start/restart' }
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : String(error) }
      }
    }

    setPhase(ctx, 'switching', { version, target: version, step: 4 })

    // Stop the old service before any tree rename (Windows open-file locks).
    if (adapter.supported && typeof adapter.stop === 'function') {
      try { adapter.stop() } catch { /* best effort before the switch */ }
    }

    const targetDir = path.join(harness, treeDirName)
    const displaced = []
    try {
      if (exists(targetDir, { fs: fsImpl })) {
        const aside = uniquePath(path.join(harness, `${treeDirName}.replaced-${timestampCompact(ctx.now())}`))
        renameWithRetry(targetDir, aside, { fs: fsImpl, ...(ctx.retry ?? {}) })
        displaced.push(aside)
      }
      renameWithRetry(stageDir, targetDir, { fs: fsImpl, ...(ctx.retry ?? {}) })
    } catch (error) {
      // The old service was stopped above; bring it back before reporting.
      if (wasRunning) {
        try { startService() } catch { /* reported below */ }
      }
      return { ok: false, error: `update: could not move the staged tree into place: ${error instanceof Error ? error.message : String(error)}` }
    }
    try { fsImpl.rmSync(`${stageDir}.owner`, { force: true }) } catch { /* best effort */ }
    for (const aside of displaced) {
      try { rmWithRetry(aside, { fs: fsImpl, ...(ctx.retry ?? {}) }) } catch { /* pruned later */ }
    }

    const switched = switchActive(ctx.prefix, { version, dir: treeDirName }, {
      fs: fsImpl,
      platform: ctx.platform,
      now: ctx.now(),
      previousVersion,
      skipCompatLink: options.skipCompatLink === true,
    })
    emitShims(ctx.binDir, ctx.prefix, { fs: fsImpl, pid: ctx.pid, node: ctx.node })
    if (ctx.platform === 'win32' && options.updatePath !== false && options.noPath !== true) {
      runCommandPlan(ctx, userPathPlan('add', ctx.binDir, { platform: ctx.platform }))
    }
    if (state.serviceInstall === true) {
      const firewall = ensureFirewallAccess({
        platform: ctx.platform,
        prefix: ctx.prefix,
        node: ctx.node,
        port,
        run: plan => runCommandPlan(ctx, plan),
      })
      if (firewall.message !== undefined) warnings.push(firewall.message)
    }
    writeStateRecord(ctx, {
      version,
      harnessDir: treeDirName,
      commit: typeof record.releaseCommit === 'string' ? record.releaseCommit : '',
      channel: record.channel ?? state.channel ?? 'stable',
      ref: record.channel ?? state.channel ?? 'stable',
      prebuilt: record.prebuilt !== false,
      platform: ctx.platform,
      arch: ctx.arch,
    })
    const profileUndo = createProfileUndo(uniquePath(path.join(harness, `.profile-undo-${timestampCompact(ctx.now())}`)), { fs: fsImpl })
    const profileSeed = seedOrRefreshProfile({
      undo: profileUndo,
      shippedDir: path.join(targetDir, 'profile', 'web'),
      dshHome: ctx.dshHome,
      fs: fsImpl,
      log: (message) => ctx.log(`profile seed: ${message}`),
      warn: (message) => ctx.log(`profile seed: ${message}`),
      now: ctx.now(),
      pid: ctx.pid,
      skip: options.skipProfileSeed === true,
    })

    setPhase(ctx, 'verifying', { version, target: version, step: 5 })
    const serviceHealthUrl = options.healthUrl ?? `http://127.0.0.1:${String(port)}/health`
    const serviceHealthTimeoutMs = options.healthTimeoutMs ?? 120_000
    const proveServiceAlive = async () => {
      if (typeof options.serviceHealthProof === 'function') {
        return Boolean(await options.serviceHealthProof(serviceHealthUrl, { timeoutMs: serviceHealthTimeoutMs }))
      }
      return waitForHttpAlive(serviceHealthUrl, {
        timeoutMs: serviceHealthTimeoutMs,
        pollMs: options.serviceHealthPollMs ?? 1000,
        fetchImpl: options.fetchImpl ?? ctx.fetchImpl,
      })
    }
    const structural = await defaultHealthProof(ctx, {
      healthUrl: wasRunning ? undefined : options.healthUrl,
      healthProof: typeof options.healthProof === 'function' ? options.healthProof : undefined,
      timeoutMs: options.healthTimeoutMs,
      fetchImpl: options.fetchImpl,
    })
    let serviceResult
    if (wasRunning) {
      const started = startService()
      const startOk = started?.ok !== false
      const alive = startOk ? await proveServiceAlive() : false
      serviceResult = {
        wasRunning,
        started: startOk,
        alive,
        url: serviceHealthUrl,
        ...(startOk ? {} : { error: started?.error ?? 'service start failed' }),
      }
      appendUpdateLog(ctx, startOk
        ? `service health ${alive ? 'PASS' : 'FAIL'}: ${serviceHealthUrl}`
        : `service start failed: ${String(serviceResult.error)}`)
    } else {
      serviceResult = { wasRunning, started: false, alive: false }
    }
    const serviceOk = !wasRunning || (serviceResult.started === true && serviceResult.alive === true)
    const health = {
      ok: structural.ok && serviceOk,
      checks: {
        ...structural.checks,
        ...(wasRunning ? { serviceStarted: serviceResult.started, serviceAlive: serviceResult.alive } : {}),
      },
      ...(structural.ok ? {} : { reason: structural.reason }),
      ...(!structural.ok || serviceOk ? {} : {
        reason: serviceResult.started === true
          ? `service health probe failed: ${serviceHealthUrl}`
          : `service start failed: ${String(serviceResult.error ?? 'unknown')}`,
      }),
    }

    if (!health.ok) {
      // ── Rollback on failed health proof ─────────────────────────────────
      setPhase(ctx, 'rolling-back', { version, target: version })
      let failedTree
      let rollbackIncomplete = false
      // The failed version must not run while its files are swapped back.
      if (wasRunning && typeof adapter.stop === 'function') {
        try { adapter.stop() } catch { /* the restart below reports the outcome */ }
      }
      const profileFailed = profileUndo.restore()
      if (profileFailed.length > 0) {
        rollbackIncomplete = true
        for (const entry of profileFailed) appendUpdateLog(ctx, `rollback could not restore ${entry.path}: ${entry.error}`)
        writeStagedApplyRollback(ctx.prefix, {
          version, previousVersion, reason: health.reason, restoreFailed: profileFailed, at: nowIso(ctx.now()),
        }, { fs: fsImpl })
      } else {
        try { profileUndo.discard() } catch { /* leftover scratch only */ }
      }
      try {
        const aside = uniquePath(path.join(harness, `${treeDirName}.failed-${timestampCompact(ctx.now())}`))
        renameWithRetry(targetDir, aside, { fs: fsImpl, ...(ctx.retry ?? {}) })
        failedTree = aside
      } catch (error) {
        failedTree = targetDir
        rollbackIncomplete = true
        writeStagedApplyRollback(ctx.prefix, {
          version,
          previousVersion,
          reason: health.reason,
          failedTree,
          error: error instanceof Error ? error.message : String(error),
          at: nowIso(ctx.now()),
        }, { fs: fsImpl })
      }
      if (backupRecord !== undefined) {
        const restored = restoreBackup(ctx.prefix, backupRecord, { fs: fsImpl })
        if (restored.failed.length > 0) {
          rollbackIncomplete = true
          writeStagedApplyRollback(ctx.prefix, {
            version,
            previousVersion,
            reason: health.reason,
            failedTree,
            restoreFailed: restored.failed,
            at: nowIso(ctx.now()),
          }, { fs: fsImpl })
        }
      }
      if (previous !== undefined) {
        writeActivePointer(ctx.prefix, { version: previous.version, dir: previous.dir }, { fs: fsImpl, now: ctx.now() })
        updateCompatLink(ctx.prefix, previous.dir, { fs: fsImpl, platform: ctx.platform, now: ctx.now(), skipCompatLink: options.skipCompatLink === true })
      }
      // restoreBackup already restored install-state.json/active.json byte-for-byte
      // when they were backed up; if the backup lacked the state, write the snapshot.
      const stateRestored = backupRecord !== undefined
        && exists(path.join(backupRecord.backupDir ?? '', 'root', 'harness', 'install-state.json'), { fs: fsImpl })
      if (previousStateRaw !== undefined && !stateRestored) {
        writeInstallState(ctx.prefix, previousStateRaw, { fs: fsImpl, now: ctx.now() })
      }
      try { foldStagedCleanup(ctx, { ...options, clearRollback: !rollbackIncomplete }) } catch { /* best effort */ }
      let rollbackService
      if (adapter.supported && wasRunning) {
        const restarted = startService()
        const startOk = restarted?.ok !== false
        const alive = startOk ? await proveServiceAlive() : false
        rollbackService = { started: startOk, alive }
        appendUpdateLog(ctx, `rollback service ${startOk && alive ? 'up' : 'not confirmed'}`)
      }
      const failedPruned = pruneFailedVersions(ctx, { keep: keepFailed })
      const cache = pruneCache(ctx)
      setPhase(ctx, 'rolledback', { version, target: version, step: 6 })
      return {
        ok: false,
        rolledBack: true,
        version,
        previousVersion,
        reason: health.reason,
        health,
        failedTree,
        service: serviceResult,
        ...(rollbackService === undefined ? {} : { rollbackService }),
        ...(warnings.length === 0 ? {} : { warnings }),
        pruned: { failed: failedPruned, cache, versions: pruneOldVersions(ctx, { keep: keepVersions, active: previousVersion }) },
      }
    }

    // ── Success ─────────────────────────────────────────────────────────
    try { profileUndo.discard() } catch { /* leftover scratch only */ }
    clearStagedApplyRollback(ctx.prefix, { fs: fsImpl })
    clearStagedApply(ctx.prefix, { fs: fsImpl })

    const pruned = {
      versions: pruneOldVersions(ctx, { keep: keepVersions, active: version, previous: previousVersion }),
      failed: pruneFailedVersions(ctx, { keep: keepFailed }),
      cache: pruneCache(ctx),
      backups: pruneBackups(ctx),
      staging: cleanupStaging(ctx, { now: ctx.now(), isPidAlive: ctx.isPidAlive }),
    }
    setPhase(ctx, 'done', { version, target: version, step: 6 })
    return {
      ok: true,
      version,
      previousVersion,
      activePointer: switched.pointer,
      compatLink: switched.link,
      profileSeed,
      health,
      service: serviceResult,
      ...(warnings.length === 0 ? {} : { warnings }),
      pruned,
    }
  } catch (error) {
    setPhase(ctx, 'failed', { step: 0 })
    return { ok: false, error: error instanceof Error ? error.message : String(error) }
  } finally {
    release()
  }
}

function foldStagedCleanup(ctx, options = {}) {
  clearStagedApply(ctx.prefix, { fs: ctx.fs })
  // Keep an incomplete-rollback marker for repair/diagnostics.
  if (options.clearRollback !== false) clearStagedApplyRollback(ctx.prefix, { fs: ctx.fs })
  clearUpdateCancel(ctx.prefix, { fs: ctx.fs })
  if (options.keepStaged !== true) {
    const backupPath = stagedApplyBackupPath(ctx.prefix)
    try { ctx.fs.rmSync(backupPath, { force: true }) } catch { /* absent */ }
  }
}

/**
 * Update entrypoint: plain, `--prepare`, `--apply`, `--check`, `--cancel`.
 */
export async function runUpdate(ctx, options = {}) {
  ctx = normalizeContext(ctx)
  if (options.check === true) return checkUpdate(ctx, { ...options, fetchLatest: options.fetchLatest ?? true })
  if (options.cancel === true) return cancelUpdate(ctx, options)

  const lockPath = updateLockPath(ctx.prefix)
  const { lock } = options.lockOwned === true
    ? { lock: { ok: true, skippedOwnership: true } }
    : acquireUpdateLock(ctx, options)
  if (lock.ok !== true) {
    // A live holder already owns the update: subscribe to it and tail its
    // marker instead of failing busy (opt-in follow; CLI enables it by default).
    if (lock.busy === true && options.follow === true && typeof lock.holder === 'object' && lock.holder !== null) {
      return await followActiveUpdate(ctx, options, lock, lockPath)
    }
    return { ok: false, busy: true, holder: lock.holder, error: lock.error ?? 'update: another update/clean holds the lock' }
  }
  const release = () => { if (!lock.skippedOwnership) releaseLock(lockPath, lock.owner, { fs: ctx.fs }) }

  try {
    if (options.apply === true) {
      return await applyStagedUpdate(ctx, { ...options, lockOwned: true })
    }
    const harness = path.join(ctx.prefix, 'harness')
    mkdirp(harness, { fs: ctx.fs })
    const mode = options.prepare === true ? 'prepare' : 'plain'
    try {
      writeUpdateRunMarker(ctx.prefix, runMarkerFields(ctx, { mode }), { fs: ctx.fs, now: ctx.now() })
    } catch { /* marker is diagnostic */ }
    appendUpdateLog(ctx, `update start mode=${mode}`)
    const staged = await produceStaged(ctx, options)
    if (!staged.ok) {
      if (!staged.cancelled) setPhase(ctx, 'failed')
      return staged
    }
    if (options.prepare === true) {
      setPhase(ctx, 'prepared', { version: staged.version, target: staged.version, step: 3 })
      return {
        ok: true,
        prepared: true,
        version: staged.version,
        previousVersion: staged.previousVersion,
        record: staged.record,
        backupRecord: staged.backupRecord,
        stagedDir: staged.stageDir,
      }
    }
    return await applyStagedUpdate(ctx, {
      ...options,
      lockOwned: true,
      record: staged.record,
      backupRecord: staged.backupRecord,
    })
  } catch (error) {
    setPhase(ctx, 'failed')
    return { ok: false, error: error instanceof Error ? error.message : String(error) }
  } finally {
    release()
  }
}

export const prepareUpdate = (ctx, options = {}) => runUpdate(ctx, { ...options, prepare: true })
export const applyUpdate = (ctx, options = {}) => runUpdate(ctx, { ...options, apply: true })

export { clearUpdateRunMarker, fsDefault, createEnv }
