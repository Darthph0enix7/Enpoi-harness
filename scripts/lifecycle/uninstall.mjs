/**
 * `dsh uninstall`: remove the Scheduled Task/supervisor, the Windows shims,
 * the User PATH entry, our firewall rule and our Tailscale serve mapping, and
 * (by default) the install prefix; user data under DSH_HOME is preserved
 * unless `--purge` is confirmed with the typed word "purge".
 */
import crypto from 'node:crypto'
import os from 'node:os'
import path from 'node:path'
import { spawn as nodeSpawn } from 'node:child_process'
import { psQuote, userPathPlan } from './adapters/env.mjs'
import { acquireLock, isOwnerAlive, releaseLock, updateLockPath } from './adapters/lock.mjs'
import { exists, mkdirp, pruneStoppedTree } from './adapters/fs.mjs'
import { removeFirewallAccess } from './adapters/net.mjs'
import { defaultTaskName } from './adapters/service.mjs'
import { isOwnedShimContent, removeShims, SHIM_FILES, SUPERVISOR_LAUNCHER } from './shims.mjs'
import { installStatePath, readInstallState } from './state.mjs'
import { normalizeContext } from './install.mjs'
import { runCommandPlan, serviceFor } from './core.mjs'
import { releaseTailscaleExposure } from './tailscale.mjs'

export const RUNTIME_CLEANUP_TOKEN = '.dsh-uninstall-token'
export const TUI_HOME_DIR = '.dsh-tui'

export function runtimeCleanupTokenPath(prefix) {
  return path.join(prefix, 'runtime', RUNTIME_CLEANUP_TOKEN)
}

function pathFor(platform) {
  return platform === 'win32' ? path.win32 : path.posix
}

/** Canonical comparison form: resolved, case-folded on win32, no trailing slash. */
export function canonicalPath(value, platform = process.platform) {
  const p = pathFor(platform)
  let resolved = p.resolve(value)
  if (platform === 'win32') {
    resolved = resolved.replace(/^\\\\\?\\/u, '').replace(/^\\\\\.\\/u, '').toLowerCase()
    if (/^[a-z]:$/u.test(resolved)) return `${resolved}\\`
    if (/^[a-z]:\\+$/u.test(resolved)) return `${resolved.slice(0, 2)}\\`
    return resolved.replace(/\\+$/u, '')
  }
  return resolved.length > 1 ? resolved.replace(/\/+$/u, '') : resolved
}

function resolveRealPath(fsImpl, target, platform) {
  const p = pathFor(platform)
  const absolute = p.resolve(target)
  try { return fsImpl.realpathSync(absolute) } catch { /* walk up to an existing ancestor */ }
  const parts = []
  let current = absolute
  for (;;) {
    const parent = p.dirname(current)
    if (parent === current) break
    parts.unshift(p.basename(current))
    current = parent
    try { return p.join(fsImpl.realpathSync(current), ...parts) } catch { /* keep walking */ }
  }
  return absolute
}

/** Locations uninstall must never target: roots, home and its ancestors, system folders. */
export function dangerousTargets(env = process.env, platform = process.platform) {
  const p = pathFor(platform)
  const targets = new Set()
  const add = (value) => { if (typeof value === 'string' && value !== '') targets.add(canonicalPath(value, platform)) }
  if (platform === 'win32') {
    const drive = env.SystemDrive || 'C:'
    add(`${drive}\\`)
    for (const key of ['SystemRoot', 'windir', 'ProgramFiles', 'ProgramFiles(x86)', 'ProgramData']) add(env[key])
    add('C:\\Windows')
    add('C:\\Program Files')
    add('C:\\Program Files (x86)')
    add('C:\\ProgramData')
  } else {
    for (const value of ['/', '/etc', '/usr', '/var', '/bin', '/sbin', '/lib', '/lib64', '/opt', '/boot', '/dev', '/proc', '/sys', '/root', '/home', '/tmp', '/var/tmp']) add(value)
  }
  const home = env.USERPROFILE || env.HOME || os.homedir()
  if (typeof home === 'string' && home !== '') {
    add(home)
    let current = p.resolve(home)
    for (;;) {
      const parent = p.dirname(current)
      if (parent === current) break
      add(parent)
      current = parent
    }
  }
  return targets
}

export function isDangerousTarget(target, options = {}) {
  const platform = options.platform ?? process.platform
  const resolved = resolveRealPath(options.fs, target, platform)
  const canon = canonicalPath(resolved, platform)
  if (dangerousTargets(options.env ?? process.env, platform).has(canon)) {
    return { dangerous: true, resolved, reason: `resolves to protected location ${resolved}` }
  }
  return { dangerous: false, resolved }
}

export const HARNESS_DATA_ENTRIES = new Set([
  'profiles', 'sessions', 'settings', 'settings.yaml', 'settings.yml', 'storages', 'state', 'logs',
  'credentials', 'credentials.json', 'overlay', 'overlay.yml', 'cordis.patch.yml', 'cache', 'skills',
  'skins', 'plugins', 'packages', 'memory', 'workspaces', 'update-check', 'tmp',
])

/** Whether a purge target looks like harness data (known entries) or is empty. */
export function looksLikeHarnessData(fsImpl, dir) {
  let entries
  try { entries = fsImpl.readdirSync(dir) } catch (error) {
    return { ok: false, reason: `cannot read ${dir}: ${error instanceof Error ? error.message : String(error)}` }
  }
  if (entries.length === 0) return { ok: true, reason: 'empty' }
  const known = entries.filter(name => HARNESS_DATA_ENTRIES.has(String(name).toLowerCase()))
  if (known.length > 0) return { ok: true, reason: `contains ${known[0]}` }
  return { ok: false, reason: `no known harness data entries (found: ${entries.slice(0, 5).join(', ')})` }
}

function lstatSafe(fsImpl, target) {
  try { return fsImpl.lstatSync(target) } catch { return undefined }
}

/** Whether `child` is `parent` or lives inside it (case-insensitive on win32). */
export function isInsidePath(parent, child, platform = process.platform) {
  if (typeof parent !== 'string' || typeof child !== 'string' || parent === '' || child === '') return false
  const norm = (value) => {
    const resolved = path.resolve(value)
    return platform === 'win32' ? resolved.toLowerCase() : resolved
  }
  const rel = path.relative(norm(parent), norm(child))
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
}

/** The terminal app's data folder (`%USERPROFILE%\.dsh-tui` / `~/.dsh-tui`). */
export function tuiHomeFor(ctx) {
  if (typeof ctx.tuiHome === 'string' && ctx.tuiHome !== '') return ctx.tuiHome
  const base = ctx.env?.USERPROFILE || ctx.env?.HOME
  if (typeof base !== 'string' || base === '') return undefined
  return path.join(base, TUI_HOME_DIR)
}

/**
 * PowerShell script that waits for `pid` to exit, then removes only
 * `<prefix>\runtime` when our uninstall token is still present and unchanged.
 * A new install removes the token before touching the runtime, so a reinstall
 * that starts straight away cancels the cleanup instead of losing its runtime.
 */
export function runtimeCleanupScript(prefix, pid, token) {
  const runtime = path.join(prefix, 'runtime')
  const tokenFile = runtimeCleanupTokenPath(prefix)
  return [
    "$ErrorActionPreference = 'SilentlyContinue'",
    `$targetPid = ${Number(pid)}`,
    `$prefix = ${psQuote(prefix)}`,
    `$runtime = ${psQuote(runtime)}`,
    `$tokenFile = ${psQuote(tokenFile)}`,
    `$expected = ${psQuote(token)}`,
    '$deadline = (Get-Date).AddMinutes(10)',
    'while ((Get-Date) -lt $deadline) {',
    '  if ($null -eq (Get-Process -Id $targetPid -ErrorAction SilentlyContinue)) { break }',
    '  Start-Sleep -Milliseconds 500',
    '}',
    'Start-Sleep -Milliseconds 5000',
    // Retry: node.exe and virus scanners can hold files for a while after exit.
    // The token is checked every round, so a new install still cancels this.
    '$deadline = (Get-Date).AddMinutes(5)',
    'while ((Get-Date) -lt $deadline) {',
    '  if (-not (Test-Path -LiteralPath $tokenFile -PathType Leaf)) { exit 0 }',
    "  $current = ''",
    '  try { $current = [System.IO.File]::ReadAllText($tokenFile).Trim() } catch { exit 0 }',
    '  if ($current -ne $expected) { exit 0 }',
    // A process from this runtime is either still closing or a new install.
    "  $inUse = @(Get-CimInstance Win32_Process -Filter \"Name='node.exe'\" -ErrorAction SilentlyContinue | Where-Object { $_.ExecutablePath -and $_.ExecutablePath.StartsWith($runtime, [System.StringComparison]::OrdinalIgnoreCase) })",
    '  if ($inUse.Count -eq 0) {',
    // Keep the token until last, so an interrupted round can be retried.
    '    Get-ChildItem -LiteralPath $runtime -Force -ErrorAction SilentlyContinue | Where-Object { $_.FullName -ne $tokenFile } | Remove-Item -Recurse -Force -ErrorAction SilentlyContinue',
    '    $left = @(Get-ChildItem -LiteralPath $runtime -Force -ErrorAction SilentlyContinue | Where-Object { $_.FullName -ne $tokenFile })',
    '    if ($left.Count -eq 0) { Remove-Item -LiteralPath $runtime -Recurse -Force -ErrorAction SilentlyContinue; break }',
    '  }',
    '  Start-Sleep -Milliseconds 1000',
    '}',
    'if (-not (Test-Path -LiteralPath $runtime)) {',
    '  $remaining = @(Get-ChildItem -LiteralPath $prefix -Force -ErrorAction SilentlyContinue)',
    '  if ($remaining.Count -eq 0) { Remove-Item -LiteralPath $prefix -Force -ErrorAction SilentlyContinue }',
    '}',
    '',
  ].join('\n')
}

export function runtimeCleanupPlan(prefix, pid, token, options = {}) {
  const script = runtimeCleanupScript(prefix, pid, token)
  const scriptFile = path.join(options.tempDir ?? os.tmpdir(), `dsh-uninstall-${token}.ps1`)
  // cmd.exe caps a command line at 8191 characters, so only a short loader is
  // encoded. It deletes the file and needs no script execution policy.
  const loader = [
    `$file = ${psQuote(scriptFile)}`,
    '$text = [System.IO.File]::ReadAllText($file)',
    'Remove-Item -LiteralPath $file -Force -ErrorAction SilentlyContinue',
    'Invoke-Expression $text',
  ].join('\n')
  const encoded = Buffer.from(loader, 'utf16le').toString('base64')
  return {
    // PowerShell started directly by node dies when node exits, detached or
    // not (measured on Windows); `start` gives it a life of its own.
    command: 'cmd.exe',
    args: ['/d', '/s', '/c', 'start', '""', '/b', options.powershell ?? 'powershell.exe',
      '-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-EncodedCommand', encoded],
    script,
    scriptFile,
    token,
    runtime: path.join(prefix, 'runtime'),
  }
}

function defaultSpawnDetached(command, args, options) {
  return nodeSpawn(command, args, options)
}

/**
 * Environment for Windows PowerShell 5.1. A PowerShell 7 caller leaves its own
 * PSModulePath behind, which hides the 5.1 built-in modules; without the
 * variable PowerShell computes its default.
 */
export function windowsPowerShellEnv(env) {
  return Object.fromEntries(Object.entries(env).filter(([key]) => key.toUpperCase() !== 'PSMODULEPATH'))
}

/** Write the token and launch the detached cleanup; never throws. */
export function scheduleRuntimeCleanup(ctx, prefix, options = {}) {
  const fsImpl = ctx.fs
  const token = options.token ?? crypto.randomUUID()
  const tokenFile = runtimeCleanupTokenPath(prefix)
  try {
    mkdirp(path.dirname(tokenFile), { fs: fsImpl })
    fsImpl.writeFileSync(tokenFile, `${token}\n`)
  } catch (error) {
    return { ok: false, scheduled: false, error: error instanceof Error ? error.message : String(error) }
  }
  const plan = runtimeCleanupPlan(prefix, options.pid ?? ctx.pid, token, options)
  const spawnDetached = options.spawnDetached ?? ctx.spawnDetached ?? defaultSpawnDetached
  try {
    fsImpl.writeFileSync(plan.scriptFile, plan.script)
    const child = spawnDetached(plan.command, plan.args, {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      // A working directory inside the prefix would keep it from being removed.
      cwd: os.tmpdir(),
      env: windowsPowerShellEnv(ctx.env ?? process.env),
    })
    if (child && typeof child.on === 'function') child.on('error', () => { /* cleanup is best effort */ })
    if (child && typeof child.unref === 'function') child.unref()
    return { ok: true, scheduled: true, plan, token, removesEmptyPrefix: true }
  } catch (error) {
    return { ok: false, scheduled: false, error: error instanceof Error ? error.message : String(error), plan }
  }
}

/**
 * Evidence that `prefix` is one of our installs. A folder without any of these
 * markers is refused before any change (a wrong --prefix must not delete it).
 */
export function prefixEvidence(ctx, state) {
  const fsImpl = ctx.fs
  if (state !== undefined) return { ok: true, reason: 'install-state.json' }
  if (exists(installStatePath(ctx.prefix), { fs: fsImpl })) return { ok: true, reason: 'install-state.json (damaged)' }
  const harness = path.join(ctx.prefix, 'harness')
  if (exists(path.join(harness, 'active.json'), { fs: fsImpl })) return { ok: true, reason: 'harness/active.json' }
  if (exists(path.join(harness, 'current'), { fs: fsImpl })) return { ok: true, reason: 'harness/current' }
  let entries = []
  try { entries = fsImpl.readdirSync(harness) } catch { entries = [] }
  for (const name of entries) {
    const dir = path.join(harness, name)
    if (exists(path.join(dir, 'scripts', 'lifecycle', 'cli.mjs'), { fs: fsImpl })
      || exists(path.join(dir, 'apps', 'cli', 'lib', 'bin.js'), { fs: fsImpl })
      || exists(path.join(dir, '.dsh-install-complete'), { fs: fsImpl })) {
      return { ok: true, reason: `harness/${name}` }
    }
  }
  for (const name of SHIM_FILES) {
    try {
      const text = fsImpl.readFileSync(path.join(ctx.binDir, name), 'utf8')
      if (isOwnedShimContent(name, text)) return { ok: true, reason: `marked shim ${name}` }
    } catch { /* absent */ }
  }
  return { ok: false, reason: 'no install-state.json, active.json, harness tree or marked launcher found' }
}

function removeEntry(prefix, name, ctx, removed, warnings) {
  const full = path.join(prefix, name)
  const result = pruneStoppedTree(full, { fs: ctx.fs, ...(ctx.retry ?? {}) })
  if (result.removed) removed.push(full)
  else warnings.push(`could not remove ${full}: ${result.error}`)
  return result.removed
}

export async function runUninstall(ctx, options = {}) {
  ctx = normalizeContext(ctx)
  const fsImpl = ctx.fs
  if (!ctx.prefix) return { ok: false, error: 'uninstall: --prefix is required' }
  if (options.purge === true && options.keepData === true) {
    return { ok: false, error: 'uninstall: choose one of --purge or --keep-data; nothing was removed' }
  }
  const prefixDanger = isDangerousTarget(ctx.prefix, { platform: ctx.platform, env: ctx.env, fs: fsImpl })
  if (prefixDanger.dangerous) {
    return { ok: false, error: `uninstall: refusing to remove ${ctx.prefix}: ${prefixDanger.reason}; nothing was removed` }
  }
  const state = readInstallState(ctx.prefix, { fs: fsImpl })
  const prefixExists = exists(ctx.prefix, { fs: fsImpl })
  if (prefixExists) {
    const evidence = prefixEvidence(ctx, state)
    if (!evidence.ok) {
      return { ok: false, error: `uninstall: refusing to remove ${ctx.prefix}: ${evidence.reason}; nothing was removed` }
    }
  }
  const dshHome = ctx.dshHome ?? state?.dshHome
  const wantsPurge = options.purge === true && options.keepData !== true
  const prefixStat = lstatSafe(fsImpl, ctx.prefix)
  const prefixIsLink = prefixStat?.isSymbolicLink() === true
  if (wantsPurge && dshHome) {
    const homeDanger = isDangerousTarget(dshHome, { platform: ctx.platform, env: ctx.env, fs: fsImpl })
    if (homeDanger.dangerous) {
      return { ok: false, error: `uninstall: refusing to purge ${dshHome}: ${homeDanger.reason}; nothing was removed` }
    }
    if (exists(dshHome, { fs: fsImpl })) {
      const homeStat = lstatSafe(fsImpl, dshHome)
      if (homeStat?.isSymbolicLink() === true) {
        let targetStat
        try { targetStat = fsImpl.statSync(dshHome) } catch { targetStat = undefined }
        if (targetStat?.isDirectory() === true) {
          const shape = looksLikeHarnessData(fsImpl, dshHome)
          if (!shape.ok) return { ok: false, error: `uninstall: refusing to purge ${dshHome}: ${shape.reason}; nothing was removed` }
        }
      } else if (homeStat?.isDirectory() === true) {
        const shape = looksLikeHarnessData(fsImpl, dshHome)
        if (!shape.ok) return { ok: false, error: `uninstall: refusing to purge ${dshHome}: ${shape.reason}; nothing was removed` }
      } else {
        return { ok: false, error: `uninstall: refusing to purge ${dshHome}: not a directory; nothing was removed` }
      }
    }
  }
  if (prefixIsLink && wantsPurge && typeof dshHome === 'string' && isInsidePath(ctx.prefix, dshHome, ctx.platform)) {
    return { ok: false, error: `uninstall: refusing to purge ${dshHome} through the prefix link ${ctx.prefix}; nothing was removed` }
  }
  const dryRun = ctx.dryRun === true || options.dryRun === true
  const removed = []
  const warnings = []
  const tuiHome = tuiHomeFor(ctx)
  const execInsidePrefix = ctx.platform === 'win32'
    && typeof ctx.node === 'string'
    && isInsidePath(ctx.prefix, ctx.node, ctx.platform)
  const dataInsidePrefix = typeof dshHome === 'string' && isInsidePath(ctx.prefix, dshHome, ctx.platform)
  const taskName = typeof state?.serviceUnit === 'string' && state.serviceUnit !== ''
    ? state.serviceUnit
    : defaultTaskName(ctx.prefix)

  // 0a. Refuse while an update or another uninstall holds the update lock.
  const lockPath = updateLockPath(ctx.prefix)
  const lockHeldByLiveOwner = () => {
    try {
      const owner = JSON.parse(fsImpl.readFileSync(lockPath, 'utf8'))
      return isOwnerAlive(owner, { host: ctx.hostname, now: ctx.now(), isPidAlive: ctx.isPidAlive })
    } catch {
      return false
    }
  }
  if (prefixExists && lockHeldByLiveOwner()) {
    return { ok: false, busy: true, error: 'uninstall: an update or another uninstall holds the lock; nothing was removed' }
  }

  // 0. Purge confirmation: ask once before ANY change. Without the typed word
  //    (or --confirm-purge) nothing is touched and the command fails.
  if (wantsPurge && !dryRun && options.confirmPurge !== true) {
    const prompt = `dsh uninstall: this PERMANENTLY removes ${ctx.prefix}${dshHome ? ` and ${dshHome}` : ''}${tuiHome ? ` and ${tuiHome}` : ''}. Type "purge" to confirm: `
    let answer = ''
    if (typeof options.readConfirmation === 'function') {
      try { answer = await options.readConfirmation(prompt) } catch { answer = '' }
    }
    if (String(answer ?? '').trim() !== 'purge') {
      return { ok: false, aborted: true, error: 'uninstall aborted: typed confirmation \'purge\' not given; nothing was removed' }
    }
  }

  // Dry run: report the plan and change nothing (no service stop, no files).
  if (dryRun) {
    const wouldRemove = []
    if (options.noService !== true) wouldRemove.push(`service ${taskName}`)
    wouldRemove.push(`shims in ${ctx.binDir}`)
    if (ctx.platform === 'win32' && options.updatePath !== false && options.noPath !== true) wouldRemove.push(`User PATH entry ${ctx.binDir}`)
    if (ctx.platform === 'win32') wouldRemove.push('firewall rule Enpoi Harness (dsh)')
    if (state?.tailnet?.enabled === true || Number.isInteger(state?.tailnet?.httpsPort)) wouldRemove.push('our Tailscale serve mapping')
    if (options.keepPrefix !== true) wouldRemove.push(ctx.prefix)
    if (wantsPurge) {
      if (dshHome) wouldRemove.push(dshHome)
      if (tuiHome) wouldRemove.push(tuiHome)
    }
    const wouldKeep = []
    if (!wantsPurge && dshHome) wouldKeep.push(dshHome)
    if (options.keepPrefix === true) wouldKeep.push(ctx.prefix)
    if (execInsidePrefix) wouldKeep.push(path.join(ctx.prefix, 'runtime'))
    return {
      ok: true,
      dryRun: true,
      mode: wantsPurge ? 'purge' : 'keep-data',
      wouldRemove,
      wouldKeep,
      message: `uninstall --dry-run (${wantsPurge ? 'purge' : 'keep-data'}): nothing was removed`,
    }
  }

  let lock
  if (prefixExists) {
    const acquired = acquireLock(lockPath, {
      fs: fsImpl,
      pid: ctx.pid,
      host: ctx.hostname,
      now: ctx.now(),
      isPidAlive: ctx.isPidAlive,
    })
    if (!acquired.ok) {
      return { ok: false, busy: true, holder: acquired.holder, error: 'uninstall: an update or another uninstall holds the lock; nothing was removed' }
    }
    lock = acquired
  }
  try {
  // 1. Service / Scheduled Task + supervisor stop. Attempted even when the
  //    install-state is missing or damaged: the task name is deterministic.
  let service
  if (options.noService === true) {
    // --no-service leaves the task alone, but a running supervisor still blocks
    // file removal: refuse instead of deleting under a live process.
    const adapter = serviceFor(ctx, {
      supervisorScript: path.join(ctx.binDir, SUPERVISOR_LAUNCHER),
      task: typeof state?.serviceUnit === 'string' ? state.serviceUnit : undefined,
    })
    if (adapter.supported && typeof adapter.status === 'function') {
      let status
      try { status = adapter.status() } catch { status = undefined }
      if (status?.running === true) {
        return { ok: false, error: 'uninstall: a supervisor is running for this install; stop it first or omit --no-service; nothing was removed' }
      }
    }
  } else {
    const adapter = serviceFor(ctx, {
      supervisorScript: path.join(ctx.binDir, SUPERVISOR_LAUNCHER),
      task: typeof state?.serviceUnit === 'string' ? state.serviceUnit : undefined,
    })
    if (adapter.supported) {
      service = adapter.uninstall()
      if (service.stillRunning === true) {
        return {
          ok: false,
          error: `uninstall: could not stop the running service/supervisor (${service.error ?? 'still running'}); nothing was removed`,
          service,
        }
      }
      if (service.unknown === true) warnings.push(`could not determine whether the Scheduled Task ${adapter.task} exists: ${service.error ?? 'unknown error'}`)
      else if (service.ok === false) warnings.push(`could not remove the ${adapter.task} Scheduled Task`)
      else if (service.taskRemoved !== false) removed.push(adapter.task)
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
  // 3b. Firewall rule (only our named rule; program rules only for the bundled runtime).
  let firewall
  if (ctx.platform === 'win32') {
    firewall = removeFirewallAccess({
      platform: ctx.platform,
      prefix: ctx.prefix,
      node: typeof state?.node === 'string' ? state.node : ctx.node,
      run: plan => runCommandPlan(ctx, plan),
    })
  }
  // 3c. Tailscale serve mapping recorded by this install (only our own mapping).
  let tailscale
  if (state !== undefined) {
    const capture = ctx.tailscaleCapture ?? ((command, args) => {
      const result = runCommandPlan(ctx, { command, args })
      return result.ok ? result.stdout : undefined
    })
    const runPlan = ctx.tailscaleRunPlan ?? ((plan) => runCommandPlan(ctx, plan))
    try {
      tailscale = releaseTailscaleExposure({
        platform: ctx.platform,
        env: ctx.env,
        prefix: ctx.prefix,
        state,
        binary: ctx.tailscaleBinary,
        capture,
        runPlan,
      })
      if (tailscale.released === true) removed.push(`tailscale serve :${String(tailscale.httpsPort)}`)
      else if (tailscale.message !== undefined) warnings.push(tailscale.message)
    } catch (error) {
      tailscale = { ok: false, error: error instanceof Error ? error.message : String(error) }
      warnings.push(`tailnet: ${tailscale.error}`)
    }
  }
  // 4. Prefix removal (retries on Windows open-file locks). When running on
  //    Windows from the bundled `<prefix>\runtime\node\...\node.exe`, Windows
  //    cannot delete the active executable; remove every sibling entry under
  //    `<prefix>` and schedule a detached cleanup of `<prefix>\runtime` after
  //    this process exits. When DSH_HOME lives inside the prefix and data is
  //    kept, preserve the subtree that holds it.
  let prefixRemoved = false
  let prefixError
  let runtimeCleanup
  let prefixKeptForData = false
  if (options.keepPrefix !== true && exists(ctx.prefix, { fs: fsImpl })) {
    const keepTop = dataInsidePrefix && !wantsPurge
      ? path.relative(path.resolve(ctx.prefix), path.resolve(dshHome)).split(/[\\/]/u)[0]
      : undefined
    if (prefixIsLink) {
      // Remove the link/junction itself only; never follow it into its target.
      const result = pruneStoppedTree(ctx.prefix, { fs: fsImpl, ...(ctx.retry ?? {}) })
      prefixRemoved = result.removed
      if (!result.removed) {
        prefixError = result.error
        warnings.push(`could not remove the prefix link ${ctx.prefix}: ${result.error}`)
      } else {
        removed.push(ctx.prefix)
      }
    } else if (keepTop === '') {
      prefixKeptForData = true
      warnings.push(`kept ${ctx.prefix} because DSH_HOME is the prefix itself`)
    } else if (execInsidePrefix || keepTop !== undefined) {
      let entries = []
      try { entries = fsImpl.readdirSync(ctx.prefix) } catch { entries = [] }
      let failed
      for (const name of entries) {
        if (execInsidePrefix && name.toLowerCase() === 'runtime') continue
        if (keepTop !== undefined && name.toLowerCase() === keepTop.toLowerCase()) continue
        const full = path.join(ctx.prefix, name)
        const r = pruneStoppedTree(full, { fs: fsImpl, ...(ctx.retry ?? {}) })
        if (!r.removed) failed = r.error
      }
      if (failed !== undefined) {
        prefixError = failed
        warnings.push(`could not remove ${ctx.prefix}: ${failed} (stop running dsh processes and retry, or remove it manually)`)
      } else {
        prefixRemoved = keepTop === undefined && !execInsidePrefix
        if (keepTop !== undefined) {
          prefixKeptForData = true
          warnings.push(`kept ${path.join(ctx.prefix, keepTop)} because DSH_HOME lives inside the prefix`)
        }
        if (execInsidePrefix) {
          removed.push(path.join(ctx.prefix, '* (except active runtime/node)'))
          runtimeCleanup = scheduleRuntimeCleanup(ctx, ctx.prefix)
          if (runtimeCleanup.ok) {
            warnings.push(`kept ${path.join(ctx.prefix, 'runtime')} because the running node.exe lives inside it; it and the empty prefix will be removed automatically after this process exits`)
          } else {
            warnings.push(`kept ${path.join(ctx.prefix, 'runtime')} because the running node.exe lives inside it; automatic cleanup could not be scheduled (${runtimeCleanup.error}); delete it manually after exit`)
          }
        }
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
  // 5. User data (only with a confirmed --purge).
  let dataRemoved = false
  let tuiRemoved = false
  if (wantsPurge) {
    if (dshHome && exists(dshHome, { fs: fsImpl })) {
      const result = pruneStoppedTree(dshHome, { fs: fsImpl, ...(ctx.retry ?? {}) })
      dataRemoved = result.removed
      if (result.removed) removed.push(dshHome)
      else warnings.push(`could not remove ${dshHome}: ${result.error}`)
    } else if (dshHome && dataInsidePrefix && prefixRemoved) {
      dataRemoved = true
    }
    if (tuiHome && path.basename(tuiHome) === TUI_HOME_DIR && exists(tuiHome, { fs: fsImpl })) {
      const result = pruneStoppedTree(tuiHome, { fs: fsImpl, ...(ctx.retry ?? {}) })
      tuiRemoved = result.removed
      if (result.removed) removed.push(tuiHome)
      else warnings.push(`could not remove ${tuiHome}: ${result.error}`)
    }
  }
  return {
    ok: prefixError === undefined,
    removed,
    warnings,
    prefixRemoved,
    prefixError,
    prefixKeptForData,
    dataRemoved,
    tuiRemoved,
    dshHomePreserved: wantsPurge ? !dataRemoved : true,
    service,
    path: pathResult,
    firewall,
    tailscale,
    runtimeCleanup,
  }
  } finally {
    if (lock?.ok) releaseLock(lockPath, lock.owner, { fs: fsImpl })
  }
}
