/**
 * `dsh repair`: reconcile the active pointer, install state, shims, PATH and
 * service record with the files on disk.
 */
import path from 'node:path'
import { userPathPlan } from './adapters/env.mjs'
import { exists } from './adapters/fs.mjs'
import { migrateLegacyPointer, resolveActiveTree, writeActivePointer, updateCompatLink } from './pointer.mjs'
import { emitShims, SUPERVISOR_LAUNCHER } from './shims.mjs'
import { readInstallState, writeInstallState } from './state.mjs'
import { normalizeContext } from './install.mjs'
import { readTreeVersion, runCommandPlan, serviceFor, validateTree, writeStateRecord } from './core.mjs'
import { seedOrRefreshProfile } from './profile-seed.mjs'

export async function runRepair(ctx, options = {}) {
  ctx = normalizeContext(ctx)
  const fsImpl = ctx.fs
  const fixed = []
  const warnings = []
  if (!ctx.prefix || !exists(path.join(ctx.prefix, 'harness'), { fs: fsImpl })) {
    return { ok: false, error: `repair: no harness directory under ${String(ctx.prefix)}` }
  }
  const state = readInstallState(ctx.prefix, { fs: fsImpl })
  if (state === undefined) return { ok: false, error: 'repair: no readable install-state.json' }
  const recordedHome = typeof state.dshHome === 'string' ? state.dshHome : undefined
  if (recordedHome !== undefined && path.resolve(recordedHome) !== path.resolve(ctx.dshHome)) {
    return { ok: false, error: `repair: DSH_HOME mismatch (state records ${recordedHome}, invocation resolves ${ctx.dshHome})` }
  }
  // 1. Pointer: migrate legacy current -> active.json and repair a dangling current link.
  const migrated = migrateLegacyPointer(ctx.prefix, { fs: fsImpl, platform: ctx.platform, now: ctx.now() })
  if (migrated !== undefined) fixed.push('migrated harness/current to harness/active.json')
  let active = resolveActiveTree(ctx.prefix, { fs: fsImpl, platform: ctx.platform })
  if (active === undefined) return { ok: false, error: 'repair: no active harness tree (harness/active.json missing and harness/current absent)' }
  const valid = validateTree(active.treePath, { fs: fsImpl })
  if (!valid.checks.cliBin) return { ok: false, error: `repair: active tree ${active.treePath} is missing apps/cli/lib/bin.js` }
  if (exists(path.join(active.treePath, '.dsh-install-complete'), { fs: fsImpl }) === false) {
    try { fsImpl.writeFileSync(path.join(active.treePath, '.dsh-install-complete'), `${new Date(ctx.now()).toISOString()}\n`) } catch { /* ignore */ }
    fixed.push(`wrote completion marker in ${active.dir}`)
  }
  const linkCheck = updateCompatLink(ctx.prefix, active.dir, { fs: fsImpl, platform: ctx.platform, now: ctx.now() })
  if (linkCheck.updated) fixed.push('repaired harness/current compatibility link')
  // 2. State identity fields follow the active pointer (prefer the release tag
  //    recorded in active.json over package.json's unbumped base version).
  const treeVersion = readTreeVersion(active.treePath)
  const expectedVersion = active.version ?? treeVersion
  const updates = {}
  if (state.version !== expectedVersion) updates.version = expectedVersion
  if (state.harnessDir !== active.dir) updates.harnessDir = active.dir
  if (state.dshHome === undefined) updates.dshHome = ctx.dshHome
  if (state.binDir !== ctx.binDir) updates.binDir = ctx.binDir
  if (state.node === undefined && ctx.node !== undefined) updates.node = ctx.node
  if (Object.keys(updates).length > 0) {
    writeStateRecord(ctx, updates)
    fixed.push(`updated install-state.json (${Object.keys(updates).join(', ')})`)
  }
  // 2b. Seed/refresh the live profile when a shipped profile tree exists
  //     (repairs pre-W134 Windows installs that upgraded from a bare template).
  const profileName = state.profile ?? 'web'
  const shippedProfileDir = path.join(active.treePath, 'profile', profileName)
  if (options.skipProfileSeed !== true && exists(path.join(shippedProfileDir, 'package.json'), { fs: fsImpl })) {
    const profileResult = seedOrRefreshProfile({
      shippedDir: shippedProfileDir,
      dshHome: ctx.dshHome,
      liveDir: path.join(ctx.dshHome, 'profiles', profileName),
      fs: fsImpl,
      now: ctx.now(),
      pid: ctx.pid,
      log: () => {},
      warn: (msg) => warnings.push(msg),
    })
    if (profileResult.ok && !profileResult.skipped) {
      fixed.push(`profile ${profileResult.mode}: ${profileName}`)
    } else if (!profileResult.ok && profileResult.error) {
      warnings.push(profileResult.error)
    }
  }
  // 3. Shims (always regenerated; they resolve active.json dynamically).
  const shims = emitShims(ctx.binDir, ctx.prefix, { fs: fsImpl, pid: ctx.pid, node: ctx.node })
  fixed.push(`emitted ${shims.files.length} shim file(s)`)
  // 4. PATH entry on Windows.
  if (ctx.platform === 'win32' && options.updatePath !== false) {
    const existingPath = String(ctx.env?.PATH ?? '')
    if (!existingPath.toLowerCase().split(';').map(part => part.trim().replace(/[\\/]+$/, '').toLowerCase()).includes(ctx.binDir.toLowerCase().replace(/[\\/]+$/, ''))) {
      runCommandPlan(ctx, userPathPlan('add', ctx.binDir, { platform: ctx.platform }))
      fixed.push('added bin directory to the User PATH')
    }
  }
  // 5. Service record / Scheduled Task.
  let service
  if (options.noService !== true && state.serviceInstall === true) {
    const adapter = serviceFor(ctx, { supervisorScript: path.join(ctx.binDir, SUPERVISOR_LAUNCHER) })
    if (adapter.supported) {
      const status = adapter.status()
      service = status
      if (!status.ok) warnings.push(`service ${adapter.task} is not registered; run \`dsh service install\``)
      else fixed.push(`service ${adapter.task} is registered`)
    } else {
      service = { delegated: true, manager: adapter.manager }
    }
  }
  if (state.serviceUnit === undefined) {
    writeInstallState(ctx.prefix, { ...state, serviceUnit: null }, { fs: fsImpl, now: ctx.now() })
  }
  return {
    ok: true,
    version: expectedVersion,
    active: { version: active.version, dir: active.dir, source: active.source },
    fixed,
    warnings,
    shims: shims.files,
    service,
  }
}

export { writeActivePointer }
