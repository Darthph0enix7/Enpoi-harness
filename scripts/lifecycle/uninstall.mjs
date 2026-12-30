/**
 * `dsh uninstall`: remove the Scheduled Task/supervisor, the Windows shims,
 * the User PATH entry and (by default) the install prefix; user data under
 * DSH_HOME is preserved unless `--purge` is passed.
 */
import path from 'node:path'
import { userPathPlan } from './adapters/env.mjs'
import { exists, pruneStoppedTree } from './adapters/fs.mjs'
import { removeFirewallAccess } from './adapters/net.mjs'
import { removeShims, SUPERVISOR_LAUNCHER } from './shims.mjs'
import { readInstallState } from './state.mjs'
import { normalizeContext } from './install.mjs'
import { runCommandPlan, serviceFor } from './core.mjs'

export async function runUninstall(ctx, options = {}) {
  ctx = normalizeContext(ctx)
  const fsImpl = ctx.fs
  if (!ctx.prefix) return { ok: false, error: 'uninstall: --prefix is required' }
  const state = readInstallState(ctx.prefix, { fs: fsImpl })
  const dshHome = ctx.dshHome ?? state?.dshHome
  const removed = []
  const warnings = []
  // 1. Service / Scheduled Task + supervisor stop.
  let service
  if (state !== undefined && state.serviceInstall === true && options.noService !== true) {
    const adapter = serviceFor(ctx, {
      supervisorScript: path.join(ctx.binDir, SUPERVISOR_LAUNCHER),
      task: typeof state.serviceUnit === 'string' ? state.serviceUnit : undefined,
    })
    if (adapter.supported) {
      service = adapter.uninstall()
      if (!service.ok) warnings.push(`could not remove the ${adapter.task} Scheduled Task`)
      else removed.push(adapter.task)
    } else {
      service = { delegated: true, manager: adapter.manager }
      warnings.push(`service unit is managed by ${adapter.manager}; run \`dsh service uninstall\` on POSIX`)
    }
  }
  // 2. Shims.
  const shims = removeShims(ctx.binDir, { fs: fsImpl })
  removed.push(...shims)
  // 3. User PATH entry (Windows; removes only our entry, idempotent).
  let pathResult
  if (ctx.platform === 'win32' && options.updatePath !== false && options.noPath !== true) {
    pathResult = runCommandPlan(ctx, userPathPlan('remove', ctx.binDir, { platform: ctx.platform }))
  }
  if (state?.serviceInstall === true && options.noService !== true) {
    removeFirewallAccess({ platform: ctx.platform, prefix: ctx.prefix, node: ctx.node, run: plan => runCommandPlan(ctx, plan) })
  }
  // 4. Prefix removal (retries on Windows open-file locks). When running on
  //    Windows from the bundled `<prefix>\runtime\node\...\node.exe`, Windows
  //    cannot delete the active executable; remove every sibling entry under
  //    `<prefix>` and report the runtime directory cleanly instead of failing.
  let prefixRemoved = false
  let prefixError
  if (options.keepPrefix !== true && exists(ctx.prefix, { fs: fsImpl })) {
    const execInsidePrefix = ctx.platform === 'win32'
      && typeof ctx.node === 'string'
      && (() => {
        const rel = path.relative(ctx.prefix, ctx.node)
        return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel)
      })()
    if (execInsidePrefix) {
      let entries = []
      try { entries = fsImpl.readdirSync(ctx.prefix) } catch { entries = [] }
      let failed
      for (const name of entries) {
        if (name.toLowerCase() === 'runtime') continue
        const full = path.join(ctx.prefix, name)
        const r = pruneStoppedTree(full, { fs: fsImpl, ...(ctx.retry ?? {}) })
        if (!r.removed) failed = r.error
      }
      if (failed !== undefined) {
        prefixError = failed
        warnings.push(`could not remove ${ctx.prefix}: ${failed} (stop running dsh processes and retry, or remove it manually)`)
      } else {
        prefixRemoved = true
        removed.push(path.join(ctx.prefix, '* (except active runtime/node)'))
        warnings.push(`kept ${path.join(ctx.prefix, 'runtime')} because the running node.exe lives inside it; delete it manually after exit if desired`)
      }
    } else {
      const result = pruneStoppedTree(ctx.prefix, { fs: fsImpl, ...(ctx.retry ?? {}) })
      prefixRemoved = result.removed
      if (!result.removed) {
        prefixError = result.error
        warnings.push(`could not remove ${ctx.prefix}: ${result.error} (stop running dsh processes and retry, or remove it manually)`)
      } else {
        removed.push(ctx.prefix)
      }
    }
  }
  // 5. User data (only with --purge).
  let dataRemoved = false
  if (options.purge === true && dshHome && exists(dshHome, { fs: fsImpl })) {
    const result = pruneStoppedTree(dshHome, { fs: fsImpl, ...(ctx.retry ?? {}) })
    dataRemoved = result.removed
    if (result.removed) removed.push(dshHome)
    else warnings.push(`could not remove ${dshHome}: ${result.error}`)
  }
  return {
    ok: prefixError === undefined,
    removed,
    warnings,
    prefixRemoved,
    prefixError,
    dataRemoved,
    dshHomePreserved: options.purge === true ? !dataRemoved : true,
    service,
    path: pathResult,
  }
}
