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
import os from 'node:os'
import path from 'node:path'
import { spawn as nodeSpawn, spawnSync } from 'node:child_process'
import { mkdirp, readJson, sleepSync, writeJsonAtomic } from './fs.mjs'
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

/** Escape one value for XML text/attribute content. */
export function xmlEscape(value) {
  return String(value ?? '')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/gu, '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;')
}

/** SID of the current Windows user, or undefined when it cannot be read. */
function currentUserSid(options) {
  if (normalizePlatform(options.platform ?? process.platform) !== 'win32') return undefined
  const whoami = options.whoami ?? (() => spawnSync('whoami.exe', ['/user', '/fo', 'csv', '/nh'], {
    windowsHide: true, encoding: 'utf8', timeout: 10_000,
  }))
  const result = whoami()
  if (result.error || result.status !== 0) return undefined
  return /"(S-1-[0-9-]+)"\s*$/u.exec(String(result.stdout ?? ''))?.[1]
}

/**
 * Current user for the logon trigger and principal. The SID always resolves;
 * USERDOMAIN does not: an SSH session on a machine outside a domain reports
 * the workgroup there, and Task Scheduler refuses that name.
 */
export function taskUserId(options = {}) {
  if (typeof options.userId === 'string' && options.userId !== '') return options.userId
  const sid = currentUserSid(options)
  if (sid !== undefined) return sid
  let user = options.username
  if (typeof user !== 'string' || user === '') {
    try { user = os.userInfo().username } catch { user = '' }
  }
  if (typeof user !== 'string' || user === '') user = process.env.USERNAME ?? ''
  const inDomain = (options.userDnsDomain ?? process.env.USERDNSDOMAIN ?? '') !== ''
  const computer = options.computerName ?? process.env.COMPUTERNAME ?? ''
  const domain = !inDomain && computer !== '' ? computer : options.userDomain ?? process.env.USERDOMAIN ?? ''
  return domain !== '' && user !== '' ? `${domain}\\${user}` : user
}

/**
 * Build the Scheduled Task XML: logon trigger for the current user, least
 * privilege, allowed/kept on batteries, normal priority, no execution time
 * limit, and the hidden wscript supervisor action.
 */
export function renderTaskXml(options = {}) {
  const task = options.task ?? ''
  const userId = taskUserId(options)
  const escapedUser = xmlEscape(userId)
  const command = options.command ?? 'wscript.exe'
  const args = Array.isArray(options.args) ? options.args : []
  const argumentsLine = args.map(quoteWindowsArg).join(' ')
  const description = options.description ?? `Enpoi Harness hidden supervisor (${task})`
  return [
    '<?xml version="1.0" encoding="UTF-16"?>',
    '<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">',
    '  <RegistrationInfo>',
    `    <Description>${xmlEscape(description)}</Description>`,
    '  </RegistrationInfo>',
    '  <Triggers>',
    '    <LogonTrigger>',
    '      <Enabled>true</Enabled>',
    `      <UserId>${escapedUser}</UserId>`,
    '    </LogonTrigger>',
    '  </Triggers>',
    '  <Principals>',
    '    <Principal id="Author">',
    `      <UserId>${escapedUser}</UserId>`,
    '      <LogonType>InteractiveToken</LogonType>',
    '      <RunLevel>LeastPrivilege</RunLevel>',
    '    </Principal>',
    '  </Principals>',
    '  <Settings>',
    '    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>',
    '    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>',
    '    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>',
    '    <AllowHardTerminate>true</AllowHardTerminate>',
    '    <StartWhenAvailable>true</StartWhenAvailable>',
    '    <RunOnlyIfNetworkAvailable>false</RunOnlyIfNetworkAvailable>',
    '    <IdleSettings>',
    '      <StopOnIdleEnd>false</StopOnIdleEnd>',
    '      <RestartOnIdle>false</RestartOnIdle>',
    '    </IdleSettings>',
    '    <AllowStartOnDemand>true</AllowStartOnDemand>',
    '    <Enabled>true</Enabled>',
    '    <Hidden>false</Hidden>',
    '    <RunOnlyIfIdle>false</RunOnlyIfIdle>',
    '    <WakeToRun>false</WakeToRun>',
    '    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>',
    '    <Priority>4</Priority>',
    '  </Settings>',
    '  <Actions Context="Author">',
    '    <Exec>',
    `      <Command>${xmlEscape(command)}</Command>`,
    `      <Arguments>${xmlEscape(argumentsLine)}</Arguments>`,
    '    </Exec>',
    '  </Actions>',
    '</Task>',
    '',
  ].join('\n')
}

/** Write the task XML as UTF-16LE with BOM (Task Scheduler native export). */
export function writeTaskXmlFile(xml, options = {}) {
  const dir = options.tmpDir ?? os.tmpdir()
  mkdirp(dir)
  const file = path.join(dir, `dsh-task-${crypto.randomUUID()}.xml`)
  fs.writeFileSync(file, `\ufeff${xml}`, 'utf16le')
  return file
}

/** Generic /Create /XML plan with temp-file cleanup, shared by web and worker tasks. */
export function buildTaskInstallPlan(options = {}) {
  const task = options.task
  const xml = renderTaskXml(options)
  const xmlPath = writeTaskXmlFile(xml, options)
  return {
    via: 'schtasks',
    task,
    command: 'schtasks.exe',
    args: ['/Create', '/TN', task, '/XML', xmlPath, '/F'],
    xml,
    xmlPath,
    cleanup: () => { try { fs.rmSync(xmlPath, { force: true }) } catch { /* best effort */ } },
  }
}

/** Create/replace the logon Scheduled Task from XML (battery/priority/timeout safe). */
export function installTaskPlan(options) {
  const task = options.task ?? defaultTaskName(options.prefix)
  const { command, args } = supervisorCommand(options)
  return buildTaskInstallPlan({
    ...options,
    task,
    command,
    args,
    description: options.description ?? `Enpoi Harness hidden supervisor (${task})`,
  })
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

/** List every Scheduled Task as CSV (no localized text parsing needed). */
export function listTasksPlan() {
  return { via: 'schtasks', command: 'schtasks.exe', args: ['/Query', '/FO', 'CSV', '/NH'] }
}

/** Whether a task name appears in `schtasks /Query /FO CSV /NH` output. */
export function taskListedInCsv(stdout, task) {
  const wanted = String(task).toLowerCase()
  for (const line of String(stdout ?? '').split(/\r?\n/u)) {
    const match = /^"([^"]*)"/u.exec(line.trim())
    if (match === null) continue
    const name = match[1].replace(/^\\+/u, '').toLowerCase()
    if (name === wanted) return true
  }
  return false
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


export const SUPERVISOR_STOP_TIMEOUT_MS = 25_000
export const SUPERVISOR_START_TIMEOUT_MS = 20_000
export const SUPERVISOR_RESTART_TIMEOUT_MS = 25_000
export const SUPERVISOR_POLL_MS = 200
/**
 * Windows can take over 5 s to answer the first process query. The queries use
 * [wmisearcher]: cmdlets like Get-CimInstance load modules, 18-37 s on Windows ARM.
 */
export const PROCESS_LOOKUP_TIMEOUT_MS = 20_000

export function supervisorLockPath(dshHome) {
  return path.join(dshHome, 'state', 'supervisor.lock')
}

function defaultIsPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error?.code === 'EPERM'
  }
}

/** Read a process command line (used to verify a recorded pid is our supervisor). */
export function defaultReadCommandLine(pid, platform = process.platform) {
  if (!Number.isInteger(pid) || pid <= 0) return undefined
  if (normalizePlatform(platform) === 'win32') {
    const powershell = spawnSync('powershell.exe', [
      '-NoProfile', '-NonInteractive', '-Command',
      `([wmisearcher]'SELECT CommandLine FROM Win32_Process WHERE ProcessId=${String(pid)}').Get() | ForEach-Object { $_.CommandLine }`,
    ], { windowsHide: true, encoding: 'utf8', timeout: PROCESS_LOOKUP_TIMEOUT_MS })
    if (!powershell.error && powershell.status === 0) {
      const line = String(powershell.stdout ?? '').trim()
      if (line !== '') return line
    }
    return undefined
  }
  try {
    const raw = fs.readFileSync(`/proc/${String(pid)}/cmdline`, 'utf8')
    const line = raw.replaceAll('\0', ' ').trim()
    return line === '' ? undefined : line
  } catch {
    return undefined
  }
}

function normalizeMatchPath(value) {
  return String(value).toLowerCase().replaceAll('\\', '/').replace(/\/+/gu, '/').replace(/\/$/u, '')
}

/**
 * Whether a command line belongs to exactly this prefix and home. A substring
 * is not enough: `.dsh` is also the start of `.dsh-worker` and `.dsh-beta`.
 */
function commandLineNamesPaths(commandLine, options) {
  const tokens = [...commandLine.matchAll(/(?:"[^"]*"|[^\s"])+/gu)].map(match => match[0].replaceAll('"', ''))
  const valueOf = (flag) => {
    const index = tokens.findIndex(token => token === flag || token.startsWith(`${flag}=`))
    if (index < 0) return undefined
    return tokens[index] === flag ? tokens[index + 1] ?? '' : tokens[index].slice(flag.length + 1)
  }
  return [['--prefix', options.prefix], ['--dsh-home', options.dshHome]].every(([flag, expected]) => {
    if (typeof expected !== 'string' || expected === '') return true
    const wanted = normalizeMatchPath(expected)
    const value = valueOf(flag)
    if (value !== undefined) return normalizeMatchPath(value) === wanted
    return tokens.some((token) => {
      const candidate = normalizeMatchPath(token)
      return candidate === wanted || candidate.startsWith(`${wanted}/`)
    })
  })
}

/** Whether a command line names this install's supervisor (never kill a reused pid). */
export function isSupervisorCommandLine(commandLine, options = {}) {
  if (typeof commandLine !== 'string' || commandLine.trim() === '') return false
  const command = normalizeMatchPath(commandLine)
  const supervisorToken = command.includes('dsh-supervisor')
    || /(?:^|[/\s"'])supervisor\.mjs(?:$|[\s"'])/u.test(command)
    || (command.includes('cli.mjs') && /(?:^|\s)supervisor(?:\s|$)/u.test(command))
  if (!supervisorToken) return false
  const paths = [options.prefix, options.dshHome].filter(value => typeof value === 'string' && value !== '').map(normalizeMatchPath)
  if (paths.length > 0) return commandLineNamesPaths(commandLine, options)
  if (typeof options.supervisorScript === 'string' && options.supervisorScript !== '') {
    return command.includes(normalizeMatchPath(options.supervisorScript))
  }
  return true
}

/** List node.exe processes with their command lines (Windows only). */
export function defaultListProcesses(options = {}) {
  if (process.platform !== 'win32') return []
  const script = "([wmisearcher]'SELECT ProcessId,CommandLine FROM Win32_Process WHERE Name=''node.exe''').Get() | ForEach-Object { [string]$_.ProcessId + [char]9 + $_.CommandLine }"
  const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
    windowsHide: true, encoding: 'utf8', timeout: PROCESS_LOOKUP_TIMEOUT_MS,
  })
  if (result.error || result.status !== 0) return []
  return String(result.stdout ?? '').split(/\r?\n/u).flatMap((line) => {
    const row = /^(\d+)\t(.*)$/u.exec(line)
    return row === null ? [] : [{ pid: Number(row[1]), commandLine: row[2].trim() }]
  })
}

/** Terminate lingering supervisor processes proven to belong to this exact install. */
export function cleanupLingeringSupervisors(options = {}) {
  const list = options.listProcesses ?? (() => defaultListProcesses(options))
  const alive = options.isPidAlive ?? defaultIsPidAlive
  const run = options.run ?? ((plan) => defaultRun(plan.command, plan.args, options.spawnOptions))
  const except = new Set(options.exceptPid === undefined ? [] : [options.exceptPid])
  let processes = []
  try { processes = list() ?? [] } catch { processes = [] }
  const killed = []
  const plans = []
  for (const processInfo of processes) {
    const pid = Number(processInfo?.pid)
    if (!Number.isInteger(pid) || pid <= 0 || except.has(pid)) continue
    if (!alive(pid)) continue
    let commandLine = typeof processInfo?.commandLine === 'string' && processInfo.commandLine !== '' ? processInfo.commandLine : undefined
    if (commandLine === undefined && typeof options.readCommandLine === 'function') {
      try { commandLine = options.readCommandLine(pid) } catch { commandLine = undefined }
    }
    if (!isSupervisorCommandLine(commandLine, { prefix: options.prefix, dshHome: options.dshHome })) continue
    const plan = stopTreePlan(pid)
    try { run(plan) } catch { /* best effort */ }
    plans.push(plan)
    killed.push(pid)
  }
  return { killed, plans }
}

function optionClock(options) {
  if (typeof options.now === 'function') return options.now()
  if (typeof options.now === 'number') return options.now
  return Date.now()
}

function waitUntil(predicate, timeoutMs, options = {}) {
  const now = () => optionClock(options)
  const sleep = options.sleep ?? sleepSync
  const deadline = now() + Math.max(0, timeoutMs)
  for (;;) {
    if (predicate()) return true
    const remaining = deadline - now()
    if (remaining <= 0) return false
    sleep(Math.min(SUPERVISOR_POLL_MS, remaining))
  }
}

function removeControlFiles(dshHome) {
  for (const file of [stopRequestPath(dshHome), restartRequestPath(dshHome), drainRequestPath(dshHome), drainDonePath(dshHome)]) {
    try { fs.rmSync(file, { force: true }) } catch { /* absent */ }
  }
}

function markSupervisorStopped(dshHome, nowMs) {
  const state = readSupervisorState(dshHome)
  if (!state || typeof state !== 'object') return
  const iso = new Date(nowMs).toISOString()
  try {
    writeJsonAtomic(supervisorStatePath(dshHome), {
      ...state,
      status: 'stopped',
      childPid: null,
      children: [],
      updatedAt: iso,
      stoppedAt: iso,
    })
  } catch { /* best effort */ }
}

function inspectSupervisor(options) {
  const state = readSupervisorState(options.dshHome)
  const pid = state && typeof state.pid === 'number' ? state.pid : undefined
  const alive = pid !== undefined && (options.isPidAlive ?? defaultIsPidAlive)(pid)
  let ours = false
  let unverified = false
  if (alive) {
    let commandLine
    try {
      commandLine = options.readCommandLine
        ? options.readCommandLine(pid)
        : defaultReadCommandLine(pid, options.platform)
    } catch { commandLine = undefined }
    unverified = commandLine === undefined
    ours = isSupervisorCommandLine(commandLine, {
      prefix: state?.prefix ?? options.prefix,
      dshHome: state?.dshHome ?? options.dshHome,
      supervisorScript: options.supervisorScript,
    })
  }
  const live = alive && ours
  return {
    state,
    pid,
    alive,
    ours,
    live,
    // Alive but unreadable: it may be asked to stop or restart, never killed.
    unverified,
    running: (live || unverified) && state?.status === 'running',
    stale: Boolean(state && state.status === 'running' && !live && !unverified),
  }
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
  const spawnImpl = options.spawnImpl ?? ((command, args, spawnOptions) => nodeSpawn(command, args, spawnOptions))
  const node = options.node ?? process.execPath
  const prefix = options.prefix
  const dshHome = options.dshHome
  const task = options.task ?? defaultTaskName(prefix)
  const supervisorScript = options.supervisorScript
  const port = options.port
  const profile = options.profile ?? 'web'
  const commandOptions = {
    node, supervisorScript, prefix, dshHome, port, profile, task,
    ...(options.wscript === undefined ? {} : { wscript: options.wscript }),
    ...(options.userId === undefined ? {} : { userId: options.userId }),
    ...(options.username === undefined ? {} : { username: options.username }),
    ...(options.userDomain === undefined ? {} : { userDomain: options.userDomain }),
    ...(options.tmpDir === undefined ? {} : { tmpDir: options.tmpDir }),
    ...(options.description === undefined ? {} : { description: options.description }),
  }
  const clock = () => optionClock(options)
  const isPidAlive = options.isPidAlive ?? defaultIsPidAlive
  const stopTimeoutMs = options.stopTimeoutMs ?? SUPERVISOR_STOP_TIMEOUT_MS
  const startTimeoutMs = options.startTimeoutMs ?? SUPERVISOR_START_TIMEOUT_MS
  const restartTimeoutMs = options.restartTimeoutMs ?? SUPERVISOR_RESTART_TIMEOUT_MS
  const execPlan = (plan, extra = {}) => {
    const result = run(plan, extra)
    return { ok: result?.ok !== false && (result?.status ?? 0) === 0, status: result?.status ?? (result?.ok ? 0 : 1), plan, stdout: result?.stdout ?? '', stderr: result?.stderr ?? '' }
  }
  const inspect = () => inspectSupervisor({
    ...options,
    platform,
    prefix,
    dshHome,
    supervisorScript,
    isPidAlive,
  })
  const startTaskOrSpawn = () => {
    const query = execPlan(queryTaskPlan(task))
    if (query.ok) {
      const started = execPlan(runTaskPlan(task))
      return { ...started, plans: [queryTaskPlan(task), runTaskPlan(task)], via: 'task' }
    }
    const spawnPlan = hiddenSupervisorSpawn(commandOptions)
    try {
      const child = spawnImpl(spawnPlan.command, spawnPlan.args, spawnPlan.options)
      if (child && typeof child.unref === 'function') child.unref()
      return { ok: true, status: 0, plans: [queryTaskPlan(task), spawnPlan], via: 'spawn', pid: child?.pid }
    } catch (error) {
      return {
        ok: false,
        status: 1,
        error: error instanceof Error ? error.message : String(error),
        plans: [queryTaskPlan(task), spawnPlan],
        via: 'spawn',
      }
    }
  }
  const cleanupLingering = (exceptPid) => cleanupLingeringSupervisors({
    prefix,
    dshHome,
    exceptPid,
    platform,
    listProcesses: options.listProcesses,
    isPidAlive,
    readCommandLine: options.readCommandLine,
    run: (plan) => execPlan(plan),
  })
  const ensureTaskSettings = () => {
    const queryPlan = queryTaskPlan(task)
    const query = execPlan(queryPlan)
    if (!query.ok) return { ok: true, status: 0, task, skipped: true, refreshed: false, reason: 'no task', plans: [queryPlan] }
    const plan = installTaskPlan(commandOptions)
    try {
      const created = execPlan(plan)
      const ok = created.ok
      return {
        ok,
        status: created.status,
        task,
        refreshed: ok,
        plans: [queryPlan, plan],
        ...(ok ? {} : { error: `dsh service: could not refresh ${task} task settings: ${created.stderr || created.stdout || 'schtasks /Create /XML failed'}` }),
      }
    } finally {
      plan.cleanup?.()
    }
  }
  const performStop = () => {
    const status = inspect()
    const plans = []
    if ((status.live || status.unverified) && status.pid !== undefined) {
      writeStopRequest(dshHome, { now: clock(), reason: options.stopReason ?? 'service stop' })
      plans.push(stopRequestPath(dshHome))
      const exited = waitUntil(() => !isPidAlive(status.pid), stopTimeoutMs, options)
      if (!exited) {
        const recheck = inspect()
        if (recheck.live && recheck.pid === status.pid) {
          const killPlan = stopTreePlan(status.pid)
          execPlan(killPlan)
          plans.push(killPlan)
          waitUntil(() => !isPidAlive(status.pid), options.killTimeoutMs ?? 3000, options)
        }
      }
      removeControlFiles(dshHome)
      const lingering = cleanupLingering()
      const after = inspect()
      const stillRunning = after.live || after.unverified
      if (!stillRunning) markSupervisorStopped(dshHome, clock())
      return {
        ok: !stillRunning,
        status: stillRunning ? 1 : 0,
        plans: [...plans, ...lingering.plans],
        stopped: !stillRunning,
        stillRunning,
        killed: lingering.killed,
        ...(stillRunning ? { error: `could not stop supervisor pid ${String(after.pid ?? status.pid)}` } : {}),
      }
    }
    removeControlFiles(dshHome)
    markSupervisorStopped(dshHome, clock())
    const lingering = cleanupLingering()
    return { ok: true, status: 0, plans: [...plans, ...lingering.plans], stopped: true, alreadyStopped: true, killed: lingering.killed }
  }
  return {
    platform,
    supported: true,
    task,
    supervisorCommand: () => supervisorCommand(commandOptions),
    install: (opts = {}) => {
      const plan = installTaskPlan(commandOptions)
      let created
      try {
        created = execPlan(plan)
      } finally {
        plan.cleanup?.()
      }
      if (!created.ok && !opts.ignoreFailure) {
        const error = (created.stderr || created.stdout || 'schtasks /Create /XML failed').trim().replace(/\s+/gu, ' ')
        return { ...created, error }
      }
      if (opts.noStart !== true) {
        removeControlFiles(dshHome)
        const lingering = cleanupLingering()
        const started = execPlan(runTaskPlan(task))
        return { ...created, started: started.ok, plans: [plan, ...lingering.plans, runTaskPlan(task)] }
      }
      return { ...created, plans: [plan] }
    },
    ensureTaskSettings,
    start: () => {
      const refresh = ensureTaskSettings()
      removeControlFiles(dshHome)
      const lingering = cleanupLingering()
      const started = startTaskOrSpawn()
      if (!started.ok) return { ...started, plans: [...lingering.plans, ...(started.plans ?? [])], refresh }
      const confirmed = waitUntil(() => inspect().running, startTimeoutMs, options)
      if (!confirmed) {
        return {
          ...started,
          ok: false,
          status: 1,
          error: `dsh service: start of ${task} was not confirmed (no live supervisor for ${dshHome})`,
          message: `dsh service: ${task} start was not confirmed`,
          refresh,
        }
      }
      return {
        ...started,
        ok: true,
        status: 0,
        started: true,
        refresh,
        ...(refresh.ok === false ? { warning: refresh.error } : {}),
        message: `dsh service: ${task} started`,
      }
    },
    stop: () => performStop(),
    restart: () => {
      const refresh = ensureTaskSettings()
      const status = inspect()
      if ((status.live || status.unverified) && status.pid !== undefined && status.state?.status !== 'stopped') {
        const lingering = cleanupLingering(status.pid)
        const baseline = {
          pid: status.state.pid,
          generation: status.state.generation,
          childPid: status.state.childPid,
        }
        writeRestartRequest(dshHome, { now: clock(), reason: 'service restart' })
        const plans = [...lingering.plans, restartRequestPath(dshHome)]
        const confirmed = waitUntil(() => {
          const current = readSupervisorState(dshHome)
          if (!current || current.status !== 'running') return false
          // The request file must be gone: the supervisor consumes it before
          // bumping the generation. A crash-restart bump alone does not prove
          // this request was honored.
          if (fs.existsSync(restartRequestPath(dshHome))) return false
          if (current.generation !== baseline.generation) return true
          if (current.pid !== baseline.pid) return true
          if (current.childPid !== baseline.childPid) return true
          return false
        }, restartTimeoutMs, options)
        // An unverified pid that ignored the request is not our supervisor: start one below.
        if (!confirmed && status.live) {
          const error = `dsh service: restart of ${task} was not confirmed (supervisor pid ${String(status.pid)} did not change generation)`
          return { ok: false, status: 1, plans, error, message: error, refresh }
        }
        if (confirmed) return { ok: true, status: 0, plans, restarted: true, refresh, message: `dsh service: ${task} restarted` }
      }
      if (status.live && status.pid !== undefined) {
        const killPlan = stopTreePlan(status.pid)
        execPlan(killPlan)
        waitUntil(() => !isPidAlive(status.pid), options.killTimeoutMs ?? 3000, options)
      }
      removeControlFiles(dshHome)
      markSupervisorStopped(dshHome, clock())
      const lingering = cleanupLingering()
      const started = startTaskOrSpawn()
      const plans = [...lingering.plans, ...started.plans]
      if (!started.ok) {
        const error = `dsh service: could not start ${task}: ${started.error ?? 'start failed'}`
        return { ok: false, status: started.status ?? 1, plans, error, message: error, refresh }
      }
      const confirmed = waitUntil(() => inspect().running, startTimeoutMs, options)
      if (!confirmed) {
        const error = `dsh service: restart of ${task} was not confirmed (no live supervisor for ${dshHome})`
        return { ok: false, status: 1, plans, error, message: error, refresh }
      }
      return { ok: true, status: 0, plans, restarted: true, refresh, message: `dsh service: ${task} restarted` }
    },
    status: () => {
      const status = inspect()
      const query = execPlan(queryTaskPlan(task))
      const running = status.running
      let stdout = ''
      if (status.state) {
        if (running) {
          stdout = `dsh service: supervisor pid ${String(status.pid)} generation ${String(status.state.generation ?? 0)} (running)\n`
        } else if (status.stale) {
          stdout = `dsh service: supervisor pid ${String(status.pid)} is not running (stale state; supervisor stopped or pid reused)\n`
        } else {
          stdout = `dsh service: supervisor pid ${String(status.pid)} generation ${String(status.state.generation ?? 0)} (${String(status.state.status ?? 'stopped')})\n`
        }
      }
      return {
        ok: query.ok && !status.stale,
        task,
        taskOutput: query.stdout,
        supervisor: status.state,
        running,
        stale: status.stale,
        stdout,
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
      const stopResult = performStop()
      if (stopResult.stillRunning === true) {
        return {
          ok: false,
          status: 1,
          stopped: false,
          stillRunning: true,
          error: stopResult.error ?? 'could not stop the running supervisor',
          plans: stopResult.plans,
        }
      }
      const listPlan = listTasksPlan()
      const list = execPlan(listPlan)
      if (!list.ok) {
        // Cannot tell whether the task exists (access denied, service down, ...).
        return {
          ok: false,
          status: list.status,
          taskRemoved: false,
          unknown: true,
          error: `could not list Scheduled Tasks to check ${task}`,
          plans: [...stopResult.plans, listPlan],
        }
      }
      if (!taskListedInCsv(list.stdout, task)) {
        // Task is not registered (already removed or never installed): idempotent.
        return { ok: true, status: 0, taskRemoved: false, plans: [...stopResult.plans, listPlan] }
      }
      const deletePlan = deleteTaskPlan(task)
      const deleted = execPlan(deletePlan)
      return { ...deleted, taskRemoved: deleted.ok, plans: [...stopResult.plans, listPlan, deletePlan] }
    },
  }
}

export function createServiceAdapter(options = {}) {
  const platform = normalizePlatform(options.platform ?? process.platform)
  if (platform === 'win32') return createWindowsService(options)
  return createPosixServiceStub(platform)
}
