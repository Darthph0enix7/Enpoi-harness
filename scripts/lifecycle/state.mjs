/**
 * Installer state records — the same on-disk schema as scripts/install.sh:
 * `harness/install-state.json`, `harness/.update-run.json`,
 * `harness/.staged-apply.json`, `harness/.staged-apply-backup.json`,
 * `harness/.staged-apply-rollback.json`, plus the completion marker.
 */
import path from 'node:path'
import { readJson, rmWithRetry, writeJsonAtomic } from './adapters/fs.mjs'

export const INSTALL_STATE_FILE = 'install-state.json'
export const UPDATE_RUN_FILE = '.update-run.json'
export const UPDATE_LOCK_FILE = '.update.lock'
export const UPDATE_CANCEL_FILE = '.update-cancel'
export const STAGED_APPLY_FILE = '.staged-apply.json'
export const STAGED_APPLY_BACKUP_FILE = '.staged-apply-backup.json'
export const STAGED_APPLY_ROLLBACK_FILE = '.staged-apply-rollback.json'
export const INSTALL_COMPLETE_MARKER = '.dsh-install-complete'
export const DEFAULT_KEEP_VERSIONS = 1
export const DEFAULT_KEEP_FAILED = 0

export function harnessDir(prefix) {
  return path.join(prefix, 'harness')
}

export function installStatePath(prefix) {
  return path.join(harnessDir(prefix), INSTALL_STATE_FILE)
}

export function readInstallState(prefix, options = {}) {
  const parsed = readJson(installStatePath(prefix), options)
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined
  return parsed
}

/** Preserve fields owned by other tools (tailnet, workers, contextEmbeddings). */
export function mergeInstallState(previous, fields) {
  const merged = { ...(previous && typeof previous === 'object' ? previous : {}) }
  for (const key of ['tailnet', 'workers', 'contextEmbeddings']) {
    if (fields[key] === undefined && previous && previous[key] !== undefined) merged[key] = previous[key]
  }
  for (const [key, value] of Object.entries(fields)) {
    if (value !== undefined) merged[key] = value
  }
  return merged
}

export function writeInstallState(prefix, state, options = {}) {
  const payload = {
    ...state,
    updatedAt: new Date(options.now ?? Date.now()).toISOString(),
  }
  writeJsonAtomic(installStatePath(prefix), payload, options)
  return payload
}

// ── update run marker ───────────────────────────────────────────────────────
export function runMarkerPath(prefix) {
  return path.join(harnessDir(prefix), UPDATE_RUN_FILE)
}

export function readUpdateRunMarker(prefix, options = {}) {
  const parsed = readJson(runMarkerPath(prefix), options)
  return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : undefined
}

export function writeUpdateRunMarker(prefix, fields, options = {}) {
  const previous = readUpdateRunMarker(prefix, options) ?? {}
  const marker = { ...previous, ...fields }
  if (options.now !== undefined || fields.startedAt === undefined) {
    marker.updatedAt = new Date(options.now ?? Date.now()).toISOString()
  }
  writeJsonAtomic(runMarkerPath(prefix), marker, options)
  return marker
}

export function clearUpdateRunMarker(prefix, options = {}) {
  rmWithRetry(runMarkerPath(prefix), { recursive: false, ...options })
}

export function isRunMarkerPath(file) {
  const name = path.basename(file)
  return name === UPDATE_RUN_FILE || name.startsWith(`${UPDATE_RUN_FILE}.tmp`)
}

export function updateCancelPath(prefix) {
  return path.join(harnessDir(prefix), UPDATE_CANCEL_FILE)
}

export function requestUpdateCancel(prefix, options = {}) {
  const payload = {
    pid: options.pid ?? process.pid,
    requestedAt: new Date(options.now ?? Date.now()).toISOString(),
  }
  writeJsonAtomic(updateCancelPath(prefix), payload, options)
  return payload
}

export function isUpdateCancelRequested(prefix, options = {}) {
  return readJson(updateCancelPath(prefix), options) !== undefined || (options.fs?.existsSync?.(updateCancelPath(prefix)) ?? false)
}

export function clearUpdateCancel(prefix, options = {}) {
  rmWithRetry(updateCancelPath(prefix), { recursive: false, ...options })
}

// ── staged apply records (six-field UI/plugin contract) ─────────────────────
export function stagedApplyPath(prefix) {
  return path.join(harnessDir(prefix), STAGED_APPLY_FILE)
}

export function stagedApplyBackupPath(prefix) {
  return path.join(harnessDir(prefix), STAGED_APPLY_BACKUP_FILE)
}

export function stagedApplyRollbackPath(prefix) {
  return path.join(harnessDir(prefix), STAGED_APPLY_ROLLBACK_FILE)
}

export function readStagedApply(prefix, options = {}) {
  const parsed = readJson(stagedApplyPath(prefix), options)
  return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : undefined
}

export function writeStagedApply(prefix, fields, options = {}) {
  const payload = {
    version: fields.version,
    treeDirName: fields.treeDirName ?? fields.version,
    channel: fields.channel ?? 'stable',
    releaseCommit: fields.releaseCommit ?? null,
    prebuilt: fields.prebuilt === true,
    preparedAt: new Date(options.now ?? Date.now()).toISOString(),
  }
  writeJsonAtomic(stagedApplyPath(prefix), payload, options)
  return payload
}

export function clearStagedApply(prefix, options = {}) {
  for (const file of [stagedApplyPath(prefix), stagedApplyBackupPath(prefix)]) {
    try { rmWithRetry(file, { recursive: false, ...options }) } catch { /* best effort */ }
  }
}

export function readStagedApplyBackup(prefix, options = {}) {
  const parsed = readJson(stagedApplyBackupPath(prefix), options)
  return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : undefined
}

export function writeStagedApplyBackup(prefix, record, options = {}) {
  writeJsonAtomic(stagedApplyBackupPath(prefix), record, options)
  return record
}

export function readStagedApplyRollback(prefix, options = {}) {
  return readJson(stagedApplyRollbackPath(prefix), options)
}

export function writeStagedApplyRollback(prefix, record, options = {}) {
  writeJsonAtomic(stagedApplyRollbackPath(prefix), record, options)
  return record
}

export function clearStagedApplyRollback(prefix, options = {}) {
  try { rmWithRetry(stagedApplyRollbackPath(prefix), { recursive: false, ...options }) } catch { /* best effort */ }
}

// ── retention policy from env ───────────────────────────────────────────────
export function parseKeepVersions(value, fallback = DEFAULT_KEEP_VERSIONS) {
  const parsed = Number(value)
  if (!Number.isInteger(parsed) || parsed < 1) return fallback
  return parsed
}

export function parseKeepFailed(value, fallback = DEFAULT_KEEP_FAILED) {
  const parsed = Number(value)
  if (!Number.isInteger(parsed) || parsed < 0) return fallback
  return parsed
}

export function envKeepVersions(env = process.env) {
  return parseKeepVersions(env.DSH_KEEP_VERSIONS, DEFAULT_KEEP_VERSIONS)
}

export function envKeepFailed(env = process.env) {
  return parseKeepFailed(env.DSH_KEEP_FAILED, DEFAULT_KEEP_FAILED)
}

export function envHasOption(env, name) {
  return env[name] !== undefined && String(env[name]).trim() !== ''
}
