/**
 * Retention & cleanup helpers shared by install/update/clean:
 * version pruning (`DSH_KEEP_VERSIONS`), failed-tree pruning
 * (`DSH_KEEP_FAILED`), backup pruning, `.cache` cleanup, and stale
 * staging/download scratch cleanup with live-owner guards.
 */
import fsDefault from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { dirSize, exists, listDir, pruneStoppedTree, rmWithRetry } from './adapters/fs.mjs'
import { defaultPidAlive } from './adapters/lock.mjs'
import { harnessDir } from './state.mjs'

export const SKIP_STATE_NAMES = new Set([
  'active.json',
  'current',
  'install-state.json',
  '.update-run.json',
  '.update.lock',
  '.update.lock.d',
  '.update-cancel',
  '.staged-apply.json',
  '.staged-apply-backup.json',
  '.staged-apply-rollback.json',
  '.dsh-install-complete',
])

/** Completed version trees under `harness/`, newest first by mtime. */
export function listVersionTrees(prefix, options = {}) {
  const fsImpl = options.fs ?? fsDefault
  const harness = harnessDir(prefix)
  return listDir(harness, { fs: fsImpl })
    .filter(entry => entry.isDirectory
      && !entry.name.startsWith('.')
      && entry.name !== 'current'
      && entry.name !== 'runtime'
      && !entry.name.includes('.failed-')
      && !entry.name.includes('.replaced-')
      && exists(path.join(entry.path, '.dsh-install-complete'), { fs: fsImpl }))
    .sort((left, right) => right.mtimeMs - left.mtimeMs)
}

/** Failed trees (`<version>.failed-<ts>`), newest first. */
export function listFailedTrees(prefix, options = {}) {
  const fsImpl = options.fs ?? fsDefault
  return listDir(harnessDir(prefix), { fs: fsImpl })
    .filter(entry => entry.isDirectory && entry.name.includes('.failed-'))
    .sort((left, right) => right.mtimeMs - left.mtimeMs)
}

/**
 * Retention rule (same safety model as install.sh `prune_versions`):
 * the active tree is always pinned; the previous tree joins when K >= 2;
 * remaining slots fill newest-first until K trees are kept. Trees are only
 * pruned after the new tree proved healthy.
 */
export function pruneOldVersions(ctx, options = {}) {
  const fsImpl = ctx.fs ?? fsDefault
  const keep = Math.max(1, Number.isInteger(options.keep) ? options.keep : 1)
  let previous = options.previous
  if (previous === undefined && options.active !== undefined) {
    try {
      const parsed = JSON.parse(fsImpl.readFileSync(path.join(harnessDir(ctx.prefix), 'active.json'), 'utf8'))
      previous = parsed?.previous?.version ?? parsed?.previous?.dir
    } catch { /* no previous */ }
  }
  const trees = listVersionTrees(ctx.prefix, { fs: fsImpl })
  const keepSet = new Set()
  if (options.active !== undefined) keepSet.add(options.active)
  if (keep >= 2 && typeof previous === 'string' && previous !== '') keepSet.add(previous)
  for (const tree of trees) {
    if (keepSet.size >= keep) break
    keepSet.add(tree.name)
  }
  const removed = []
  const failed = []
  let freedBytes = 0
  for (const tree of trees) {
    if (keepSet.has(tree.name)) continue
    const bytes = dirSize(tree.path, { fs: fsImpl })
    const result = pruneStoppedTree(tree.path, { fs: fsImpl, ...(ctx.retry ?? {}) })
    if (result.removed) {
      removed.push(tree.name)
      freedBytes += bytes
    } else {
      failed.push({ name: tree.name, error: result.error })
    }
  }
  return { kept: trees.map(tree => tree.name).filter(name => keepSet.has(name)), removed, failed, freedBytes }
}

/** Keep only the newest `keep` failed trees (`DSH_KEEP_FAILED`, default 0). */
export function pruneFailedVersions(ctx, options = {}) {
  const fsImpl = ctx.fs ?? fsDefault
  const keep = Math.max(0, Number.isInteger(options.keep) ? options.keep : 0)
  const failedTrees = listFailedTrees(ctx.prefix, { fs: fsImpl })
  const removed = []
  const failed = []
  let freedBytes = 0
  for (let index = keep; index < failedTrees.length; index += 1) {
    const tree = failedTrees[index]
    const bytes = dirSize(tree.path, { fs: fsImpl })
    const result = pruneStoppedTree(tree.path, { fs: fsImpl, ...(ctx.retry ?? {}) })
    if (result.removed) {
      removed.push(tree.name)
      freedBytes += bytes
    } else {
      failed.push({ name: tree.name, error: result.error })
    }
  }
  return { kept: failedTrees.slice(0, keep).map(tree => tree.name), removed, failed, freedBytes }
}

/** Prune `harness/.backup-*` (keep 1, pinned by staged-apply-backup), profile backups (keep 5), and patch-file backups (keep 5). */
export function pruneBackups(ctx, options = {}) {
  const fsImpl = ctx.fs ?? fsDefault
  const removed = []
  let freedBytes = 0
  const pinned = new Set()
  try {
    const staged = JSON.parse(fsImpl.readFileSync(path.join(harnessDir(ctx.prefix), '.staged-apply-backup.json'), 'utf8'))
    if (typeof staged.backupDir === 'string') pinned.add(path.resolve(staged.backupDir))
  } catch { /* none */ }
  const groups = [
    { dir: harnessDir(ctx.prefix), keep: 1 },
    { dir: path.join(ctx.dshHome, 'profiles', 'web'), keep: 5 },
  ]
  for (const group of groups) {
    const entries = listDir(group.dir, { fs: fsImpl })
      .filter(entry => entry.name.startsWith('.backup-'))
      .sort((left, right) => right.mtimeMs - left.mtimeMs)
    let kept = 0
    for (const entry of entries) {
      if (pinned.has(path.resolve(entry.path))) { kept += 1; continue }
      if (kept < group.keep) { kept += 1; continue }
      const bytes = dirSize(entry.path, { fs: fsImpl })
      if (pruneStoppedTree(entry.path, { fs: fsImpl }).removed) {
        removed.push(entry.path)
        freedBytes += bytes
      }
    }
  }
  // Patch-file backups beside the live profile document: cordis.patch.yml.backup-*
  // and cordis.patch.yml.bak-*; keep the newest 5 across both patterns.
  const profileDir = path.join(ctx.dshHome, 'profiles', 'web')
  const patchBackups = listDir(profileDir, { fs: fsImpl })
    .filter(entry => entry.isFile && /\.(?:backup|bak)-/.test(entry.name))
    .sort((left, right) => right.mtimeMs - left.mtimeMs)
  for (let index = 5; index < patchBackups.length; index += 1) {
    const entry = patchBackups[index]
    let bytes = 0
    try { bytes = fsImpl.statSync(entry.path).size } catch { /* vanished */ }
    if (pruneStoppedTree(entry.path, { fs: fsImpl }).removed) {
      removed.push(entry.path)
      freedBytes += bytes
    }
  }
  return { removed, freedBytes }
}

/** Remove stale download/release archives from `harness/.cache`. */
export function pruneCache(ctx) {
  const fsImpl = ctx.fs ?? fsDefault
  const cache = path.join(harnessDir(ctx.prefix), '.cache')
  const removed = []
  let freedBytes = 0
  for (const entry of listDir(cache, { fs: fsImpl })) {
    const bytes = entry.isDirectory ? dirSize(entry.path, { fs: fsImpl }) : (() => { try { return fsImpl.statSync(entry.path).size } catch { return 0 } })()
    if (pruneStoppedTree(entry.path, { fs: fsImpl }).removed) {
      removed.push(entry.path)
      freedBytes += bytes
    }
  }
  return { removed, freedBytes }
}

/** Whether a pid-suffixed scratch path's owner process is alive. */
export function ownerAlive(file, options = {}) {
  const fsImpl = options.fs ?? fsDefault
  const alive = options.isPidAlive ?? defaultPidAlive
  const name = path.basename(file)
  // Owner record beside a staging dir: `.staging-<version>.owner` / `.staging-<pid>.owner`.
  for (const candidate of [`${file}.owner`]) {
    try {
      const parsed = JSON.parse(fsImpl.readFileSync(candidate, 'utf8'))
      if (parsed && typeof parsed.pid === 'number' && alive(parsed.pid)) return true
    } catch { /* no owner file */ }
  }
  const match = /(?:^|[.-])(\d+)$/.exec(name.replace(/\.owner$/, ''))
  if (match) {
    const pid = Number(match[1])
    if (Number.isInteger(pid) && pid > 0 && alive(pid)) return true
  }
  return false
}

/**
 * Clean stale scratch artifacts, skipping live owners, the update run marker,
 * the update lock and the cancel request.
 */
export function cleanupStaging(ctx, options = {}) {
  const fsImpl = ctx.fs ?? fsDefault
  const harness = harnessDir(ctx.prefix)
  const now = options.now ?? Date.now()
  const removed = []
  const skipped = []
  let freedBytes = 0
  const remove = (entry) => {
    const bytes = entry.isDirectory ? dirSize(entry.path, { fs: fsImpl }) : (() => { try { return fsImpl.statSync(entry.path).size } catch { return 0 } })()
    if (pruneStoppedTree(entry.path, { fs: fsImpl }).removed) {
      removed.push(entry.path)
      freedBytes += bytes
    }
  }
  const entries = listDir(harness, { fs: fsImpl })
  for (const entry of entries) {
    const name = entry.name
    if (SKIP_STATE_NAMES.has(name)) continue
    if (name.startsWith('.staging-') || name.startsWith('.profile-staging-')) {
      const ownerPath = `${entry.path}.owner`
      if (ownerAlive(entry.path, { fs: fsImpl, isPidAlive: options.isPidAlive })) { skipped.push(entry.name); continue }
      remove(entry)
      try { fsImpl.rmSync(ownerPath, { force: true }) } catch { /* none */ }
      continue
    }
    if (name.startsWith('.download-') || name.startsWith('.update-') || name.startsWith('.release-')
      || name.startsWith('.base-') || name.startsWith('.delta-') || name.startsWith('.replaced-')) {
      if (name === '.download-cache') continue
      if (ownerAlive(entry.path, { fs: fsImpl, isPidAlive: options.isPidAlive })) { skipped.push(entry.name); continue }
      remove(entry)
    }
  }
  // Incomplete version trees: only when not recently touched (a concurrent install may be building).
  const recentMs = (options.incompleteGraceMs ?? 120 * 60_000)
  for (const entry of entries) {
    if (!entry.isDirectory || entry.name.startsWith('.') || entry.name === 'current') continue
    if (entry.name.includes('.failed-') || entry.name.includes('.replaced-')) continue
    if (exists(path.join(entry.path, '.dsh-install-complete'), { fs: fsImpl })) continue
    if (now - entry.mtimeMs < recentMs) { skipped.push(entry.name); continue }
    remove(entry)
  }
  // Runtime node staging dirs and temp profile-build dirs.
  for (const entry of listDir(path.join(ctx.prefix, 'runtime'), { fs: fsImpl })) {
    if (!entry.name.startsWith('.node-tmp-')) continue
    if (ownerAlive(entry.path, { fs: fsImpl, isPidAlive: options.isPidAlive })) { skipped.push(entry.name); continue }
    remove(entry)
  }
  for (const entry of listDir(os.tmpdir(), { fs: fsImpl })) {
    if (!entry.name.startsWith('dsh-profile-build.')) continue
    remove(entry)
  }
  return { removed, skipped, freedBytes }
}

export { rmWithRetry }
