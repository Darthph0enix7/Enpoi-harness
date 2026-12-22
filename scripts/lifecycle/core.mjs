/**
 * Shared engine helpers: path resolution, tree staging/validation, backups,
 * health proof and service adapter construction.
 */
import crypto from 'node:crypto'
import fsDefault from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createEnv } from './adapters/env.mjs'
import {
  copyTree,
  dirSize,
  exists,
  listDir,
  mkdirp,
  readJson,
  rmWithRetry,
  writeFileAtomic,
  writeJsonAtomic,
} from './adapters/fs.mjs'
import { httpHealth, httpReachable } from './adapters/net.mjs'
import { createServiceAdapter } from './adapters/service.mjs'
import { resolveActiveTree } from './pointer.mjs'
import { INSTALL_COMPLETE_MARKER, harnessDir, readInstallState, writeInstallState } from './state.mjs'

export function resolveEnginePaths(options = {}) {
  const env = createEnv({
    platform: options.platform,
    arch: options.arch,
    env: options.env,
    homedir: options.homedir,
  })
  const state = options.prefix ? readInstallState(options.prefix) : undefined
  const prefix = options.prefix ?? env.defaults.prefix
  const dshHome = options.dshHome ?? (options.env?.DSH_HOME || state?.dshHome || env.defaults.dshHome)
  const binDir = options.binDir ?? state?.binDir ?? path.join(prefix, 'bin')
  const treeRoot = options.treeRoot ?? process.cwd()
  return { env, platform: env.platform, arch: env.arch, prefix, dshHome, binDir, treeRoot, state }
}

export function readTreePackage(treeDir) {
  const pkg = readJson(path.join(treeDir, 'package.json'))
  return pkg && typeof pkg === 'object' ? pkg : undefined
}

export function readTreeVersion(treeDir) {
  const pkg = readTreePackage(treeDir)
  return typeof pkg?.version === 'string' && pkg.version !== '' ? pkg.version : undefined
}

export function validateTree(treeDir, options = {}) {
  const fsImpl = options.fs ?? fsDefault
  const checks = {
    dir: exists(treeDir, { fs: fsImpl }),
    packageJson: exists(path.join(treeDir, 'package.json'), { fs: fsImpl }),
    cliBin: exists(path.join(treeDir, 'apps', 'cli', 'lib', 'bin.js'), { fs: fsImpl }),
    complete: options.requireMarker === false ? true : exists(path.join(treeDir, INSTALL_COMPLETE_MARKER), { fs: fsImpl }),
  }
  const ok = Object.values(checks).every(Boolean)
  return { ok, checks }
}

/**
 * Copy a source tree into a staging directory and write the completion marker.
 * The stage is always a real directory (symlinks dereferenced) so a Windows
 * extraction never depends on Developer Mode.
 */
export function stageTree(sourceTree, stageDir, options = {}) {
  const fsImpl = options.fs ?? fsDefault
  const valid = validateTree(sourceTree, { fs: fsImpl, requireMarker: false })
  if (!valid.ok) {
    return { ok: false, error: `source tree is incomplete: ${JSON.stringify(valid.checks)}`, checks: valid.checks }
  }
  if (exists(stageDir, { fs: fsImpl })) rmWithRetry(stageDir, { fs: fsImpl })
  mkdirp(path.dirname(stageDir), { fs: fsImpl })
  const copied = copyTree(sourceTree, stageDir, { fs: fsImpl, dereference: options.dereference !== false })
  writeFileAtomic(path.join(stageDir, INSTALL_COMPLETE_MARKER), `${new Date(options.now ?? Date.now()).toISOString()}\n`, { fs: fsImpl })
  return { ok: true, stageDir, skippedLinks: copied?.skipped ?? [] }
}

export function sha256FileText(file, options = {}) {
  const fsImpl = options.fs ?? fsDefault
  return crypto.createHash('sha256').update(fsImpl.readFileSync(file)).digest('hex')
}

/**
 * Create the pre-update backup directory `harness/.backup-<stamp>` with the
 * install state, pointer and the small per-device profile settings, and
 * return the `{version, treeDirName, preparedAt, backupDir, profileDir, files}`
 * record written to `.staged-apply-backup.json`.
 */
export function createBackup(ctx, options = {}) {
  const fsImpl = ctx.fs ?? fsDefault
  const now = options.now ?? Date.now()
  const stamp = options.stamp ?? new Date(now).toISOString().replace(/[-:.TZ]/g, '').slice(0, 15)
  const harness = harnessDir(ctx.prefix)
  const backupDir = path.join(harness, `.backup-${stamp}`)
  const rootDir = path.join(backupDir, 'root')
  mkdirp(rootDir, { fs: fsImpl })
  const profileDir = path.join(ctx.dshHome, 'profiles', 'web')
  const relativeFiles = [
    'harness/install-state.json',
    'harness/active.json',
    'profiles/web/cordis.patch.yml',
    'profiles/web/settings.yaml',
    'profiles/web/providers.yaml',
  ]
  const files = []
  for (const relative of relativeFiles) {
    const live = path.join(ctx.prefix, ...relative.split('/'))
    if (!exists(live, { fs: fsImpl })) continue
    const target = path.join(rootDir, ...relative.split('/'))
    mkdirp(path.dirname(target), { fs: fsImpl })
    fsImpl.copyFileSync(live, target)
    files.push({ path: live, sha256: sha256FileText(live, { fs: fsImpl }), existed: true, relative })
  }
  return {
    version: options.version,
    treeDirName: options.treeDirName ?? options.version,
    preparedAt: new Date(now).toISOString(),
    backupDir,
    profileDir,
    files,
  }
}

/** Restore files recorded by {@link createBackup}. */
export function restoreBackup(prefix, record, options = {}) {
  const fsImpl = options.fs ?? fsDefault
  if (!record || typeof record.backupDir !== 'string') return { restored: [], failed: [] }
  const restored = []
  const failed = []
  for (const entry of record.files ?? []) {
    const relative = entry.relative ?? path.relative(prefix, entry.path ?? '')
    if (!relative || relative.startsWith('..')) continue
    const source = path.join(record.backupDir, 'root', ...String(relative).split(/[\\/]/))
    try {
      if (!exists(source, { fs: fsImpl })) continue
      const target = path.join(prefix, ...String(relative).split(/[\\/]/))
      mkdirp(path.dirname(target), { fs: fsImpl })
      fsImpl.copyFileSync(source, target)
      restored.push(target)
    } catch (error) {
      failed.push({ path: entry.path, error: error instanceof Error ? error.message : String(error) })
    }
  }
  return { restored, failed }
}

/** Resolve the active tree and the recorded web port. */
export function activeTreeInfo(prefix, options = {}) {
  const active = resolveActiveTree(prefix, options)
  const state = readInstallState(prefix, options)
  const port = Number.isInteger(state?.webPort) ? state.webPort : 3080
  return { active, state, port }
}

/** Build the platform service adapter for this install. */
export function serviceFor(ctx, options = {}) {
  if (ctx.service !== undefined) return ctx.service
  const treeRoot = ctx.treeRoot ?? activeTreeInfo(ctx.prefix, { fs: ctx.fs }).active?.treePath
  const state = readInstallState(ctx.prefix, { fs: ctx.fs })
  const supervisorScript = options.supervisorScript
    ?? path.join(ctx.binDir, 'dsh-supervisor.mjs')
  return createServiceAdapter({
    platform: ctx.platform,
    node: ctx.node,
    prefix: ctx.prefix,
    dshHome: ctx.dshHome,
    port: options.port ?? state?.webPort ?? 3080,
    profile: options.profile ?? 'web',
    supervisorScript,
    task: state?.serviceUnit && typeof state.serviceUnit === 'string' ? state.serviceUnit : undefined,
    run: ctx.runService,
  })
}

/**
 * Default health proof: the active tree is complete and (when `healthUrl` is
 * given) the web endpoint answers HTTP 200. Injectable for tests.
 */
export async function defaultHealthProof(ctx, options = {}) {
  const fsImpl = ctx.fs ?? fsDefault
  const active = resolveActiveTree(ctx.prefix, { fs: fsImpl, platform: ctx.platform })
  if (active === undefined) return { ok: false, reason: 'no active pointer', checks: {} }
  const valid = validateTree(active.treePath, { fs: fsImpl })
  const checks = { active: true, tree: valid.ok, cli: valid.checks.cliBin }
  if (!valid.ok) return { ok: false, reason: 'tree verification failed', checks }
  if (options.healthUrl) {
    const alive = await (ctx.httpHealth ?? httpHealth)(options.healthUrl, { timeoutMs: options.timeoutMs ?? 1500, fetchImpl: options.fetchImpl })
    checks.http = alive
    if (!alive) return { ok: false, reason: `health probe failed: ${options.healthUrl}`, checks }
  }
  if (typeof options.healthProof === 'function') {
    const custom = await options.healthProof()
    checks.custom = Boolean(custom)
    if (!custom) return { ok: false, reason: 'custom health proof failed', checks }
  }
  return { ok: true, checks }
}


/** Poll a URL until it answers (any status below 500, so 401 counts alive) or the bound elapses. */
export async function waitForHttpAlive(url, options = {}) {
  const timeoutMs = options.timeoutMs ?? 120_000
  const pollMs = options.pollMs ?? 1000
  const now = options.now ?? Date.now
  const sleep = options.sleep ?? ((ms) => new Promise((resolve) => { setTimeout(resolve, ms) }))
  const probe = options.probe ?? ((target) => httpReachable(target, {
    timeoutMs: options.probeTimeoutMs ?? 1500,
    fetchImpl: options.fetchImpl,
  }))
  const deadline = now() + Math.max(0, timeoutMs)
  for (;;) {
    if (await probe(url)) return true
    const remaining = deadline - now()
    if (remaining <= 0) return false
    await sleep(Math.min(pollMs, remaining))
  }
}
/** Summarize an install/update state transition. */
export function treeStats(treeDir, options = {}) {
  const fsImpl = options.fs ?? fsDefault
  return { bytes: dirSize(treeDir, { fs: fsImpl }), files: listDir(treeDir, { fs: fsImpl }).length }
}

export function timestampCompact(now = Date.now()) {
  return new Date(now).toISOString().replace(/[-:.TZ]/g, '').slice(0, 15)
}

export function uniquePath(base, suffix = '') {
  let candidate = `${base}${suffix}`
  let counter = 1
  while (exists(candidate)) {
    candidate = `${base}${suffix}-${counter}`
    counter += 1
  }
  return candidate
}

export function writeStateRecord(ctx, fields) {
  const previous = readInstallState(ctx.prefix, { fs: ctx.fs })
  const merged = { ...(previous ?? {}), ...fields }
  for (const key of ['tailnet', 'workers', 'contextEmbeddings']) {
    if (fields[key] === undefined && previous && previous[key] !== undefined) merged[key] = previous[key]
  }
  return writeInstallState(ctx.prefix, merged, { fs: ctx.fs, now: ctx.now?.() })
}

/**
 * Execute one command plan through the injected runner. Tests pass `runPlan`
 * or `run`; a context without either records the plan as a dry-run success.
 */
export function runCommandPlan(ctx, plan) {
  if (!plan) return { ok: true, skipped: true, plan }
  if (typeof ctx.runPlan === 'function') {
    const result = ctx.runPlan(plan)
    return result && typeof result === 'object' ? result : { ok: result !== false, plan }
  }
  if (typeof ctx.run === 'function') {
    const result = ctx.run(plan.command, plan.args ?? [])
    if (typeof result === 'number') return { ok: result === 0, status: result, plan }
    if (result && typeof result === 'object') return result
    return { ok: true, plan }
  }
  return { ok: true, status: 0, plan, recorded: true }
}

export { os, path, writeJsonAtomic }
