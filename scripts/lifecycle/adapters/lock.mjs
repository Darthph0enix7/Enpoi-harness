/**
 * Cross-process lock adapter: exclusive-create (`open(..., 'wx')`) lockfile
 * with `{pid, host, nonce, startedAt}`, liveness check, and stale reclaim.
 * Works on NTFS, exFAT, FAT32, APFS and ext4 (no flock / hardlink required).
 */
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { mkdirp, readJson } from './fs.mjs'

export function createNonce() {
  return crypto.randomUUID()
}

/** Default liveness probe: `process.kill(pid, 0)` (works on Windows for live PIDs). */
export function defaultPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error && error.code === 'EPERM'
  }
}

/**
 * Whether a recorded lock owner still holds the lock.
 * Same host: PID liveness. Different host / unreadable PID: only stale age
 * can reclaim it (never steal an unaged lock from another machine).
 */
export function isOwnerAlive(owner, options = {}) {
  if (!owner || typeof owner !== 'object') return false
  const host = options.host ?? os.hostname()
  const now = options.now ?? Date.now()
  const staleMs = options.staleMs ?? 1000 * 60 * 60 * 6
  const ownerHost = typeof owner.host === 'string' ? owner.host : ''
  if (ownerHost !== '' && host !== '' && ownerHost.toLowerCase() !== host.toLowerCase()) {
    const startedAt = typeof owner.startedAtMs === 'number' && Number.isFinite(owner.startedAtMs)
      ? owner.startedAtMs
      : typeof owner.startedAt === 'string'
        ? Date.parse(owner.startedAt)
        : Number(owner.startedAt)
    return Number.isFinite(startedAt) ? now - startedAt < staleMs : false
  }
  const alive = options.isPidAlive ?? defaultPidAlive
  if (typeof owner.pid === 'number' && alive(owner.pid)) return true
  return false
}

/**
 * Acquire an exclusive lockfile.
 * @returns {{ok: boolean, owner?: object, holder?: object, reclaimed?: boolean, error?: string, path: string}}
 */
export function acquireLock(lockPath, options = {}) {
  const fsImpl = options.fs ?? fs
  const now = options.now ?? Date.now()
  const host = options.host ?? os.hostname()
  const pid = options.pid ?? process.pid
  const owner = {
    pid,
    host,
    nonce: options.nonce ?? createNonce(),
    startedAt: new Date(now).toISOString(),
    startedAtMs: now,
  }
  mkdirp(path.dirname(lockPath), { fs: fsImpl })
  const tryCreate = () => {
    try {
      const fd = fsImpl.openSync(lockPath, 'wx')
      try {
        fsImpl.writeSync(fd, `${JSON.stringify(owner)}\n`)
      } finally {
        fsImpl.closeSync(fd)
      }
      return { ok: true, owner, reclaimed: false, path: lockPath }
    } catch (error) {
      if (!error || error.code !== 'EEXIST') {
        return { ok: false, path: lockPath, error: error instanceof Error ? error.message : String(error) }
      }
      return undefined
    }
  }
  const first = tryCreate()
  if (first !== undefined) return first
  const existing = readJson(lockPath, { fs: fsImpl })
  const alive = options.isOwnerAlive ?? ((candidate) => isOwnerAlive(candidate, {
    host,
    now,
    staleMs: options.staleMs,
    isPidAlive: options.isPidAlive,
  }))
  if (alive(existing)) {
    return { ok: false, path: lockPath, busy: true, holder: existing }
  }
  // Stale: reclaim once. Never unlink a lock whose owner is verifiably live.
  try {
    fsImpl.rmSync(lockPath, { force: true })
  } catch (error) {
    return { ok: false, path: lockPath, busy: true, holder: existing, error: error instanceof Error ? error.message : String(error) }
  }
  const second = tryCreate()
  if (second !== undefined) {
    if (second.ok) second.reclaimed = true
    return second
  }
  const holder = readJson(lockPath, { fs: fsImpl })
  return { ok: false, path: lockPath, busy: true, holder }
}

/** Release a lock only when this owner still owns it (nonce match). */
export function releaseLock(lockPath, owner, options = {}) {
  const fsImpl = options.fs ?? fs
  if (!owner || typeof owner.nonce !== 'string') return false
  const current = readJson(lockPath, { fs: fsImpl })
  if (!current || current.nonce !== owner.nonce) return false
  try {
    fsImpl.rmSync(lockPath, { force: true })
    return true
  } catch {
    return false
  }
}

export function updateLockPath(prefix) {
  return path.join(prefix, 'harness', '.update.lock')
}
