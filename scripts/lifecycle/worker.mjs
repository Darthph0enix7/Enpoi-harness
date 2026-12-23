/**
 * Windows worker lifecycle: a headless peer worker (`dsh --profile worker`)
 * runs under its own hidden supervisor + Scheduled Task, recorded in
 * `install-state.json` `workers[]` exactly like the POSIX worker's unit.
 * POSIX delegates to the systemd worker (`apps/cli/src/worker.ts`).
 */
import cryptoModule from 'node:crypto'
import fsDefault from 'node:fs'
import path from 'node:path'
import { exists, mkdirp, readJson } from './adapters/fs.mjs'
import {
  buildTaskInstallPlan,
  defaultTaskName,
  deleteTaskPlan,
  endTaskPlan,
  queryTaskPlan,
  runTaskPlan,
  readSupervisorState,
  restartRequestPath,
  stopRequestPath,
  writeRestartRequest,
  writeStopRequest,
} from './adapters/service.mjs'
import { readInstallState, writeInstallState } from './state.mjs'
import { normalizeContext } from './install.mjs'
import { runCommandPlan } from './core.mjs'
import { SUPERVISOR_LAUNCHER, SUPERVISOR_VBS } from './shims.mjs'

export const WORKER_DEFAULT_PORT = 3290
export const WORKER_DEFAULT_UNIT = 'enpoi-worker.service'
export const WORKER_DEFAULT_ALIAS = 'hub'
export const WORKER_DEFAULT_PEER = 'jarvis-controller'
export const WORKER_DEFAULT_CAPS = ['read', 'search', 'write', 'shell']

export function workerTaskName(prefix, home) {
  return defaultTaskName(`${prefix}|${home}`).replace(/^dsh-web-/, 'dsh-worker-')
}

export function workerHomeDefault(env = process.env, homedir) {
  return path.join(env.USERPROFILE ?? homedir ?? process.env.HOME ?? '.', '.dsh-worker')
}

/** Task plan that starts the worker supervisor in worker mode (shared XML builder). */
export function workerTaskPlan(options) {
  const task = options.task ?? workerTaskName(options.prefix, options.home)
  const args = [
    '--prefix', options.prefix,
    '--dsh-home', options.home,
    '--port', String(options.port),
    '--worker',
  ]
  const supervisorScript = options.supervisorScript
  const vbsIndex = typeof supervisorScript === 'string' ? Math.max(supervisorScript.lastIndexOf('/'), supervisorScript.lastIndexOf('\\')) : -1
  const supervisorVbs = typeof supervisorScript !== 'string'
    ? undefined
    : vbsIndex === -1 ? SUPERVISOR_VBS : `${supervisorScript.slice(0, vbsIndex + 1)}${SUPERVISOR_VBS}`
  const command = supervisorVbs === undefined ? options.node : (options.wscript ?? 'wscript.exe')
  const commandArgs = supervisorVbs === undefined
    ? [options.supervisorScript, ...args]
    : ['//B', '//Nologo', supervisorVbs, ...args]
  return buildTaskInstallPlan({
    ...options,
    task,
    command,
    args: commandArgs,
    description: options.description ?? `Enpoi Harness hidden worker supervisor (${task})`,
  })
}

export function parseWorkerOptions(args, options = {}) {
  const parsed = {
    home: options.home ?? workerHomeDefault(options.env),
    port: WORKER_DEFAULT_PORT,
    unit: WORKER_DEFAULT_UNIT,
    alias: WORKER_DEFAULT_ALIAS,
    peer: WORKER_DEFAULT_PEER,
    caps: [...WORKER_DEFAULT_CAPS],
    chains: ['free'],
    models: ['*'],
    allowPaid: false,
    cwd: undefined,
    sourceProfile: undefined,
    releaseProfile: undefined,
    token: undefined,
    force: false,
    noStart: false,
    deferRestart: false,
    now: false,
    purge: false,
    rewritePairings: false,
  }
  const valueFlags = new Set(['--home', '--port', '--unit', '--alias', '--peer', '--caps', '--chains', '--models', '--cwd', '--source-profile', '--release-profile', '--token'])
  let command = 'status'
  for (let index = 0; index < args.length; index += 1) {
    const token = args[index]
    if (valueFlags.has(token)) {
      const value = args[index + 1]
      index += 1
      if (value === undefined) continue
      if (token === '--home') parsed.home = value
      else if (token === '--port') parsed.port = Number(value)
      else if (token === '--unit') parsed.unit = value
      else if (token === '--alias') parsed.alias = value
      else if (token === '--peer') parsed.peer = value
      else if (token === '--caps') parsed.caps = value.split(',').filter(Boolean)
      else if (token === '--chains') parsed.chains = value.split(',').filter(Boolean)
      else if (token === '--models') parsed.models = value.split(',').filter(Boolean)
      else if (token === '--cwd') parsed.cwd = value
      else if (token === '--source-profile') parsed.sourceProfile = value
      else if (token === '--release-profile') parsed.releaseProfile = value
      else if (token === '--token') parsed.token = value
      continue
    }
    if (token === '--allow-paid') { parsed.allowPaid = true; continue }
    if (token === '--force') { parsed.force = true; continue }
    if (token === '--no-start') { parsed.noStart = true; continue }
    if (token === '--defer-restart') { parsed.deferRestart = true; continue }
    if (token === '--now') { parsed.now = true; continue }
    if (token === '--purge') { parsed.purge = true; continue }
    if (token === '--rewrite-pairings') { parsed.rewritePairings = true; continue }
    if (token === '--all') { parsed.all = true; continue }
    if (token.startsWith('--')) continue
    command = token
  }
  parsed.cwd = parsed.cwd ?? path.join(parsed.home, 'work')
  parsed.home = path.resolve(parsed.home)
  return { command, options: parsed }
}

export function workerBinArgs(options) {
  return [
    options.bin,
    '--profile', 'worker',
    '--patch', path.join(options.home, 'worker.overlay.yml'),
    '--peer-port', String(options.port),
  ]
}

function ensurePrivateDir(ctx, dir) {
  mkdirp(dir, { fs: ctx.fs })
}

function ensureToken(ctx, options) {
  const file = path.join(options.home, 'hub.bearer')
  if (exists(file, { fs: ctx.fs })) {
    const existing = ctx.fs.readFileSync(file, 'utf8').trim()
    if (existing !== '') return existing
  }
  const token = options.token ?? cryptoModule.randomBytes(32).toString('hex')
  ctx.fs.writeFileSync(file, `${token}\n`, { mode: 0o600 })
  return token
}

/** Write a minimal pairings.yaml once (unless --rewrite-pairings). */
function ensurePairings(ctx, options, token) {
  const file = path.join(options.home, 'pairings.yaml')
  if (exists(file, { fs: ctx.fs }) && !options.rewritePairings) return
  const host = ctx.hostname ?? 'this-host'
  const yaml = [
    'version: 1',
    `device: "${host.replaceAll('"', '\\"')}-${options.alias.replaceAll('"', '\\"')}"`,
    'pairings:',
    `  - alias: ${options.alias}`,
    `    peer: ${options.peer}`,
    '    exposure: debug',
    '    debug: false',
    `    inboundToken: ${token}`,
    '    create:',
    '      freshOnly: true',
    `      cwd: ${options.cwd}`,
    '    worker:',
    '      allowedCapabilities:',
    ...options.caps.map(cap => `        - ${cap}`),
    '      maxLimits:',
    '        maxSteps: 40',
    '        maxToolCalls: 100',
    '        maxWallMs: 1800000',
    '        maxTotalTokens: 400000',
    '    routing:',
    '      allowChains:',
    ...options.chains.map(chain => `        - ${chain}`),
    '      allowModels:',
    ...options.models.map(model => `        - "${model}"`),
    `      requireZeroPrice: ${options.allowPaid ? 'false' : 'true'}`,
    '',
  ].join('\n')
  ctx.fs.writeFileSync(file, yaml, { mode: 0o600 })
}

function ensureOverlay(ctx, options) {
  const file = path.join(options.home, 'worker.overlay.yml')
  if (!exists(file, { fs: ctx.fs })) ctx.fs.writeFileSync(file, '[]\n')
}

/** Seed the worker profile from the live Web profile via scripts/worker-profile.mjs. */
function seedWorkerProfile(ctx, options) {
  const state = readInstallState(ctx.prefix, { fs: ctx.fs })
  const treeRoot = ctx.treeRoot ?? path.join(ctx.prefix, 'harness', state?.harnessDir ?? state?.version ?? 'current')
  const script = path.join(treeRoot, 'scripts', 'worker-profile.mjs')
  const releaseProfile = options.releaseProfile ?? path.join(treeRoot, 'profile', 'web')
  const sourceProfile = options.sourceProfile ?? path.join(state?.dshHome ?? ctx.dshHome, 'profiles', 'web')
  if (!exists(script, { fs: ctx.fs })) return { ok: false, skipped: true, reason: `missing ${script}` }
  if (!exists(sourceProfile, { fs: ctx.fs })) return { ok: true, skipped: true, reason: `source profile ${sourceProfile} absent` }
  const args = [script, '--home', options.home, '--source', sourceProfile, '--release-profile', releaseProfile, '--name', 'worker', '--refresh']
  const result = typeof ctx.run === 'function'
    ? ctx.run(ctx.node, args)
    : (typeof ctx.runPlan === 'function' ? ctx.runPlan({ command: ctx.node, args }) : { ok: true, recorded: true })
  const ok = typeof result === 'number' ? result === 0 : (result?.ok !== false)
  return { ok, command: ctx.node, args }
}

function readWorkers(prefix, ctx) {
  const state = readInstallState(prefix, { fs: ctx.fs })
  return Array.isArray(state?.workers) ? state.workers : []
}

function recordWorker(ctx, entry) {
  const state = readInstallState(ctx.prefix, { fs: ctx.fs }) ?? {}
  const others = (Array.isArray(state.workers) ? state.workers : []).filter(worker => path.resolve(worker.home) !== path.resolve(entry.home))
  others.push(entry)
  const next = { ...state, workers: others }
  writeInstallState(ctx.prefix, next, { fs: ctx.fs, now: ctx.now() })
  return next
}

function forgetWorker(ctx, home) {
  const state = readInstallState(ctx.prefix, { fs: ctx.fs }) ?? {}
  const others = (Array.isArray(state.workers) ? state.workers : []).filter(worker => path.resolve(worker.home) !== path.resolve(home))
  const next = { ...state, workers: others }
  writeInstallState(ctx.prefix, next, { fs: ctx.fs, now: ctx.now() })
  return next
}

function activeJobs(jobHome, ctx = {}) {
  const fsImpl = ctx.fs ?? fsDefault
  try {
    const parsed = JSON.parse(fsImpl.readFileSync(path.join(jobHome, 'peer-job-bindings.json'), 'utf8'))
    const now = Date.now()
    return (parsed.bindings ?? []).filter(binding => binding.settled !== true && binding.revoked !== true
      && typeof binding.expiresAt === 'number' && binding.expiresAt > now).length
  } catch {
    return 0
  }
}

function taskOptionsFor(ctx, options) {
  const state = readInstallState(ctx.prefix, { fs: ctx.fs })
  return {
    task: options.unit && /^dsh-worker-/.test(options.unit) ? options.unit : workerTaskName(ctx.prefix, options.home),
    node: ctx.node,
    prefix: ctx.prefix,
    home: options.home,
    port: options.port,
    supervisorScript: path.join(ctx.binDir, SUPERVISOR_LAUNCHER),
    state,
  }
}

function deployWorkerTask(ctx, options, { start = true } = {}) {
  const plan = workerTaskPlan(taskOptionsFor(ctx, options))
  let created
  try {
    created = runCommandPlan(ctx, plan)
  } finally {
    plan.cleanup?.()
  }
  if (!created.ok) return { ok: false, error: `could not create worker task ${plan.task}`, plan, created }
  const record = { home: options.home, unit: plan.task, port: options.port }
  recordWorker(ctx, record)
  if (start && !options.noStart) {
    const started = runCommandPlan(ctx, runTaskPlan(plan.task))
    return { ok: started.ok, task: plan.task, record, plans: [plan, runTaskPlan(plan.task)] }
  }
  return { ok: true, task: plan.task, record, plans: [plan] }
}

function installWorker(ctx, options) {
  ensurePrivateDir(ctx, options.home)
  ensurePrivateDir(ctx, path.join(options.home, 'profiles'))
  ensurePrivateDir(ctx, path.join(options.home, 'worker-secrets'))
  ensurePrivateDir(ctx, path.join(options.home, 'peer-exports'))
  ensurePrivateDir(ctx, options.cwd)
  const token = ensureToken(ctx, options)
  const seed = seedWorkerProfile(ctx, options)
  ensurePairings(ctx, options, token)
  ensureOverlay(ctx, options)
  const deployed = deployWorkerTask(ctx, options)
  if (!deployed.ok) return { ok: false, error: deployed.error ?? 'worker task deploy failed', seed }
  return {
    ok: true,
    command: 'install',
    home: options.home,
    task: deployed.task,
    unit: deployed.task,
    port: options.port,
    tokenFile: path.join(options.home, 'hub.bearer'),
    seed,
    plans: deployed.plans,
  }
}

function statusWorker(ctx, options) {
  const entry = readWorkers(ctx.prefix, ctx).find(worker => path.resolve(worker.home) === options.home)
  const task = entry?.unit ?? workerTaskName(ctx.prefix, options.home)
  const query = runCommandPlan(ctx, queryTaskPlan(task))
  const supervisor = readSupervisorState(options.home)
  const running = Boolean(supervisor && supervisor.status === 'running')
  return {
    ok: query.ok || running,
    command: 'status',
    home: options.home,
    unit: task,
    port: entry?.port ?? options.port,
    running,
    supervisor,
    jobs: activeJobs(options.home, ctx),
  }
}

function restartWorker(ctx, options) {
  if (activeJobs(options.home, ctx) > 0 && !options.force && !options.now) {
    return { ok: true, command: 'restart', deferred: true, home: options.home, message: 'active jobs; restart deferred (pass --now/--force)' }
  }
  const supervisor = readSupervisorState(options.home)
  if (supervisor && typeof supervisor.pid === 'number') {
    const payload = writeRestartRequest(options.home, { now: ctx.now(), reason: 'dsh worker restart', unit: options.unit })
    return { ok: true, command: 'restart', home: options.home, via: 'supervisor', request: payload }
  }
  const task = taskOptionsFor(ctx, options).task
  const result = runCommandPlan(ctx, runTaskPlan(task))
  return { ok: result.ok, command: 'restart', home: options.home, via: 'schtasks', task }
}

function reseedWorker(ctx, options, { allowDefer = false } = {}) {
  if (activeJobs(options.home, ctx) > 0 && !options.force) {
    return { ok: allowDefer, command: 'reseed', deferred: true, home: options.home }
  }
  ensurePrivateDir(ctx, options.home)
  const token = ensureToken(ctx, options)
  const seed = seedWorkerProfile(ctx, options)
  ensurePairings(ctx, options, token)
  ensureOverlay(ctx, options)
  const deployed = deployWorkerTask(ctx, options, { start: false })
  if (!deployed.ok) return { ok: false, command: 'reseed', error: deployed.error, seed }
  if (options.noStart || options.deferRestart) return { ok: true, command: 'reseed', home: options.home, deferred: true, seed }
  const restarted = restartWorker(ctx, { ...options, now: true })
  return { ok: restarted.ok, command: 'reseed', home: options.home, task: deployed.task, seed, restart: restarted }
}

function uninstallWorker(ctx, options) {
  const entry = readWorkers(ctx.prefix, ctx).find(worker => path.resolve(worker.home) === options.home)
  const task = entry?.unit ?? workerTaskName(ctx.prefix, options.home)
  writeStopRequest(options.home, { now: ctx.now(), reason: 'dsh worker uninstall' })
  const plans = [stopRequestPath(options.home)]
  const supervisor = readSupervisorState(options.home)
  if (supervisor && typeof supervisor.pid === 'number') {
    runCommandPlan(ctx, { via: 'taskkill', command: 'taskkill.exe', args: ['/PID', String(supervisor.pid), '/T', '/F'] })
    plans.push(`taskkill ${String(supervisor.pid)}`)
  }
  runCommandPlan(ctx, endTaskPlan(task))
  const deleted = runCommandPlan(ctx, deleteTaskPlan(task))
  plans.push(deleteTaskPlan(task))
  forgetWorker(ctx, options.home)
  let purged = false
  if (options.purge && exists(options.home, { fs: ctx.fs })) {
    const { pruneStoppedTree } = ctx.fsAdapter ?? {}
    if (pruneStoppedTree) purged = pruneStoppedTree(options.home, { fs: ctx.fs }).removed
    else {
      try { ctx.fs.rmSync(options.home, { recursive: true, force: true }); purged = true } catch { /* locked */ }
    }
  }
  return { ok: true, command: 'uninstall', home: options.home, unit: task, taskDeleted: deleted.ok, purged, plans }
}

function reconcileWorkers(ctx, baseOptions) {
  const workers = readWorkers(ctx.prefix, ctx)
  const results = []
  for (const entry of workers) {
    const options = { ...baseOptions, home: path.resolve(entry.home), port: entry.port ?? baseOptions.port, unit: entry.unit }
    const result = reseedWorker(ctx, options, { allowDefer: true })
    results.push({ home: entry.home, ok: result.ok, deferred: result.deferred === true })
  }
  return { ok: results.every(result => result.ok), command: 'reconcile', workers: results }
}

/**
 * Run one `worker` lifecycle command.
 * @returns {{ok: boolean, delegated?: boolean, ...}}
 */
export async function runWorkerCommand(ctx, args, options = {}) {
  ctx = normalizeContext(ctx)
  if (ctx.platform !== 'win32') {
    return {
      ok: false,
      delegated: true,
      manager: ctx.platform === 'darwin' ? 'launchd' : 'systemd',
      message: 'worker services on POSIX are managed by systemd/launchd; use `dsh worker` with the POSIX service adapter',
    }
  }
  if (args[0] === undefined || args[0] === 'help' || args[0] === '-h' || args[0] === '--help') {
    return {
      ok: true,
      command: 'help',
      usage: 'Usage: dsh worker <install|adopt|status|reseed|restart|uninstall|reconcile> [--home DIR] [--port N] [--force] [--no-start] [--defer-restart] [--now] [--purge] [--all]',
    }
  }
  const { command, options: parsed } = parseWorkerOptions(args, { env: ctx.env, homedir: ctx.homedir })
  const state = readInstallState(ctx.prefix, { fs: ctx.fs })
  if (state === undefined) return { ok: false, error: `worker: no readable install-state.json under ${ctx.prefix}` }
  parsed.home = path.resolve(parsed.home)
  switch (command) {
    case 'install': return installWorker(ctx, parsed)
    case 'adopt': {
      const task = taskOptionsFor(ctx, parsed).task
      const query = runCommandPlan(ctx, queryTaskPlan(task))
      if (!query.ok && !exists(parsed.home, { fs: ctx.fs })) return { ok: false, command: 'adopt', error: `worker task ${task} and home ${parsed.home} do not exist` }
      recordWorker(ctx, { home: parsed.home, unit: task, port: parsed.port })
      return { ok: true, command: 'adopt', home: parsed.home, unit: task, port: parsed.port }
    }
    case 'status': return statusWorker(ctx, parsed)
    case 'restart': return restartWorker(ctx, parsed)
    case 'reseed': return reseedWorker(ctx, parsed)
    case 'uninstall': return uninstallWorker(ctx, parsed)
    case 'reconcile': return reconcileWorkers(ctx, parsed)
    default: return { ok: false, error: `worker: unknown command ${JSON.stringify(command)}` }
  }
}

export { exists, readJson }
