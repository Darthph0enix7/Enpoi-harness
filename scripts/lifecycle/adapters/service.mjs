/**
 * Service adapter.
 *
 * Windows: a hidden Node supervisor launched by a per-user Scheduled Task
 * (`schtasks.exe`, ONLOGON / on-demand). Stop is a clean control-file request
 * with a `taskkill /T /F` fallback (Job Object / tree kill). Linux/macOS are
 * delegation stubs: the POSIX lifecycle (`install.sh`/`systemd`/`launchd`) or
 * the CLI's own service module owns those units.
 */
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { mkdirp, writeJsonAtomic, readJson } from './fs.mjs'
import { normalizePlatform, quoteWindowsArg } from './env.mjs'
import { SUPERVISOR_VBS } from '../shims.mjs'

/** Deterministic per-prefix Scheduled Task name (case-insensitive prefix). */
export function taskName(prefix, suffix = 'web') {
  const normalized = String(prefix).replaceAll('\\', '/').replace(/\/+$/, '').toLowerCase()
  const hash = crypto.createHash('sha256').update(normalized).digest('hex').slice(0, 12)
  return `dsh-${suffix}-${hash}`
}

export function defaultTaskName(prefix) {
  return taskName(prefix, 'web')
}

function siblingPath(file, name) {
  const index = Math.max(file.lastIndexOf('/'), file.lastIndexOf('\\'))
  return index === -1 ? name : `${file.slice(0, index + 1)}${name}`
}

/** Command that runs the supervisor for one install (hidden via wscript + VBS on Windows). */
export function supervisorCommand(options) {
  const script = options.supervisorScript
  const args = ['--prefix', options.prefix, '--dsh-home', options.dshHome]
  if (options.port !== undefined) args.push('--port', String(options.port))
  if (options.profile !== undefined) args.push('--profile', options.profile)
  const supervisorVbs = options.supervisorVbs ?? (typeof script === 'string' && script !== '' ? siblingPath(script, SUPERVISOR_VBS) : undefined)
  if (supervisorVbs !== undefined) {
    return { command: options.wscript ?? 'wscript.exe', args: ['//B', '//Nologo', supervisorVbs, ...args] }
  }
  return { command: options.node, args: [script, ...args] }
}

/** The `/TR` value for schtasks (quoted command line). */
export function taskRunCommand(options) {
  const { command, args } = supervisorCommand(options)
  return [command, ...args].map(quoteWindowsArg).join(' ')
}

/** Create/replace the logon Scheduled Task. */
export function installTaskPlan(options) {
  const task = options.task ?? defaultTaskName(options.prefix)
  return {
    via: 'schtasks',
    command: 'schtasks.exe',
    args: [
      '/Create',
      '/TN', task,
      '/TR', taskRunCommand(options),
      '/SC', 'ONLOGON',
      '/RL', 'LIMITED',
      '/F',
    ],
  }
}

export function runTaskPlan(task) {
  return { via: 'schtasks', command: 'schtasks.exe', args: ['/Run', '/TN', task] }
}

export function endTaskPlan(task) {
  return { via: 'schtasks', command: 'schtasks.exe', args: ['/End', '/TN', task] }
}

export function queryTaskPlan(task) {
  return { via: 'schtasks', command: 'schtasks.exe', args: ['/Query', '/TN', task, '/FO', 'LIST'] }
}

export function deleteTaskPlan(task) {
  return { via: 'schtasks', command: 'schtasks.exe', args: ['/Delete', '/TN', task, '/F'] }
}

/** Tree kill used as the stop fallback after the control-file request. */
export function stopTreePlan(pid) {
  return { via: 'taskkill', command: 'taskkill.exe', args: ['/PID', String(pid), '/T', '/F'] }
}

/** Launch the supervisor detached and hidden (used when no Scheduled Task exists). */
export function hiddenSupervisorSpawn(options) {
  const { command, args } = supervisorCommand(options)
  return { command, args, options: { detached: true, stdio: 'ignore', windowsHide: true } }
}

export function supervisorStatePath(dshHome) {
  return path.join(dshHome, 'state', 'supervisor.json')
}

export function stopRequestPath(dshHome) {
  return path.join(dshHome, 'state', 'supervisor.stop')
}

export function restartRequestPath(dshHome) {
  return path.join(dshHome, 'state', 'restart.request')
}

export function drainRequestPath(dshHome) {
  return path.join(dshHome, 'state', 'drain.request')
}

export function drainDonePath(dshHome) {
  return path.join(dshHome, 'state', 'drain.done')
}

export function writeRestartRequest(dshHome, options = {}) {
  const file = restartRequestPath(dshHome)
  mkdirp(path.dirname(file))
  const payload = {
    requestedAt: new Date(options.now ?? Date.now()).toISOString(),
    reason: options.reason ?? 'cli',
    unit: options.unit ?? '',
  }
  writeJsonAtomic(file, payload)
  return payload
}

export function writeStopRequest(dshHome, options = {}) {
  const file = stopRequestPath(dshHome)
  mkdirp(path.dirname(file))
  const payload = { requestedAt: new Date(options.now ?? Date.now()).toISOString(), reason: options.reason ?? 'cli' }
  writeJsonAtomic(file, payload)
  return payload
}

export function readSupervisorState(dshHome) {
  return readJson(supervisorStatePath(dshHome))
}

function defaultRun(command, args, options = {}) {
  const result = spawnSync(command, args, { windowsHide: true, encoding: 'utf8', ...options })
  return { ok: !result.error && result.status === 0, status: result.status ?? 1, stdout: result.stdout ?? '', stderr: result.stderr ?? (result.error?.message ?? '') }
}

/** POSIX delegation stub (systemd user unit on Linux, launchd on macOS). */
export function createPosixServiceStub(platform = process.platform) {
  const manager = normalizePlatform(platform) === 'darwin' ? 'launchd' : 'systemd'
  const delegated = (action) => ({
    ok: false,
    delegated: true,
    via: manager,
    action,
    message: `service ${action} is owned by ${manager}; manage it through install.sh/update.sh or \`dsh service ${action}\` on POSIX`,
  })
  return {
    platform,
    supported: false,
    manager,
    install: () => delegated('install'),
    start: () => delegated('start'),
    stop: () => delegated('stop'),
    restart: () => delegated('restart'),
    status: () => delegated('status'),
    logs: () => delegated('logs'),
    uninstall: () => delegated('uninstall'),
  }
}

/**
 * Windows service adapter around Scheduled Task + supervisor control files.
 * Every external command goes through `run`, so tests can record plans.
 */
export function createWindowsService(options = {}) {
  const platform = normalizePlatform(options.platform ?? 'win32')
  if (platform !== 'win32') return createPosixServiceStub(platform)
  const run = options.run ?? ((plan) => defaultRun(plan.command, plan.args, options.spawnOptions))
  const node = options.node ?? process.execPath
  const prefix = options.prefix
  const dshHome = options.dshHome
  const task = options.task ?? defaultTaskName(prefix)
  const supervisorScript = options.supervisorScript
  const port = options.port
  const profile = options.profile ?? 'web'
  const commandOptions = { node, supervisorScript, prefix, dshHome, port, profile, task }
  const execPlan = (plan, extra = {}) => {
    const result = run(plan, extra)
    return { ok: result?.ok !== false && (result?.status ?? 0) === 0, status: result?.status ?? (result?.ok ? 0 : 1), plan, stdout: result?.stdout ?? '', stderr: result?.stderr ?? '' }
  }
  return {
    platform,
    supported: true,
    task,
    supervisorCommand: () => supervisorCommand(commandOptions),
    install: (opts = {}) => {
      const plan = installTaskPlan(commandOptions)
      const created = execPlan(plan)
      if (!created.ok && !opts.ignoreFailure) return created
      if (opts.noStart !== true) {
        const started = execPlan(runTaskPlan(task))
        return { ...created, started: started.ok, plans: [plan, runTaskPlan(task)] }
      }
      return { ...created, plans: [plan] }
    },
    start: () => {
      // Clear any leftover supervisor.stop from an immediately preceding `stop`
      // so the newly launched supervisor doesn't exit right after starting.
      try { fs.rmSync(stopRequestPath(dshHome), { force: true }) } catch { /* absent */ }
      return execPlan(runTaskPlan(task))
    },
    stop: () => {
      const state = readSupervisorState(dshHome)
      writeStopRequest(dshHome, { now: options.now })
      const plans = [stopRequestPath(dshHome)]
      if (state && typeof state.pid === 'number') {
        const killPlan = stopTreePlan(state.pid)
        execPlan(killPlan)
        plans.push(killPlan)
      }
      return { ok: true, status: 0, plans }
    },
    restart: () => {
      const state = readSupervisorState(dshHome)
      if (state && typeof state.pid === 'number') {
        writeRestartRequest(dshHome, { now: options.now, reason: 'service restart' })
        return { ok: true, status: 0, plans: [restartRequestPath(dshHome)] }
      }
      return execPlan(runTaskPlan(task))
    },
    status: () => {
      const state = readSupervisorState(dshHome)
      const query = execPlan(queryTaskPlan(task))
      return {
        ok: query.ok,
        task,
        taskOutput: query.stdout,
        supervisor: state,
        running: Boolean(state && state.status === 'running'),
        stdout: state ? `dsh service: supervisor pid ${String(state.pid)} generation ${String(state.generation ?? 0)} (${String(state.status ?? 'unknown')})\n` : '',
      }
    },
    logs: (opts = {}) => {
      const lines = opts.lines ?? 100
      const file = path.join(dshHome, 'logs', 'web.log')
      let text = ''
      try { text = fs.readFileSync(file, 'utf8') } catch { /* absent log is empty */ }
      return { ok: true, status: 0, stdout: text.split('\n').slice(-(lines + 1)).join('\n') }
    },
    uninstall: () => {
      const stopPlans = []
      const state = readSupervisorState(dshHome)
      writeStopRequest(dshHome, { now: options.now })
      stopPlans.push(stopRequestPath(dshHome))
      if (state && typeof state.pid === 'number') {
        execPlan(stopTreePlan(state.pid))
        stopPlans.push(stopTreePlan(state.pid))
      }
      const deleted = execPlan(deleteTaskPlan(task))
      return { ...deleted, plans: [...stopPlans, deleteTaskPlan(task)] }
    },
  }
}

export function createServiceAdapter(options = {}) {
  const platform = normalizePlatform(options.platform ?? process.platform)
  if (platform === 'win32') return createWindowsService(options)
  return createPosixServiceStub(platform)
}
