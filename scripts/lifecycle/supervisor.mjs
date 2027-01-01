/**
 * Lightweight cross-platform supervisor for the Windows harness (`dsh-web`
 * and optional `dsh-worker-*`). Crash restarts use exponential backoff; a
 * restart request is honoured from `state/restart.request`, clean shutdown
 * from `state/supervisor.stop` (no POSIX SIGTERM reliance). Every child spawn
 * bumps a generation counter recorded in `state/supervisor.json` together with
 * the supervisor PID, so post-restart confirmation is real.
 */
import { spawn as nodeSpawn, spawnSync } from 'node:child_process'
import fsDefault from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { mkdirp, readJson, rmWithRetry, sleepSync, writeJsonAtomic } from './adapters/fs.mjs'
import { acquireLock, releaseLock } from './adapters/lock.mjs'
import {
  cleanupLingeringSupervisors,
  drainDonePath,
  drainRequestPath,
  readSupervisorState,
  restartRequestPath,
  stopRequestPath,
  supervisorLockPath,
  supervisorStatePath,
} from './adapters/service.mjs'

export const SUPERVISOR_STATE_SCHEMA = 1

/** Rotating file log (size-based; keeps `keep` older files). */
export class RotatingLog {
  constructor(file, options = {}) {
    this.file = file
    this.maxBytes = options.maxBytes ?? 5 * 1024 * 1024
    this.keep = options.keep ?? 3
    this.fs = options.fs ?? fsDefault
    this.bytes = this._size()
  }

  _size() {
    try { return this.fs.statSync(this.file).size } catch { return 0 }
  }

  _rotate() {
    for (let index = this.keep - 1; index >= 1; index -= 1) {
      const from = `${this.file}.${index}`
      const to = `${this.file}.${index + 1}`
      try {
        if (this.fs.existsSync(from)) this.fs.renameSync(from, to)
      } catch { /* best effort */ }
    }
    try {
      if (this.fs.existsSync(`${this.file}.${this.keep}`)) this.fs.rmSync(`${this.file}.${this.keep}`, { force: true })
      if (this.fs.existsSync(this.file)) this.fs.renameSync(this.file, `${this.file}.1`)
    } catch { /* best effort */ }
    this.bytes = 0
  }

  write(chunk) {
    const text = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8')
    mkdirp(path.dirname(this.file), { fs: this.fs })
    if (this.bytes + text.length > this.maxBytes && this.bytes > 0) this._rotate()
    try {
      this.fs.appendFileSync(this.file, text)
      this.bytes += text.length
    } catch { /* logging must never crash the supervisor */ }
  }
}

export function readRestartRequest(dshHome, options = {}) {
  return readJson(restartRequestPath(dshHome), options)
}

function controlRequestTime(payload, file, fsImpl) {
  if (payload && typeof payload === 'object') {
    if (typeof payload.requestedAt === 'string') {
      const parsed = Date.parse(payload.requestedAt)
      if (Number.isFinite(parsed)) return parsed
    }
    if (typeof payload.requestedAt === 'number' && Number.isFinite(payload.requestedAt)) return payload.requestedAt
  }
  try { return fsImpl.statSync(file).mtimeMs } catch { return undefined }
}

export function consumeControl(dshHome, options = {}) {
  const fsImpl = options.fs ?? fsDefault
  const state = { stop: false, restart: undefined }
  const discardBefore = typeof options.discardBefore === 'number' ? options.discardBefore : undefined
  const stale = (payload, file) => {
    if (discardBefore === undefined) return false
    const when = controlRequestTime(payload, file, fsImpl)
    return when !== undefined && when < discardBefore
  }
  if (fsImpl.existsSync(stopRequestPath(dshHome))) {
    const file = stopRequestPath(dshHome)
    const payload = readJson(file, { fs: fsImpl })
    try { fsImpl.rmSync(file, { force: true }) } catch { /* best effort */ }
    if (!stale(payload, file)) state.stop = true
  }
  if (fsImpl.existsSync(restartRequestPath(dshHome))) {
    const file = restartRequestPath(dshHome)
    const payload = readJson(file, { fs: fsImpl })
    try { fsImpl.rmSync(file, { force: true }) } catch { /* best effort */ }
    if (!stale(payload, file)) {
      state.restart = payload ?? { requestedAt: new Date(options.now ?? Date.now()).toISOString() }
    }
  }
  return state
}

export function acquireSupervisorInstance(home, options = {}) {
  return acquireLock(supervisorLockPath(home), {
    fs: options.fs ?? fsDefault,
    pid: options.pid ?? process.pid,
    host: options.host,
    now: options.now ?? Date.now(),
    isPidAlive: options.isPidAlive,
    staleMs: options.staleMs,
  })
}

export function releaseSupervisorInstance(lock, options = {}) {
  if (!lock || lock.ok !== true || !lock.owner || typeof lock.path !== 'string') return false
  return releaseLock(lock.path, lock.owner, { fs: options.fs ?? fsDefault })
}

/** Default child-tree kill: taskkill /T /F on Windows, process-group TERM elsewhere. */
export function defaultKillTree(pid, platform = process.platform) {
  if (!Number.isInteger(pid)) return
  if (platform === 'win32') {
    try { spawnSync('taskkill.exe', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }) } catch { /* gone */ }
    return
  }
  try { process.kill(-pid, 'SIGTERM') } catch {
    try { process.kill(pid, 'SIGTERM') } catch { /* gone */ }
  }
}

/** Build the web child args for one install's active tree. */
export function webChildArgs(options) {
  const trusted = Array.isArray(options.trustedHosts) ? options.trustedHosts : []
  return [
    options.bin,
    '--profile', options.profile ?? 'web',
    '--foreground',
    '--host', '127.0.0.1',
    '--port', String(options.port ?? 3080),
    '--no-open',
    ...trusted.flatMap(host => ['--trusted-host', host]),
  ]
}

/** Resolve the child specs for an install (web + recorded workers). */
export function resolveChildSpecs(options) {
  const specs = [{
    name: 'web',
    args: webChildArgs(options),
    env: { ...(options.env ?? process.env), ...(options.childEnv ?? {}), DSH_WEB_MANAGED: '1', DSH_WEB_SUPERVISOR_PID: String(options.supervisorPid ?? process.pid) },
  }]
  for (const worker of options.workers ?? []) {
    if (!worker || typeof worker !== 'object') continue
    specs.push({
      name: `worker:${worker.unit ?? worker.home ?? 'worker'}`,
      args: [
        options.bin,
        '--profile', 'worker',
        '--patch', path.join(worker.home, 'worker.overlay.yml'),
        '--peer-port', String(worker.port ?? 3290),
      ],
      env: {
        ...(options.env ?? process.env),
        ...(options.childEnv ?? {}),
        DSH_HOME: worker.home,
        DSH_WORKER_HOME: worker.home,
      },
    })
  }
  return specs
}

/** Default pid liveness check (works on Windows and POSIX). */
function defaultIsPidAlive(pid) {
  try { process.kill(pid, 0); return true } catch (error) { return error?.code === 'EPERM' }
}

/** Write `state/drain.request` naming the child pid and reason. */
export function writeDrainRequest(dshHome, pid, reason = 'drain', options = {}) {
  const fsImpl = options.fs ?? fsDefault
  const file = drainRequestPath(dshHome)
  mkdirp(path.dirname(file), { fs: fsImpl })
  try { fsImpl.rmSync(drainDonePath(dshHome), { force: true }) } catch { /* stale marker absent */ }
  const payload = {
    pid,
    reason,
    requestedAt: new Date((options.now ?? Date.now)()).toISOString(),
  }
  writeJsonAtomic(file, payload, { fs: fsImpl })
  return payload
}

/**
 * Bounded wait for a draining child: returns true when it wrote a matching
 * `state/drain.done` or exited, false at the deadline (caller then kills).
 */
export function waitForDrainExit(dshHome, pid, timeoutMs, options = {}) {
  const fsImpl = options.fs ?? fsDefault
  const now = options.now ?? Date.now
  const sleep = options.sleep ?? sleepSync
  const isPidAlive = options.isPidAlive ?? defaultIsPidAlive
  const doneFile = drainDonePath(dshHome)
  const deadline = now() + timeoutMs
  for (;;) {
    const done = readJson(doneFile, { fs: fsImpl })
    if (done && typeof done === 'object' && done.pid === pid) return true
    if (!isPidAlive(pid)) return true
    const remaining = deadline - now()
    if (remaining <= 0) return false
    sleep(Math.min(100, remaining))
  }
}

/**
 * Folder for chats that name none. The home folder itself does not work on
 * Windows: it contains TEMP, so the sandbox refuses every command there.
 * @param home - the user's home folder.
 * @param fsImpl - file system used to create the folder.
 * @returns the created folder, or the home folder when it cannot be created.
 */
export function defaultServiceDirectory(home = os.homedir(), fsImpl = fsDefault) {
  const directory = path.join(home, 'deepseek-harness')
  try {
    fsImpl.mkdirSync(directory, { recursive: true })
    return directory
  } catch {
    return home
  }
}

/**
 * The supervisor state machine. `tick()` is deterministic (injected clock and
 * spawn), which is what the unit tests drive.
 */
export class Supervisor {
  constructor(options = {}) {
    this.prefix = options.prefix
    this.home = options.home
    this.node = options.node ?? process.execPath
    this.cwd = options.cwd ?? defaultServiceDirectory()
    this.childSpecs = options.childSpecs ?? (() => [{ name: 'web', args: options.childArgs ?? [], env: options.env ?? process.env }])
    this.spawnImpl = options.spawnImpl ?? ((command, args, spawnOptions) => nodeSpawn(command, args, spawnOptions))
    this.killImpl = options.killImpl ?? ((pid) => defaultKillTree(pid, options.platform ?? process.platform))
    this.now = options.now ?? Date.now
    this.fs = options.fs ?? fsDefault
    this.platform = options.platform ?? process.platform
    this.drainTimeoutMs = options.drainTimeoutMs ?? 15_000
    this.isPidAlive = options.isPidAlive ?? defaultIsPidAlive
    this.requestDrain = options.requestDrain ?? ((pid, reason) => writeDrainRequest(this.home, pid, reason, { fs: this.fs, now: this.now }))
    this.waitForExit = options.waitForExit ?? ((pid, timeoutMs) => waitForDrainExit(this.home, pid, timeoutMs, {
      fs: this.fs,
      isPidAlive: this.isPidAlive,
    }))
    this.pollMs = options.pollMs ?? 1000
    this.backoffMs = options.backoffMs ?? 2000
    this.maxBackoffMs = options.maxBackoffMs ?? 60_000
    this.logger = options.log ?? (() => {})
    this.port = options.port
    this.profile = options.profile ?? 'web'
    this.generation = options.initialGeneration ?? 0
    this.status = 'stopped'
    this.children = []
    this.backoffLevel = 0
    this.nextRestartAt = 0
    this.stopping = false
    this.startedAtMs = typeof options.startedAtMs === 'number' ? options.startedAtMs : this.now()
    this.startedAt = new Date(this.startedAtMs).toISOString()
    this.timer = undefined
    this.tickCount = 0
    this.onStopped = options.onStopped
  }

  stateFile() {
    return supervisorStatePath(this.home)
  }

  snapshot() {
    return {
      schema: SUPERVISOR_STATE_SCHEMA,
      pid: optionsPid(this),
      host: optionsHost(this),
      startedAt: this.startedAt,
      updatedAt: new Date(this.now()).toISOString(),
      generation: this.generation,
      status: this.status,
      childPid: this.children[0]?.pid ?? null,
      children: this.children.map(child => ({ name: child.name, pid: child.pid })),
      port: this.port,
      profile: this.profile,
      prefix: this.prefix,
      dshHome: this.home,
      backoffLevel: this.backoffLevel,
    }
  }

  writeState() {
    try {
      writeJsonAtomic(this.stateFile(), this.snapshot(), { fs: this.fs })
    } catch (error) {
      this.logger(`supervisor: could not write state: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  logEvent(message) {
    this.logger(`[${new Date(this.now()).toISOString()}] ${message}`)
  }

  spawnCycle(reason) {
    this.generation += 1
    const specs = typeof this.childSpecs === 'function' ? this.childSpecs() : this.childSpecs
    const started = []
    for (const spec of specs) {
      try {
        const child = this.spawnImpl(this.node, spec.args, {
          env: spec.env,
          // A Scheduled Task starts in System32; new chats without a folder
          // would land there.
          cwd: this.cwd,
          windowsHide: true,
          stdio: spec.stdio ?? ['ignore', 'pipe', 'pipe'],
        })
        const record = { name: spec.name, pid: child.pid, child }
        started.push(record)
        if (typeof child.on === 'function') {
          child.once('exit', (code, signal) => { this.handleChildExit(record, code, signal) })
          child.once('error', (error) => { this.logEvent(`child ${spec.name} error: ${error.message}`) })
        }
        if (child.stdout && typeof child.stdout.on === 'function' && spec.onData) child.stdout.on('data', spec.onData)
        if (child.stderr && typeof child.stderr.on === 'function' && spec.onData) child.stderr.on('data', spec.onData)
      } catch (error) {
        this.logEvent(`spawn ${spec.name} failed: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    this.children = started
    this.status = 'running'
    this.stopping = false
    this.logEvent(`started generation ${this.generation} (${reason}): ${started.map(child => `${child.name}=${String(child.pid)}`).join(', ') || 'no children'}`)
    this.writeState()
    return started
  }

  /**
   * On Windows, ask the child to drain gracefully first (control file +
   * bounded wait). Returns true when it drained (so no tree kill is needed).
   */
  drainBeforeKill(record, reason) {
    if (this.platform !== 'win32' || typeof record.pid !== 'number') return false
    try {
      this.requestDrain(record.pid, reason)
    } catch (error) {
      this.logEvent(`drain request for pid ${String(record.pid)} failed: ${error instanceof Error ? error.message : String(error)}`)
    }
    let drained = false
    try {
      drained = this.waitForExit(record.pid, this.drainTimeoutMs) === true
    } catch (error) {
      this.logEvent(`drain wait for pid ${String(record.pid)} failed: ${error instanceof Error ? error.message : String(error)}`)
    }
    try {
      const requestPath = drainRequestPath(this.home)
      const pending = readJson(requestPath, { fs: this.fs })
      if (pending?.pid === record.pid) this.fs.rmSync(requestPath, { force: true })
      const donePath = drainDonePath(this.home)
      const done = readJson(donePath, { fs: this.fs })
      if (done?.pid === record.pid) this.fs.rmSync(donePath, { force: true })
    } catch { /* best effort */ }
    if (!drained) return false
    this.logEvent(`child ${record.name} (pid ${String(record.pid)}) drained before ${reason}`)
    return true
  }

  /** Drain (Windows) or kill the current children, then start a fresh generation. */
  restartChild(reason = 'restart request') {
    const previous = this.children
    this.children = []
    for (const record of previous) {
      const drained = this.drainBeforeKill(record, reason)
      if (drained) continue
      if (typeof record.pid === 'number') {
        try { this.killImpl(record.pid) } catch { /* gone */ }
      }
      if (record.child && typeof record.child.kill === 'function') {
        try { record.child.kill() } catch { /* gone */ }
      }
    }
    this.backoffLevel = 0
    this.nextRestartAt = 0
    this.status = 'restarting'
    return this.spawnCycle(reason)
  }

  handleChildExit(record, code, signal) {
    if (this.stopping) return
    // A child from an older generation (we already restarted or stopped) is ignored.
    if (!this.children.includes(record)) return
    this.logEvent(`child ${record.name} (pid ${String(record.pid)}) exited code=${String(code)} signal=${String(signal)}`)
    this.children = this.children.filter(child => child !== record)
    for (const other of this.children) {
      if (typeof other.pid === 'number') {
        try { this.killImpl(other.pid) } catch { /* gone */ }
      }
    }
    this.children = []
    this.status = 'restarting'
    this.backoffLevel = Math.min(this.backoffLevel + 1, 10)
    const delay = Math.min(this.backoffMs * 2 ** (this.backoffLevel - 1), this.maxBackoffMs)
    this.nextRestartAt = this.now() + delay
    this.logEvent(`child exit: scheduling restart in ${delay}ms (backoff level ${this.backoffLevel})`)
    this.writeState()
  }

  /** Run one deterministic control/backoff step. */
  tick() {
    this.tickCount += 1
    if (this.stopping) return 'stopped'
    const control = consumeControl(this.home, { fs: this.fs, now: this.now(), discardBefore: this.startedAtMs })
    if (control.stop) {
      this.stop()
      return 'stopped'
    }
    if (control.restart !== undefined) {
      this.restartChild('restart.request')
      return 'restarted'
    }
    if (this.children.length === 0 && this.status !== 'stopped' && this.now() >= this.nextRestartAt) {
      this.spawnCycle(this.backoffLevel > 0 ? 'crash-restart' : 'start')
      return 'started'
    }
    return 'idle'
  }

  start() {
    this.stopping = false
    if (this.children.length === 0) this.spawnCycle('start')
    return this
  }

  stop() {
    if (this.stopping && this.status === 'stopped' && this.children.length === 0) return
    this.stopping = true
    const current = this.children
    this.children = []
    for (const record of current) {
      const drained = this.drainBeforeKill(record, 'stop')
      if (drained) continue
      if (typeof record.pid === 'number') {
        try { this.killImpl(record.pid) } catch { /* gone */ }
      }
      if (record.child && typeof record.child.kill === 'function') {
        try { record.child.kill() } catch { /* gone */ }
      }
    }
    this.status = 'stopped'
    this.logEvent('stopped')
    this.writeState()
  }

  /** Start the polling loop (production). */
  run() {
    this.start()
    this.timer = setInterval(() => {
      const result = this.tick()
      if (result === 'stopped') {
        if (this.timer !== undefined) clearInterval(this.timer)
        this.timer = undefined
        if (typeof this.onStopped === 'function') this.onStopped()
      }
    }, this.pollMs)
    if (typeof this.timer.unref === 'function') this.timer.ref()
    return {
      stop: () => {
        if (this.timer !== undefined) clearInterval(this.timer)
        this.timer = undefined
        this.stop()
      },
    }
  }
}

// Identity helpers read process values lazily so tests can inject unchanged.
function optionsPid(supervisor) {
  return supervisor.pidOverride ?? process.pid
}
function optionsHost(supervisor) {
  return supervisor.hostOverride ?? process.env.COMPUTERNAME ?? process.env.HOSTNAME ?? ''
}

/** Resolve child specs from the current active pointer (called on every spawn). */
export function resolveSupervisorChildSpecs(options) {
  const active = readJson(path.join(options.prefix, 'harness', 'active.json'))
  const versionDir = active?.dir ?? active?.version ?? 'current'
  const tree = path.join(options.prefix, 'harness', versionDir)
  const binPath = path.join(tree, 'apps', 'cli', 'lib', 'bin.js')
  const specs = options.worker === true
    ? [{
        name: 'worker',
        args: [binPath, '--profile', 'worker', '--patch', path.join(options.home, 'worker.overlay.yml'), '--peer-port', String(options.port ?? 3080)],
        env: {
          ...(options.env ?? process.env),
          ...(options.childEnv ?? {}),
          DSH_HOME: options.home,
          DSH_WORKER_HOME: options.home,
          DSH_WORKER_SOURCE_HOME: options.workerSourceHome ?? '',
          DSH_PERMISSION_MODE: 'workspace-write',
        },
      }]
    : resolveChildSpecs({
        bin: binPath,
        port: options.port,
        profile: options.profile ?? 'web',
        trustedHosts: options.trustedHosts ?? [],
        env: options.env ?? process.env,
        childEnv: options.childEnv ?? {},
        workers: options.workers ?? [],
      })
  for (const spec of specs) {
    if (typeof options.onData === 'function') spec.onData = options.onData
    spec.stdio = ['ignore', 'pipe', 'pipe']
  }
  return specs
}

/**
 * Entrypoint for the supervisor process (`cli.mjs supervisor`).
 * Reads the active tree, install state trusted hosts and recorded workers,
 * then runs until the stop control file, stdin close, or a signal.
 */
export function runSupervisor(argv = process.argv.slice(2), options = {}) {
  const args = parseSupervisorArgs(argv)
  const dshHome = args['dsh-home'] ?? path.join(args.prefix ?? path.join(process.env.LOCALAPPDATA ?? '', 'dsh'), 'home')
  const prefix = args.prefix
  const statePath = path.join(prefix, 'harness', 'install-state.json')
  const state = readJson(statePath) ?? {}
  const home = dshHome || state.dshHome
  const port = Number(args.port ?? state.webPort ?? 3080)
  const trustedHosts = state.tailnet?.enabled === true ? (state.tailnet.trustedHosts ?? []) : []
  const logsDir = path.join(home, 'logs')
  mkdirp(logsDir)
  const supervisorLog = new RotatingLog(path.join(logsDir, 'supervisor.log'), { maxBytes: options.maxLogBytes ?? 5 * 1024 * 1024 })
  const webLog = new RotatingLog(path.join(logsDir, 'web.log'), { maxBytes: options.maxLogBytes ?? 10 * 1024 * 1024 })
  const instance = acquireSupervisorInstance(home, {
    fs: fsDefault,
    pid: process.pid,
    host: process.env.COMPUTERNAME ?? process.env.HOSTNAME,
  })
  if (instance.ok !== true) {
    supervisorLog.write(`[${new Date().toISOString()}] another supervisor (pid ${String(instance.holder?.pid ?? 'unknown')}) already owns ${home}; exiting\n`)
    if (options.exitOnBusy === false) return undefined
    process.exit(1)
  }
  const lingering = cleanupLingeringSupervisors({
    prefix,
    dshHome: home,
    exceptPid: process.pid,
    listProcesses: options.listProcesses,
    isPidAlive: options.isPidAlive,
  })
  if (lingering.killed.length > 0) {
    supervisorLog.write(`[${new Date().toISOString()}] terminated lingering supervisor(s) for this install: ${lingering.killed.join(', ')}\n`)
  }
  const childEnv = {
    ...process.env,
    DSH_HOME: home,
    PATH: `${path.dirname(process.execPath)}${path.delimiter}${path.join(prefix, 'bin')}${path.delimiter}${process.env.PATH ?? ''}`,
  }
  const specsForSpawn = () => resolveSupervisorChildSpecs({
    prefix,
    home,
    port,
    profile: args.profile ?? 'web',
    trustedHosts,
    env: childEnv,
    childEnv: { DSH_HOME: home },
    workers: state.workers ?? [],
    worker: args.worker === true,
    workerSourceHome: state.dshHome ? path.join(state.dshHome, 'profiles', 'web') : '',
    onData: (chunk) => webLog.write(chunk),
  })
  let handle
  const finish = (code = 0) => {
    if (handle !== undefined) handle.stop()
    releaseSupervisorInstance(instance, { fs: fsDefault })
    process.exit(code)
  }
  const supervisor = new Supervisor({
    prefix,
    home,
    port,
    profile: args.profile ?? 'web',
    childSpecs: specsForSpawn,
    log: (line) => supervisorLog.write(`${line}\n`),
    onStopped: () => finish(0),
  })
  supervisor.writeState()
  handle = supervisor.run()
  // Stop only on explicit `state/supervisor.stop` control file or SIGINT/SIGTERM.
  // Never hook stdin `end`/`close`: detached/Scheduled-Task launches pass NUL /
  // `stdio: 'ignore'`, where `process.stdin.isTTY` is `undefined` (not `false`)
  // and Node immediately emits `end`, which would kill the supervisor at boot.
  for (const signal of ['SIGINT', 'SIGTERM']) {
    try { process.on(signal, () => finish(0)) } catch { /* unsupported */ }
  }
  return supervisor
}

export function parseSupervisorArgs(argv) {
  const parsed = {}
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]
    if (token === '--prefix') { parsed.prefix = argv[index + 1]; index += 1 } else if (token === '--dsh-home') { parsed['dsh-home'] = argv[index + 1]; index += 1 } else if (token === '--port') { parsed.port = argv[index + 1]; index += 1 } else if (token === '--profile') { parsed.profile = argv[index + 1]; index += 1 } else if (token === '--worker') { parsed.worker = true }
  }
  return parsed
}

/** Whether two snapshots prove a restart happened (PID or generation moved). */
export function restartConfirmed(baseline, current) {
  if (!baseline || !current) return false
  if (typeof baseline.generation === 'number' && typeof current.generation === 'number' && current.generation !== baseline.generation) return true
  if (baseline.pid !== undefined && current.pid !== undefined && baseline.pid !== current.pid) return true
  if (baseline.childPid !== undefined && current.childPid !== undefined && baseline.childPid !== current.childPid) return true
  return false
}

export function supervisorIdentity(dshHome, options = {}) {
  const state = readSupervisorState(dshHome)
  if (!state || typeof state !== 'object') return undefined
  return {
    pid: state.pid,
    generation: state.generation,
    childPid: state.childPid ?? null,
    status: state.status,
    startedAt: state.startedAt,
  }
}

const isMain = process.argv[1] !== undefined && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
if (isMain && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  runSupervisor()
}

export { rmWithRetry }
