/**
 * Cross-platform install: stage a release tree, switch `harness/active.json`,
 * write `install-state.json`, emit shims (Windows `.cmd`/`.ps1`), update the
 * user PATH on Windows, optionally install the Scheduled Task service, then
 * apply retention.
 */
import fsDefault from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createEnv, userPathPlan } from './adapters/env.mjs'
import {
  copyTree,
  dirSize,
  exists,
  mkdirp,
  renameWithRetry,
  rmWithRetry,
} from './adapters/fs.mjs'
import { resolveActiveTree, switchActive } from './pointer.mjs'
import { seedOrRefreshProfile } from './profile-seed.mjs'
import { emitShims, SUPERVISOR_LAUNCHER } from './shims.mjs'
import {
  envKeepFailed,
  envKeepVersions,
  readInstallState,
  writeInstallState,
} from './state.mjs'
import {
  activeTreeInfo,
  createBackup,
  readTreeVersion,
  runCommandPlan,
  serviceFor,
  stageTree,
  timestampCompact,
  uniquePath,
  validateTree,
  writeStateRecord,
  defaultHealthProof,
} from './core.mjs'
import {
  cleanupStaging,
  pruneBackups,
  pruneCache,
  pruneFailedVersions,
  pruneOldVersions,
} from './retention.mjs'
import { ensureTailscaleExposure } from './tailscale.mjs'
import { ensureFirewallAccess } from './adapters/net.mjs'

export const ENGINE_SCHEMA = 1

/** Validate/normalize a release version directory name. */
export function normalizeVersion(value) {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  if (trimmed === '' || trimmed === '.' || trimmed === '..' || trimmed.includes('/') || trimmed.includes('\\')) return undefined
  return trimmed
}

/** Fill defaults on a caller-supplied engine context (tests inject partials). */
export function normalizeContext(options = {}) {
  const env = createEnv({
    platform: options.platform,
    arch: options.arch,
    env: options.env,
    homedir: options.homedir,
  })
  const prefix = options.prefix
  const recorded = prefix ? readInstallState(prefix, { fs: options.fs }) : undefined
  const dshHome = options.dshHome ?? (options.env?.DSH_HOME || recorded?.dshHome || env.defaults.dshHome)
  const binDir = options.binDir ?? (typeof recorded?.binDir === 'string' && recorded.binDir !== '' ? recorded.binDir : (prefix ? path.join(prefix, 'bin') : env.defaults.binDir))
  return {
    platform: env.platform,
    arch: env.arch,
    env: options.env ?? process.env,
    fs: options.fs ?? fsDefault,
    node: options.node ?? process.execPath,
    prefix,
    dshHome,
    binDir,
    treeRoot: options.treeRoot,
    dryRun: options.dryRun === true,
    now: options.now ?? Date.now,
    log: options.log ?? (() => {}),
    run: options.run,
    runPlan: options.runPlan,
    service: options.service,
    httpHealth: options.httpHealth,
    fetchImpl: options.fetchImpl,
    downloadImpl: options.downloadImpl,
    pid: options.pid ?? process.pid,
    hostname: options.hostname ?? os.hostname(),
    isPidAlive: options.isPidAlive,
    retry: options.retry,
    spawnDetached: options.spawnDetached,
    tuiHome: options.tuiHome,
    tailscaleBinary: options.tailscaleBinary,
    tailscaleCapture: options.tailscaleCapture,
    tailscaleRunPlan: options.tailscaleRunPlan,
  }
}

/**
 * Install a prebuilt or source tree.
 * @param {object} ctx - engine context (prefix/dshHome/binDir/platform/...).
 * @param {object} options - { sourceTree, version, channel, commit, sourceUrl, noService, noStart, updatePath, keepVersions, keepFailed, healthUrl }
 */
export async function runInstall(ctx, options = {}) {
  ctx = normalizeContext(ctx)
  const fsImpl = ctx.fs
  const prefix = ctx.prefix
  if (!prefix) return { ok: false, error: 'install: --prefix is required' }
  const sourceTree = options.sourceTree ?? options.source
  if (!sourceTree) return { ok: false, error: 'install: a source tree (--source) is required' }
  const sourceValid = validateTree(sourceTree, { fs: fsImpl, requireMarker: false })
  if (!sourceValid.ok) return { ok: false, error: `install: source tree is incomplete (${Object.entries(sourceValid.checks).filter(([, ok]) => !ok).map(([name]) => name).join(', ')})` }
  const version = normalizeVersion(options.version ?? readTreeVersion(sourceTree))
  if (version === undefined) return { ok: false, error: 'install: could not resolve the release version from the source tree' }
  const channel = options.channel ?? 'stable'
  const keepVersions = options.keepVersions ?? envKeepVersions(ctx.env)
  const keepFailed = options.keepFailed ?? envKeepFailed(ctx.env)
  const statePath = path.join(prefix, 'harness', 'install-state.json')
  const noTailnet = options.noTailnet === true || ctx.env?.DSH_NO_TAILNET === '1' || ctx.env?.DSH_NO_TAILNET === 'true'

  if (ctx.dryRun) {
    return {
      ok: true,
      dryRun: true,
      version,
      prefix,
      dshHome: ctx.dshHome,
      binDir: ctx.binDir,
      plan: [
        `stage ${sourceTree} -> ${path.join(prefix, 'harness', '.staging-<pid>')} -> ${path.join(prefix, 'harness', version)}`,
        `write ${path.join(prefix, 'harness', 'active.json')}`,
        `seed/refresh profile/web into ${path.join(ctx.dshHome, 'profiles', 'web')}`,
        `write ${statePath}`,
        `emit shims into ${ctx.binDir}`,
        options.noService ? 'skip service (--no-service)' : 'install Scheduled Task service',
        noTailnet ? 'record tailnet opt-out (--no-tailnet)' : options.noService ? 'skip tailnet exposure (--no-service)' : 'claim the harness tailnet serve entry when Tailscale is available',
        `retention K=${String(keepVersions)} KEEP_FAILED=${String(keepFailed)}`,
      ],
    }
  }

  const harness = path.join(prefix, 'harness')
  mkdirp(harness, { fs: fsImpl })
  // A new install cancels any pending post-uninstall runtime cleanup.
  try { fsImpl.rmSync(path.join(prefix, 'runtime', '.dsh-uninstall-token'), { force: true }) } catch { /* absent */ }
  const previous = resolveActiveTree(prefix, { fs: fsImpl, platform: ctx.platform })
  const previousVersion = previous?.version
  const previousState = readInstallState(prefix, { fs: fsImpl })
  let serviceAdapter
  let previousServiceRunning = false
  let serviceStartedByInstall = false
  const rollbackInstall = (reason, extra = {}) => {
    const warnings = []
    if (previous !== undefined) {
      try {
        switchActive(prefix, { version: previous.version, dir: previous.dir }, {
          fs: fsImpl,
          platform: ctx.platform,
          now: ctx.now(),
          previousVersion: version,
          skipCompatLink: options.skipCompatLink === true,
        })
      } catch (error) {
        warnings.push(`could not switch back to ${previous.version}: ${error instanceof Error ? error.message : String(error)}`)
      }
      if (previousState !== undefined) {
        try { writeInstallState(prefix, previousState, { fs: fsImpl, now: ctx.now() }) } catch { /* best effort */ }
      }
      if (serviceAdapter?.supported === true) {
        try {
          if (previousServiceRunning) {
            const restarted = typeof serviceAdapter.restart === 'function' ? serviceAdapter.restart() : serviceAdapter.start?.()
            if (restarted?.ok === false) warnings.push(`could not restart ${serviceAdapter.task}: ${restarted.error ?? 'restart failed'}`)
          } else if (serviceStartedByInstall && typeof serviceAdapter.stop === 'function') {
            serviceAdapter.stop()
          }
        } catch (error) {
          warnings.push(`could not restore the service state: ${error instanceof Error ? error.message : String(error)}`)
        }
      }
      return {
        ok: false,
        rolledBack: true,
        error: `install: ${reason}; rolled back to ${previous.version}`,
        previousVersion: previous.version,
        version,
        warnings,
        ...extra,
      }
    }
    if (serviceStartedByInstall && serviceAdapter?.supported === true && typeof serviceAdapter.stop === 'function') {
      try { serviceAdapter.stop() } catch { /* best effort */ }
    }
    return {
      ok: false,
      error: `install: ${reason}; the tree was kept at ${targetDir}. Next step: fix the problem, then run \`dsh repair\` or re-run the installer.`,
      nextStep: 'fix the problem, then run `dsh repair` or re-run the installer',
      version,
      warnings,
      ...extra,
    }
  }

  // 1. Stage the tree beside the harness (same volume -> rename is atomic).
  const stagingName = `.staging-${String(ctx.pid)}`
  const stageDir = path.join(harness, stagingName)
  try {
    fsImpl.writeFileSync(`${stageDir}.owner`, `${JSON.stringify({ pid: ctx.pid, host: ctx.hostname, startedAt: new Date(ctx.now()).toISOString() })}\n`)
  } catch { /* owner record is advisory */ }
  let staged
  try {
    staged = stageTree(sourceTree, stageDir, { fs: fsImpl, now: ctx.now() })
  } catch (error) {
    try { rmWithRetry(stageDir, { fs: fsImpl, ...(ctx.retry ?? {}) }) } catch { /* best effort */ }
    return { ok: false, error: `install: could not stage the release tree: ${error instanceof Error ? error.message : String(error)}` }
  }
  if (!staged.ok) return { ok: false, error: `install: ${staged.error}` }

  // 2. Move the completed stage into harness/<version>; replace an existing
  //    same-version tree by renaming it aside (never delete the live target).
  const targetDir = path.join(harness, version)
  const replaced = []
  try {
    if (exists(targetDir, { fs: fsImpl })) {
      const aside = uniquePath(path.join(harness, `${version}.replaced-${timestampCompact(ctx.now())}`))
      renameWithRetry(targetDir, aside, { fs: fsImpl, ...(ctx.retry ?? {}) })
      replaced.push(aside)
    }
    renameWithRetry(stageDir, targetDir, { fs: fsImpl, ...(ctx.retry ?? {}) })
  } catch (error) {
    return { ok: false, error: `install: could not move staged tree into place: ${error instanceof Error ? error.message : String(error)}` }
  }
  try { fsImpl.rmSync(`${stageDir}.owner`, { force: true }) } catch { /* best effort */ }

  // 3. Authoritative pointer + best-effort compatibility link.
  const switched = switchActive(prefix, { version, dir: version }, {
    fs: fsImpl,
    platform: ctx.platform,
    now: ctx.now(),
    previousVersion: previousVersion === undefined ? undefined : previousVersion,
    skipCompatLink: options.skipCompatLink === true,
  })

  // 3b. Seed/refresh the user profile from this tree's shipped profile/web.
  // Windows installs run no pnpm step, so the profile (manifest, patch
  // template, skills/skins, and the symlink-free node_modules runtime deps)
  // is copied here; refresh preserves operator state and merges manifest
  // dependencies/bundles additively.
  const profileSeed = seedOrRefreshProfile({
    shippedDir: path.join(targetDir, 'profile', 'web'),
    dshHome: ctx.dshHome,
    fs: fsImpl,
    log: (message) => ctx.log(`profile seed: ${message}`),
    warn: (message) => ctx.log(`profile seed: ${message}`),
    now: ctx.now(),
    pid: ctx.pid,
    skip: options.skipProfileSeed === true,
  })

  // 4. Bin shims (Windows) — always emitted so a version switch never breaks them.
  const shims = emitShims(ctx.binDir, prefix, { fs: fsImpl, pid: ctx.pid, node: ctx.node })

  // 5. Optional PATH update (Windows User PATH via PowerShell; no setx).
  let pathResult = { updated: false, skipped: true }
  if (ctx.platform === 'win32' && options.updatePath !== false && options.noPath !== true) {
    const plan = userPathPlan('add', ctx.binDir, { platform: ctx.platform })
    pathResult = { updated: true, plan: runCommandPlan(ctx, plan) }
  }

  // 6. Service (Scheduled Task on Windows).
  let serviceResult
  let serviceUnit = previousState?.serviceUnit ?? null
  if (options.noService === true) {
    serviceResult = { ok: true, skipped: true, reason: '--no-service' }
    serviceUnit = previousState?.serviceUnit ?? null
  } else {
    const port = options.webPort ?? previousState?.webPort ?? 3080
    const adapter = serviceFor(ctx, {
      supervisorScript: path.join(ctx.binDir, SUPERVISOR_LAUNCHER),
      port,
    })
    serviceAdapter = adapter
    if (!adapter.supported) {
      serviceResult = { ok: true, delegated: true, message: adapter.manager ? `service delegated to ${adapter.manager}` : 'service not managed by this engine on this platform' }
    } else {
      if (previous !== undefined && typeof adapter.status === 'function') {
        try { previousServiceRunning = adapter.status()?.running === true } catch { previousServiceRunning = false }
      }
      const installed = adapter.install({ noStart: options.noStart === true })
      serviceResult = { ok: installed.ok, task: adapter.task, ...installed }
      serviceUnit = adapter.task
      if (!installed.ok) {
        return rollbackInstall(`could not install the ${adapter.task} Scheduled Task${installed.error ? `: ${installed.error}` : ''}`, { service: serviceResult })
      }
      serviceStartedByInstall = options.noStart !== true
    }
  }

  // 7. Install state.
  const state = writeStateRecord(ctx, {
    schema: ENGINE_SCHEMA,
    mode: 'install',
    platform: ctx.platform,
    arch: ctx.arch,
    prefix,
    version,
    harnessDir: version,
    commit: options.commit ?? '',
    channel,
    ref: channel,
    source: options.sourceKind ?? 'prebuilt',
    sourceUrl: options.sourceUrl ?? '',
    profile: 'web',
    profileSource: '',
    profileRef: '',
    profileRefDerived: false,
    binDir: ctx.binDir,
    dshHome: ctx.dshHome,
    node: ctx.node,
    nodeOrigin: options.nodeOrigin ?? 'managed',
    pnpm: options.pnpm ?? '',
    serviceUnit,
    serviceInstall: options.noService !== true && serviceUnit !== null ? true : false,
    webPort: normalizePort(options.webPort ?? previousState?.webPort),
    ...(noTailnet ? { tailnet: { ...(previousState?.tailnet ?? {}), enabled: false, auto: false } } : {}),
  })

  // 7b. Tailnet exposure through the shared lifecycle code (all platforms).
  // Missing Tailscale is a hint, never a failure; a foreign serve mapping is
  // reported and left untouched.
  let tailscaleResult = { ok: true, skipped: true, status: 'skipped (service install disabled)' }
  if (noTailnet) {
    tailscaleResult = { ok: true, skipped: true, status: 'skipped (tailnet exposure off)' }
  } else if (options.noService !== true) {
    try {
      tailscaleResult = ensureTailscaleExposure({
        platform: ctx.platform,
        env: ctx.env,
        prefix,
        webPort: state.webPort,
        runPlan: ctx.runPlan,
        dryRun: ctx.dryRun,
        noTailnet,
      })
    } catch (error) {
      tailscaleResult = {
        ok: true,
        status: 'manual run needed',
        message: `tailnet: ${error instanceof Error ? error.message : String(error)}`,
      }
    }
  }

  // 7c. Windows Firewall access for paired devices on private networks.
  const firewall = options.noService === true
    ? { ok: true, skipped: true }
    : ensureFirewallAccess({
      platform: ctx.platform,
      prefix,
      node: ctx.node,
      port: state.webPort,
      run: plan => runCommandPlan(ctx, plan),
    })

  // 8. Health proof (structural + optional HTTP/custom).
  let health = { ok: true, checks: {} }
  if (options.healthUrl !== undefined || typeof options.healthProof === 'function' || options.healthProof !== false) {
    health = await defaultHealthProof(ctx, {
      healthUrl: options.healthUrl,
      healthProof: typeof options.healthProof === 'function' ? options.healthProof : undefined,
      timeoutMs: options.healthTimeoutMs,
    })
  }
  if (!health.ok) {
    return rollbackInstall(`health proof failed (${health.reason})`, { health, version })
  }

  // 9. Retention.
  const pruned = {
    versions: pruneOldVersions(ctx, { keep: keepVersions, active: version, previous: previousVersion }),
    failed: pruneFailedVersions(ctx, { keep: keepFailed }),
    backups: pruneBackups(ctx),
    cache: options.pruneCache === false ? { removed: [], freedBytes: 0 } : pruneCache(ctx),
    staging: cleanupStaging(ctx, { now: ctx.now(), isPidAlive: ctx.isPidAlive }),
  }
  // A same-version tree renamed aside during reinstall is superseded; remove
  // it now (best effort; retry/lock failures only warn).
  for (const aside of replaced) {
    try { rmWithRetry(aside, { fs: fsImpl, ...(ctx.retry ?? {}) }) } catch { /* left for clean */ }
  }

  return {
    ok: true,
    version,
    previousVersion,
    prefix,
    dshHome: ctx.dshHome,
    binDir: ctx.binDir,
    activePointer: switched.pointer,
    compatLink: switched.link,
    profileSeed,
    state,
    shims: shims.files,
    service: serviceResult,
    tailscale: tailscaleResult,
    firewall,
    path: pathResult,
    health,
    pruned,
    replaced,
  }
}

export function normalizePort(value) {
  const port = Number(value)
  return Number.isInteger(port) && port >= 1 && port <= 65535 ? port : 3080
}

export { createBackup, activeTreeInfo, dirSize, copyTree, rmWithRetry }
