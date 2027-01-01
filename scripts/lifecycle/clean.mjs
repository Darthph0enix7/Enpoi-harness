/**
 * `dsh clean`: remove failed trees, incomplete trees, stale staging/download
 * scratch, `.cache`, old backups and temporary directories — guarded by the
 * same exclusive update lock the updater takes, so a concurrent update can
 * never lose a live download. User data under DSH_HOME is never touched.
 */
import path from 'node:path'
import os from 'node:os'
import { acquireLock, releaseLock, updateLockPath } from './adapters/lock.mjs'
import { exists, listDir, pruneStoppedTree } from './adapters/fs.mjs'
import { dirSize } from './adapters/fs.mjs'
import { envKeepFailed, envKeepVersions } from './state.mjs'
import { normalizeContext } from './install.mjs'
import { cleanupStaging, pruneBackups, pruneCache, pruneFailedVersions, pruneOldVersions } from './retention.mjs'

export async function runClean(ctx, options = {}) {
  ctx = normalizeContext(ctx)
  const fsImpl = ctx.fs
  if (!ctx.prefix) return { ok: false, error: 'clean: --prefix is required' }
  if (ctx.dryRun || options.dryRun === true) {
    const harness = path.join(ctx.prefix, 'harness')
    const wouldRemove = []
    for (const entry of listDir(harness, { fs: fsImpl })) {
      if (entry.name.includes('.failed-') || entry.name.startsWith('.staging-') || entry.name.startsWith('.backup-') || entry.name === '.cache') {
        wouldRemove.push(entry.path)
      }
    }
    return {
      ok: true,
      dryRun: true,
      wouldRemove,
      message: `would clean failed trees, stale staging/download scratch, .cache and old backups under ${harness}`,
    }
  }
  const lockPath = updateLockPath(ctx.prefix)
  const lock = acquireLock(lockPath, {
    fs: fsImpl,
    pid: ctx.pid,
    host: ctx.hostname,
    now: ctx.now(),
    isPidAlive: ctx.isPidAlive,
    staleMs: options.staleMs,
  })
  if (!lock.ok) {
    return { ok: false, busy: true, holder: lock.holder, error: 'clean: an update or another clean holds the lock; refusing to remove live downloads' }
  }
  try {
    const harness = path.join(ctx.prefix, 'harness')
    if (!exists(harness, { fs: fsImpl })) return { ok: false, error: `clean: no harness directory under ${ctx.prefix}` }
    const removed = []
    const freedBytes = []
    const skipped = []
    // 1. All failed trees (do_clean semantics; KEEP_FAILED is for update retention).
    const failed = pruneFailedVersions(ctx, { keep: 0 })
    removed.push(...failed.removed)
    freedBytes.push(failed.freedBytes)
    // 2. Incomplete version trees older than the grace window.
    const cleanup = cleanupStaging(ctx, { now: ctx.now(), isPidAlive: ctx.isPidAlive, incompleteGraceMs: options.incompleteGraceMs })
    removed.push(...cleanup.removed)
    freedBytes.push(cleanup.freedBytes)
    skipped.push(...cleanup.skipped)
    // 3. Stale old backups (keep newest per group).
    const backups = pruneBackups(ctx)
    removed.push(...backups.removed)
    freedBytes.push(backups.freedBytes)
    // 4. Release archive cache.
    const cache = pruneCache(ctx)
    removed.push(...cache.removed)
    freedBytes.push(cache.freedBytes)
    // 5. Stale remote-installer scripts in the system temp dir.
    const tmp = options.tmpdir ?? os.tmpdir()
    for (const entry of listDir(tmp, { fs: fsImpl })) {
      if (!/^dsh-remote-installer-.*\.sh$/.test(entry.name) && !entry.name.startsWith('dsh-install-') && !entry.name.startsWith('dsh-profile-build.')) continue
      const bytes = entry.isDirectory ? dirSize(entry.path, { fs: fsImpl }) : 0
      if (pruneStoppedTree(entry.path, { fs: fsImpl }).removed) {
        removed.push(entry.path)
        freedBytes.push(bytes)
      }
    }
    return {
      ok: true,
      removed,
      skipped,
      freedBytes: freedBytes.reduce((sum, value) => sum + value, 0),
      userDataIntact: true,
      policy: { keepVersions: envKeepVersions(ctx.env), keepFailed: envKeepFailed(ctx.env) },
    }
  } finally {
    releaseLock(lockPath, lock.owner, { fs: fsImpl })
  }
}

export { pruneOldVersions }
