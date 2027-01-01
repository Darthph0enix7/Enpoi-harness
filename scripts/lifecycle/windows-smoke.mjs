#!/usr/bin/env node
/**
 * Real Windows smoke orchestrator (run by .github/workflows/windows-smoke.yml
 * on a GitHub-hosted Windows runner — win32-x64 and win32-arm64 — after the
 * release zip is extracted into a clean prefix).
 *
 * Exercises, against the real extracted release tree:
 *   1. lifecycle install (--no-service) + active.json + shims
 *   2. dsh.cmd --version and dsh.cmd doctor --json
 *   3. arch-native layout (onnxruntime-node napi-v6/win32/<arch>, node-pty
 *      prebuilds/win32-<arch>, @img/sharp-win32-<arch>, tmeet x64-kept /
 *      arm64-dropped), onnxruntime-node CPU inference (VC++ runtime + stripped
 *      DirectML), cmd.exe batch trampoline quoting
 *   4. apps/enpoi-tui/lib/types/index.js import
 *   5. ENPOI TUI CLI launcher (bin/dsh-tui.js) presence + argument forwarding
 *      (the launcher boots the interactive TUI for every arg — no --help — so
 *      forwarding is proven against a fixture compiled entry, bounded 30s)
 *   6. ConPTY terminal via the extracted node-pty + powershell.exe
 *      (scripts/lifecycle/windows-conpty-smoke.mjs — separate process so a
 *      node-pty conout worker can never keep the smoke process alive)
 *   7. enpoi-capabilities policy/rails + enpoi-memory SQLite smoke
 *      (scripts/lifecycle/windows-agent-smoke.mjs)
 *   8. supervisor start -> HTTP healthy -> restart request -> generation
 *      bumped -> HTTP healthy -> clean stop via control file
 *   9. update lifecycle: rollback on failed health, K=1 prune, KEEP_FAILED=0,
 *      .cache cleanup, successful update and shim resolution
 *  10. clean uninstall (prefix removed, DSH_HOME preserved)
 *  11. scripts/install.ps1 -DryRun AND a real offline install from the release
 *      zip (-Source <zip> -NoService -NoPath -SkipVCRedist), verify
 *      active.json + dsh.cmd --version, then remove the scratch prefix
 *  12. schtasks create/query/delete round-trip (test task always deleted)
 *
 * Usage: node scripts/lifecycle/windows-smoke.mjs --tree <extracted-tree>
 *          --prefix <clean-prefix> --home <dsh-home>
 *          [--arch x64|arm64] [--zip <release.zip>]
 */
import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { spawn, spawnSync } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { findFreePort, httpHealth } from './adapters/net.mjs'

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url))

function parseArgs(argv) {
  const options = {}
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]
    if (token === '--tree' || token === '--prefix' || token === '--home' || token === '--arch' || token === '--zip') {
      options[token.slice(2)] = argv[index + 1]
      index += 1
    }
  }
  return options
}

function run(label, command, args, options = {}) {
  const result = spawnSync(command, args, {
    encoding: 'utf8',
    timeout: options.timeout ?? 600_000,
    cwd: options.cwd,
    env: options.env ?? process.env,
    windowsHide: true,
    shell: options.shell ?? false,
  })
  const ok = result.error === undefined && result.status === 0
  if (options.echo !== false) {
    if (result.stdout) process.stdout.write(result.stdout)
    if (result.stderr) process.stderr.write(result.stderr)
  }
  if (!ok && options.allowFailure !== true) {
    throw new Error(`${label} failed (status ${String(result.status)}): ${result.error?.message ?? ''}`)
  }
  return { ok, status: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '' }
}

/**
 * Spawn-based bounded runner for long child trees (install.ps1): on timeout the
 * whole process tree is killed with taskkill /T /F so a grandchild can never
 * keep the stdio pipes open and wedge spawnSync.
 */
function runAsync(label, command, args, options = {}) {
  const timeout = options.timeout ?? 600_000
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: options.env ?? process.env,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    let timedOut = false
    child.stdout.on('data', (chunk) => {
      const text = String(chunk)
      stdout += text
      if (options.echo !== false) process.stdout.write(text)
    })
    child.stderr.on('data', (chunk) => {
      const text = String(chunk)
      stderr += text
      if (options.echo !== false) process.stderr.write(text)
    })
    const timer = setTimeout(() => {
      timedOut = true
      killTree(child.pid)
    }, timeout)
    child.on('error', (error) => {
      clearTimeout(timer)
      reject(new Error(`${label} failed: ${error.message}`))
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      if (timedOut) {
        reject(new Error(`${label} timed out after ${String(timeout)}ms`))
        return
      }
      if (code !== 0 && options.allowFailure !== true) {
        reject(new Error(`${label} failed (status ${String(code)}): ${stderr.slice(-2000)}`))
        return
      }
      resolve({ ok: code === 0, status: code, stdout, stderr })
    })
  })
}

function sleep(ms) { return new Promise(resolve => setTimeout(resolve, ms)) }

function readJsonFile(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) } catch { return undefined }
}

function rmRetry(target) {
  try { fs.rmSync(target, { recursive: true, force: true, maxRetries: 6, retryDelay: 500 }) } catch (error) {
    console.warn(`windows-smoke: cleanup warning for ${target}: ${error instanceof Error ? error.message : String(error)}`)
  }
}

/** Stable content hash of a folder tree (optionally skipping top-level names). */
function hashTree(root, options = {}) {
  const hash = createHash('sha256')
  const skip = new Set(options.skip ?? [])
  const walk = (dir, rel) => {
    let names = []
    try { names = fs.readdirSync(dir).sort() } catch { return }
    for (const name of names) {
      if (rel === '' && skip.has(name)) continue
      const full = path.join(dir, name)
      const key = rel === '' ? name : `${rel}/${name}`
      let stat
      try { stat = fs.lstatSync(full) } catch { continue }
      if (stat.isDirectory()) { hash.update(`D:${key}\n`); walk(full, key) } else if (stat.isFile()) {
        hash.update(`F:${key}:`)
        hash.update(fs.readFileSync(full))
        hash.update('\n')
      } else hash.update(`L:${key}\n`)
    }
  }
  walk(root, '')
  return hash.digest('hex')
}

/** Path -> content hash of every file, so a difference can be named. */
function fileManifest(root, options = {}) {
  const skip = new Set(options.skip ?? [])
  const files = new Map()
  const walk = (dir, rel) => {
    let names = []
    try { names = fs.readdirSync(dir).sort() } catch { return }
    for (const name of names) {
      if (rel === '' && skip.has(name)) continue
      const full = path.join(dir, name)
      const key = rel === '' ? name : `${rel}/${name}`
      let stat
      try { stat = fs.lstatSync(full) } catch { continue }
      if (stat.isDirectory()) { walk(full, key); continue }
      let value = 'link'
      if (stat.isFile()) {
        try { value = createHash('sha256').update(fs.readFileSync(full)).digest('hex') } catch (error) { value = `unreadable:${error.code}` }
      }
      files.set(key, value)
    }
  }
  walk(root, '')
  return files
}

function manifestDiff(before, after) {
  return [
    ...[...before.keys()].filter(key => !after.has(key)).map(key => `removed ${key}`),
    ...[...before.keys()].filter(key => after.has(key) && after.get(key) !== before.get(key)).map(key => `changed ${key}`),
    ...[...after.keys()].filter(key => !before.has(key)).map(key => `added ${key}`),
  ]
}

/**
 * Files the running service writes on its own: logs and SQLite side files.
 * Their content may change during a check; their removal is still a failure.
 */
function isLiveServiceWrite(difference) {
  return /^(?:changed|added) (?:.*\/)?(?:logs\/.+|[^/]+\.sqlite-(?:shm|wal))$/u.test(difference)
}

function findRuntimeNodeExe(prefix) {
  const root = path.join(prefix, 'runtime', 'node')
  const stack = [root]
  while (stack.length > 0) {
    const dir = stack.pop()
    let entries = []
    try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { continue }
    for (const entry of entries) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) stack.push(full)
      else if (entry.name.toLowerCase() === 'node.exe') return full
    }
  }
  return undefined
}

function killTree(pid) {
  if (!Number.isInteger(pid)) return
  if (process.platform === 'win32') {
    try { spawnSync('taskkill.exe', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }) } catch { /* gone */ }
  } else {
    try { process.kill(-pid, 'SIGTERM') } catch { try { process.kill(pid, 'SIGTERM') } catch { /* gone */ } }
  }
}

function failedTreeNames(harness) {
  try { return fs.readdirSync(harness).filter(name => name.includes('.failed-')) } catch { return [] }
}

function activeVersion(prefix) {
  const active = readJsonFile(path.join(prefix, 'harness', 'active.json'))
  return active?.version ?? active?.dir
}

const PROFILE_REQUIRED_BUNDLES = [
  'dsh-enpoi-model-chains', 'dsh-enpoi-capabilities', 'dsh-enpoi-update-check', 'dsh-fast', 'dsh-context',
]
const PROFILE_REQUIRED_PACKAGES = [
  'dsh-enpoi-model-chains', 'dsh-enpoi-capabilities', 'dsh-enpoi-update-check',
  'dsh-fast', 'dsh-context', 'dsh-context-lens', 'dsh-compressor',
  '@linxin666/dsh-client-ui-skin-center', '@xterm/xterm', 'ws', 'zod', 'lightningcss',
]

function assertNoSymlinks(root, label) {
  const stack = [root]
  while (stack.length > 0) {
    const current = stack.pop()
    const stat = fs.lstatSync(current)
    if (stat.isSymbolicLink()) throw new Error(`${label}: symlink left in seeded profile: ${current}`)
    if (stat.isDirectory()) for (const name of fs.readdirSync(current)) stack.push(path.join(current, name))
  }
}

/** Assert the seeded $DSH_HOME/profiles/web carries the full Enpoi profile. */
function verifySeededProfile(home, label) {
  const profile = path.join(home, 'profiles', 'web')
  const manifestPath = path.join(profile, 'package.json')
  if (!fs.existsSync(manifestPath)) throw new Error(`${label}: profile was not seeded at ${profile}`)
  const manifest = readJsonFile(manifestPath) ?? {}
  const dependencies = manifest.dependencies ?? {}
  const bundles = manifest?.dsh?.profile?.bundles ?? []
  if (!Array.isArray(bundles) || bundles.length === 0) throw new Error(`${label}: seeded package.json carries no bundles`)
  for (const name of PROFILE_REQUIRED_BUNDLES) {
    if (!(name in dependencies)) throw new Error(`${label}: seeded package.json dependencies missing ${name}`)
    if (!bundles.includes(name)) throw new Error(`${label}: seeded package.json bundles missing ${name}`)
  }
  for (const name of PROFILE_REQUIRED_PACKAGES) {
    const dir = path.join(profile, 'node_modules', ...name.split('/'))
    if (!fs.existsSync(path.join(dir, 'package.json'))) throw new Error(`${label}: seeded profile node_modules missing ${name}`)
  }
  for (const bundle of ['dsh-enpoi-model-chains', 'dsh-enpoi-capabilities']) {
    const lib = path.join(profile, 'node_modules', ...bundle.split('/'), 'lib', 'index.js')
    if (!fs.existsSync(lib)) throw new Error(`${label}: seeded bundle ${bundle} has no lib/index.js`)
  }
  for (const rel of ['cordis.patch.yml', 'skins/summer-liquid-glass/skin.css', 'skills']) {
    if (!fs.existsSync(path.join(profile, ...rel.split('/')))) throw new Error(`${label}: seeded profile missing ${rel}`)
  }
  if (!fs.readFileSync(path.join(profile, 'cordis.patch.yml'), 'utf8').includes('- id: enpoi-orchestration')) {
    throw new Error(`${label}: seeded cordis.patch.yml is not the shipped template`)
  }
  if (!fs.existsSync(path.join(profile, '.shipped-files.tsv'))) throw new Error(`${label}: seeded profile missing .shipped-files.tsv`)
  assertNoSymlinks(profile, label)
  for (const homeFile of ['settings.yaml', 'skin-center-active.json', path.join('skins', 'summer-liquid-glass', 'skin.css')]) {
    if (!fs.existsSync(path.join(home, homeFile))) throw new Error(`${label}: home seed missing ${homeFile}`)
  }
  // The release-owned worker packages must not enter the human profile.
  for (const worker of ['enpoi-jarvis-worker', 'enpoi-job-guard', 'enpoi-worker-credentials']) {
    if (fs.existsSync(path.join(profile, 'packages', worker))) {
      throw new Error(`${label}: worker package dir leaked into profile: ${worker}`)
    }
    if (fs.existsSync(path.join(profile, 'node_modules', `dsh-${worker}`))) {
      throw new Error(`${label}: worker package leaked into profile node_modules: dsh-${worker}`)
    }
  }
  const summary = `windows-smoke: ${label}: profile seeded (${String(bundles.length)} bundles, `
    + `${String(Object.keys(dependencies).length)} deps, zero symlinks)`
  console.log(summary)
}

/** Find an installed npm package dir in a (hoisted or .pnpm) node_modules tree. */
function locatePackage(tree, name) {
  const segments = name.split('/')
  const basenames = [path.join(tree, 'node_modules'), path.join(tree, 'profile', 'web', 'node_modules')]
  for (const base of basenames) {
    const direct = path.join(base, ...segments)
    if (fs.existsSync(path.join(direct, 'package.json'))) return direct
    const pnpmDir = path.join(base, '.pnpm')
    let entries = []
    try { entries = fs.readdirSync(pnpmDir) } catch { entries = [] }
    const escaped = name.replace('/', '+')
    for (const entry of entries) {
      if (!entry.startsWith(`${escaped}@`) && !entry.startsWith(`${segments.at(-1)}@`)) continue
      const candidate = path.join(pnpmDir, entry, 'node_modules', ...segments)
      if (fs.existsSync(path.join(candidate, 'package.json'))) return candidate
    }
  }
  return undefined
}

function listTree(root, options = {}) {
  const files = []
  const stack = [root]
  while (stack.length > 0) {
    const current = stack.pop()
    let stat
    try { stat = fs.lstatSync(current) } catch { continue }
    if (stat.isSymbolicLink()) continue
    if (stat.isDirectory()) {
      let names = []
      try { names = fs.readdirSync(current) } catch { continue }
      for (const name of names) stack.push(path.join(current, name))
      continue
    }
    if (stat.isFile() && (options.filter === undefined || options.filter(current))) files.push(current)
  }
  return files
}

async function waitForWeb(port, timeoutMs = 180_000) {
  const deadline = Date.now() + timeoutMs
  const healthUrl = `http://127.0.0.1:${String(port)}/health`
  const rootUrl = `http://127.0.0.1:${String(port)}/`
  let last = ''
  while (Date.now() < deadline) {
    if (await httpHealth(healthUrl, { timeoutMs: 1500 })) return true
    try {
      const response = await fetch(rootUrl, { redirect: 'manual' })
      if (response.status > 0 && response.status < 500) return true
      last = `root status ${String(response.status)}`
    } catch (error) {
      last = error instanceof Error ? error.message : String(error)
    }
    await sleep(1000)
  }
  throw new Error(`windows-smoke: web did not answer on port ${String(port)} within ${String(timeoutMs)}ms (${last})`)
}

function serviceDiagnostics(prefix, home) {
  const parts = []
  for (const file of [
    path.join(home, 'state', 'supervisor.json'),
    path.join(prefix, 'harness', 'active.json'),
    path.join(prefix, 'logs', 'install.log'),
    path.join(home, 'logs', 'supervisor.log'),
    path.join(home, 'logs', 'web.log'),
  ]) {
    try { parts.push(`--- ${file} ---\n${fs.readFileSync(file, 'utf8').slice(-4000)}`) } catch { parts.push(`--- ${file} (absent) ---`) }
  }
  try { parts.push(`--- supervisors ---\n${supervisorProcessIds(prefix).join(', ')}`) } catch { /* ignore */ }
  return redactSecrets(parts.join('\n'))
}

/** Recent Windows crash records of node.exe (native crashes leave nothing in web.log). */
function crashRecords() {
  const script = "Get-WinEvent -FilterHashtable @{LogName='Application'; ProviderName='Application Error','Windows Error Reporting'; StartTime=(Get-Date).AddMinutes(-15)} -MaxEvents 6 -ErrorAction SilentlyContinue | ForEach-Object { $_.TimeCreated.ToString('o') + ' ' + $_.Message }"
  const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8', windowsHide: true, timeout: 60_000 })
  return `--- crash records ---\n${String(result.stdout ?? '').trim().slice(0, 6000) || '(none)'}`
}

async function waitForSupervisorRunning(stateFile, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs
  let last
  while (Date.now() < deadline) {
    last = readJsonFile(stateFile)
    if (last && last.status === 'running' && Number.isInteger(last.pid) && last.childPid) return last
    await sleep(100)
  }
  throw new Error(`windows-smoke: ${label}: supervisor did not reach running (state=${JSON.stringify(last)})`)
}

function redactSecrets(text) {
  return String(text ?? '')
    .replace(/sk-[A-Za-z0-9_-]{8,}/gu, '[REDACTED]')
    .replace(/gh[pousr]_[A-Za-z0-9]{8,}/gu, '[REDACTED]')
    .replace(/github_pat_[A-Za-z0-9_]{8,}/gu, '[REDACTED]')
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/giu, 'Bearer [REDACTED]')
    .replace(/((?:api[_-]?key|token|secret|password)\s*[:=]\s*["']?)[^\s"']+/giu, '$1[REDACTED]')
}

function processPriority(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return null
  const result = spawnSync('powershell.exe', [
    '-NoProfile', '-NonInteractive', '-Command',
    `$p = Get-Process -Id ${String(pid)} -ErrorAction SilentlyContinue; if ($p) { Write-Output ($p.PriorityClass.ToString() + '|' + $p.BasePriority) }`,
  ], { encoding: 'utf8', windowsHide: true, timeout: 30_000 })
  if (result.error !== undefined || result.status !== 0) return null
  const line = String(result.stdout ?? '').trim()
  return line === '' ? null : line
}

function taskSettings(task) {
  const result = spawnSync('schtasks.exe', ['/Query', '/TN', task, '/XML'], { encoding: 'utf8', windowsHide: true, timeout: 30_000 })
  if (result.error !== undefined || result.status !== 0) return { ok: false, error: result.error?.message ?? String(result.stderr ?? '').trim() }
  const xml = String(result.stdout ?? '')
  const field = (name) => new RegExp(`<${name}>([^<]*)</${name}>`, 'iu').exec(xml)?.[1]?.trim()
  return {
    ok: true,
    disallowStartIfOnBatteries: field('DisallowStartIfOnBatteries'),
    stopIfGoingOnBatteries: field('StopIfGoingOnBatteries'),
    priority: field('Priority'),
    executionTimeLimit: field('ExecutionTimeLimit'),
    runLevel: field('RunLevel'),
    logonType: field('LogonType'),
    userId: field('UserId'),
  }
}

async function waitForWebTimed(port, timeoutMs, pollMs = 250) {
  const start = Date.now()
  const deadline = start + timeoutMs
  const healthUrl = `http://127.0.0.1:${String(port)}/health`
  const rootUrl = `http://127.0.0.1:${String(port)}/`
  let last = ''
  while (Date.now() < deadline) {
    if (await httpHealth(healthUrl, { timeoutMs: 1000 })) return Date.now() - start
    try {
      const response = await fetch(rootUrl, { redirect: 'manual' })
      if (response.status > 0 && response.status < 500) return Date.now() - start
      last = `root status ${String(response.status)}`
    } catch (error) {
      last = error instanceof Error ? error.message : String(error)
    }
    await sleep(pollMs)
  }
  throw new Error(`windows-smoke: web did not answer on port ${String(port)} within ${String(timeoutMs)}ms (${last})`)
}

const CONTROL_FILES = ['supervisor.stop', 'restart.request', 'drain.request', 'drain.done']

function assertNoControlFiles(home, label) {
  for (const name of CONTROL_FILES) {
    const file = path.join(home, 'state', name)
    if (fs.existsSync(file)) throw new Error(`windows-smoke: ${label}: control file left behind: ${file}`)
  }
}

function supervisorProcessIds(prefix) {
  const script = [
    'Get-CimInstance Win32_Process -Filter "Name=\'node.exe\'"',
    '| Where-Object { $_.CommandLine -and $_.CommandLine.ToLower().Contains($env:DSH_SMOKE_PREFIX.ToLower()) -and $_.CommandLine.ToLower().Contains(\'supervisor\') }',
    '| ForEach-Object { $_.ProcessId }',
  ].join(' ')
  const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
    encoding: 'utf8', windowsHide: true, timeout: 30_000,
    env: { ...process.env, DSH_SMOKE_PREFIX: prefix },
  })
  if (result.error !== undefined || result.status !== 0) {
    throw new Error(`windows-smoke: could not list supervisor processes: ${result.error?.message ?? result.stderr}`)
  }
  return String(result.stdout ?? '').split(/\r?\n/u).map(line => line.trim()).filter(line => /^\d+$/u.test(line)).map(Number)
}

async function assertSingleSupervisor(prefix, label) {
  let ids = []
  const deadline = Date.now() + 15_000
  while (Date.now() < deadline) {
    ids = supervisorProcessIds(prefix)
    if (ids.length === 1) {
      await sleep(1200)
      const settled = supervisorProcessIds(prefix)
      if (settled.length === 1 && settled[0] === ids[0]) return ids[0]
      ids = settled
    }
    await sleep(500)
  }
  throw new Error(`windows-smoke: ${label}: expected exactly one supervisor for ${prefix}, found ${ids.length} (${ids.join(', ')})`)
}

function assertTaskSettings(settings, task) {
  const expected = {
    disallowStartIfOnBatteries: 'false',
    stopIfGoingOnBatteries: 'false',
    priority: '4',
    executionTimeLimit: 'PT0S',
    logonType: 'InteractiveToken',
  }
  if (!settings?.ok) throw new Error(`windows-smoke: could not read back task settings for ${String(task)}: ${JSON.stringify(settings)}`)
  for (const [key, want] of Object.entries(expected)) {
    if (settings[key] !== want) {
      throw new Error(`windows-smoke: task ${String(task)} setting ${key}=${JSON.stringify(settings[key])} expected ${JSON.stringify(want)} (${JSON.stringify(settings)})`)
    }
  }
  // Task Scheduler omits RunLevel when it is the default LeastPrivilege.
  if (settings.runLevel !== undefined && settings.runLevel !== 'LeastPrivilege') {
    throw new Error(`windows-smoke: task ${String(task)} RunLevel=${JSON.stringify(settings.runLevel)} expected LeastPrivilege (${JSON.stringify(settings)})`)
  }
  if (typeof settings.userId !== 'string' || settings.userId === '') {
    throw new Error(`windows-smoke: task ${String(task)} has no logon UserId (${JSON.stringify(settings)})`)
  }
}

async function startServiceForSmoke(prefix, home, port, env, node, engine, tree) {
  const statePath = path.join(prefix, 'harness', 'install-state.json')
  const state = readJsonFile(statePath)
  if (!state) throw new Error(`windows-smoke: service start: missing ${statePath}`)
  fs.writeFileSync(statePath, JSON.stringify({ ...state, webPort: port }, null, 2))
  const stateFile = path.join(home, 'state', 'supervisor.json')
  const taskStart = Date.now()
  const installed = run('service install', node, [engine, 'service', 'install', '--prefix', prefix, '--dsh-home', home], {
    env, allowFailure: true, echo: true, timeout: 120_000,
  })
  const installMs = Date.now() - taskStart
  const serviceUnit = readJsonFile(statePath)?.serviceUnit ?? undefined
  if (installed.status !== 0 || serviceUnit === undefined) {
    throw new Error(`windows-smoke: Scheduled Task install failed (status ${String(installed.status)}, task ${String(serviceUnit)})\n${serviceDiagnostics(prefix, home)}`)
  }
  const settings = taskSettings(serviceUnit)
  console.log(`windows-smoke: service install (${serviceUnit}) ms=${String(installMs)} settings=${JSON.stringify(settings)}`)
  assertTaskSettings(settings, serviceUnit)
  let taskSup
  try {
    taskSup = await waitForSupervisorRunning(stateFile, 45_000, 'task service start')
  } catch (error) {
    throw new Error(`${error instanceof Error ? error.message : String(error)}\n${serviceDiagnostics(prefix, home)}`)
  }
  const supMs = Date.now() - taskStart
  const supPriority = processPriority(taskSup.pid)
  const webPriority = processPriority(taskSup.childPid)
  let webMs
  try {
    webMs = await waitForWebTimed(port, 45_000)
  } catch (error) {
    throw new Error(`windows-smoke: Scheduled Task start missed its limit: ${error instanceof Error ? error.message : String(error)}\n${serviceDiagnostics(prefix, home)}`)
  }
  const taskMetrics = {
    mode: 'task',
    installMs,
    supervisorMs: supMs,
    webMs,
    supervisorPid: taskSup.pid,
    webPid: taskSup.childPid,
    supervisorPriority: supPriority,
    webPriority,
    settings,
  }
  console.log(`windows-smoke: task-start metrics ${JSON.stringify(taskMetrics)}`)
  return taskMetrics
}

function writeChildWebLauncher(prefix, label, launcherModule) {
  const file = path.join(prefix, `.child-web-${label}.mjs`)
  const lines = [
    "import { existsSync } from 'node:fs'",
    "import { launchUpdater } from " + JSON.stringify(pathToFileURL(launcherModule).href),
    'const config = JSON.parse(process.argv[2])',
    'const outcome = launchUpdater({',
    '  home: config.home, prefix: config.prefix, shim: config.shim,',
    "  flag: '--apply', runId: config.runId, logPath: config.logPath, pidFile: config.pidFile, platform: 'win32',",
    '})',
    "process.stdout.write(JSON.stringify(outcome) + '\\n')",
    'if (config.exitFile) {',
    '  const timer = setInterval(() => { if (existsSync(config.exitFile)) process.exit(0) }, 100)',
    '  timer.unref()',
    '} else if (config.stayAlive) {',
    '  setInterval(() => {}, 1000)',
    '} else {',
    '  process.exit(0)',
    '}',
    '',
  ]
  fs.writeFileSync(file, lines.join('\n'))
  return file
}

async function runChildWebUpdate(label, options) {
  const { prefix, home, port, env, node, engine, tree, expectedVersion, launcherModule, stayAlive, killParent } = options
  const target = `${expectedVersion}-web-${label}`
  const logPath = path.join(home, 'update-check', `child-${label}.log`)
  const pidFile = path.join(home, 'update-check', `child-${label}.pid`)
  fs.mkdirSync(path.dirname(logPath), { recursive: true })
  fs.rmSync(pidFile, { force: true })
  run(`prepare child-web ${label}`, node, [
    engine, 'update', '--prefix', prefix, '--dsh-home', home, '--source', tree,
    '--target-version', target, '--prepare', '--no-path', '--keep-versions', '1', '--keep-failed', '0',
  ], { env, timeout: 600_000 })
  const script = writeChildWebLauncher(prefix, label, launcherModule)
  const exitFile = path.join(home, 'update-check', `child-${label}.exit`)
  fs.rmSync(exitFile, { force: true })
  const config = {
    home, prefix, shim: path.join(prefix, 'bin', 'dsh.cmd'), runId: `smoke${label}`,
    logPath, pidFile, stayAlive, exitFile: stayAlive ? undefined : exitFile,
  }
  const parent = spawn(node, [script, JSON.stringify(config)], {
    cwd: tree, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
  })
  let parentOutput = ''
  parent.stdout.on('data', chunk => { parentOutput += String(chunk) })
  parent.stderr.on('data', chunk => { parentOutput += String(chunk) })
  const pidDeadline = Date.now() + 30_000
  while (Date.now() < pidDeadline && !fs.existsSync(pidFile)) await sleep(200)
  if (!fs.existsSync(pidFile)) {
    let logTail = ''
    try { logTail = fs.readFileSync(logPath, 'utf8').slice(-2000) } catch { /* no log */ }
    throw new Error(`windows-smoke: child-web ${label}: updater pid file never appeared (${parentOutput}) log=${logTail}`)
  }
  const updaterPid = Number(fs.readFileSync(pidFile, 'utf8').trim())
  if (!Number.isInteger(updaterPid) || updaterPid <= 0) throw new Error(`windows-smoke: child-web ${label}: invalid updater pid ${String(updaterPid)}`)
  if (killParent) {
    killTree(parent.pid)
    await Promise.race([new Promise(resolve => parent.once('exit', resolve)), sleep(5000)])
  } else {
    fs.writeFileSync(exitFile, 'exit\n')
    await Promise.race([new Promise(resolve => parent.once('exit', resolve)), sleep(5000)])
  }
  const deadline = Date.now() + 300_000
  while (Date.now() < deadline) {
    if (activeVersion(prefix) === target) break
    await sleep(1000)
  }
  if (activeVersion(prefix) !== target) throw new Error(`windows-smoke: child-web ${label}: update did not switch to ${target} (active ${String(activeVersion(prefix))})`)
  await waitForWeb(port)
  assertNoControlFiles(home, `child-web ${label}`)
  await assertSingleSupervisor(prefix, `child-web ${label}`)
  // Let the detached updater finish pruning and release the update lock before
  // the next smoke step starts another update.
  const harnessDir = path.join(prefix, 'harness')
  const settleDeadline = Date.now() + 180_000
  let settled = false
  while (Date.now() < settleDeadline) {
    const marker = readJsonFile(path.join(harnessDir, '.update-run.json'))
    const lockHeld = fs.existsSync(path.join(harnessDir, '.update.lock'))
    if (!lockHeld && marker && marker.target === target && ['done', 'failed', 'rolledback', 'cancelled'].includes(marker.phase)) {
      settled = true
      break
    }
    await sleep(500)
  }
  if (!settled) throw new Error(`windows-smoke: child-web ${label}: updater did not settle (updaterPid=${String(updaterPid)}, lock=${String(fs.existsSync(path.join(harnessDir, '.update.lock')))}, marker=${JSON.stringify(readJsonFile(path.join(harnessDir, '.update-run.json')))})`)
  console.log(`windows-smoke: child-web ${label} updater (pid ${String(updaterPid)}) survived ${killParent ? 'taskkill /T /F of its web parent' : 'its web parent exiting'} and switched to ${target}`)
  fs.rmSync(script, { force: true })
}

/** Step 3: target-arch native layout assertions (prune contract for win32-<arch>). */
function verifyArchLayout(tree, arch) {
  const otherArch = arch === 'x64' ? 'arm64' : 'x64'
  const targetKey = `win32-${arch}`

  // onnxruntime-node: keep only bin/napi-v*/win32/<arch> (DirectML/dx stripped).
  const onnxDir = locatePackage(tree, 'onnxruntime-node')
  if (onnxDir === undefined) throw new Error('arch check: onnxruntime-node not found in release tree')
  const onnxBin = path.join(onnxDir, 'bin')
  for (const dll of ['onnxruntime.dll', 'onnxruntime_binding.node']) {
    const file = path.join(onnxBin, 'napi-v6', 'win32', arch, dll)
    if (!fs.existsSync(file)) throw new Error(`arch check: onnxruntime-node missing ${path.relative(tree, file)}`)
  }
  const foreignOnnx = path.join(onnxBin, 'napi-v6', 'win32', otherArch)
  if (fs.existsSync(foreignOnnx)) throw new Error(`arch check: onnxruntime-node kept foreign ${foreignOnnx}`)
  for (const osDir of fs.readdirSync(onnxBin)) {
    const osPath = path.join(onnxBin, osDir)
    if (!fs.statSync(osPath).isDirectory()) continue
    for (const name of fs.readdirSync(osPath)) {
      if (name !== 'win32') throw new Error(`arch check: onnxruntime-node kept foreign OS ${path.relative(tree, path.join(osPath, name))}`)
    }
  }
  for (const file of listTree(onnxBin)) {
    const lower = path.basename(file).toLowerCase()
    if (lower.includes('directml') || lower.includes('dxcompiler') || lower.includes('dxil')) {
      throw new Error(`arch check: onnxruntime-node kept ${path.relative(tree, file)}`)
    }
    if (lower.includes('cuda') || lower.includes('tensorrt')) {
      throw new Error(`arch check: onnxruntime-node kept ${path.relative(tree, file)}`)
    }
  }
  console.log(`windows-smoke: onnxruntime-node native layout ok for ${targetKey}`)

  // node-pty: only prebuilds/win32-<arch>, no .pdb debug symbols.
  const ptyDir = locatePackage(tree, 'node-pty')
  if (ptyDir === undefined) throw new Error('arch check: node-pty not found in release tree')
  const prebuilds = path.join(ptyDir, 'prebuilds')
  const prebuildEntries = fs.existsSync(prebuilds) ? fs.readdirSync(prebuilds) : []
  if (!prebuildEntries.includes(targetKey)) {
    throw new Error(`arch check: node-pty prebuilds missing ${targetKey} (have ${prebuildEntries.join(', ')})`)
  }
  for (const entry of prebuildEntries) {
    if (entry.startsWith('win32-') && entry !== targetKey) throw new Error(`arch check: node-pty kept foreign prebuild ${entry}`)
  }
  for (const binary of ['conpty.node', 'conpty_console_list.node']) {
    const file = path.join(prebuilds, targetKey, binary)
    if (!fs.existsSync(file)) throw new Error(`arch check: node-pty missing prebuilds/${targetKey}/${binary}`)
  }
  const pdbs = listTree(prebuilds, { filter: file => file.toLowerCase().endsWith('.pdb') })
  if (pdbs.length > 0) throw new Error(`arch check: node-pty kept debug symbols: ${pdbs.map(p => path.relative(tree, p)).join(', ')}`)
  console.log(`windows-smoke: node-pty prebuilds ok (${targetKey} only, no .pdb)`)

  // @tencentcloud/tmeet: x64 keeps tmeet-Windows-x86_64.exe; arm64 drops all.
  const tmeetDir = locatePackage(tree, '@tencentcloud/tmeet')
  if (tmeetDir === undefined) throw new Error('arch check: @tencentcloud/tmeet not found in release tree')
  const tmeetDist = path.join(tmeetDir, 'dist')
  const tmeetBins = fs.existsSync(tmeetDist) ? fs.readdirSync(tmeetDist).filter(name => name.startsWith('tmeet-')) : []
  if (arch === 'arm64') {
    if (tmeetBins.length > 0) throw new Error(`arch check: win32-arm64 kept tmeet binaries: ${tmeetBins.join(', ')}`)
    console.log('windows-smoke: tmeet binaries dropped for win32-arm64')
  } else {
    if (JSON.stringify(tmeetBins) !== JSON.stringify(['tmeet-Windows-x86_64.exe'])) {
      throw new Error(`arch check: expected only tmeet-Windows-x86_64.exe on win32-x64, got [${tmeetBins.join(', ')}]`)
    }
    console.log('windows-smoke: tmeet kept tmeet-Windows-x86_64.exe for win32-x64')
  }

  // @img/sharp-*: keep only the target pair when present.
  for (const nm of [path.join(tree, 'node_modules'), path.join(tree, 'profile', 'web', 'node_modules')]) {
    const imgDir = path.join(nm, '@img')
    if (!fs.existsSync(imgDir)) continue
    for (const entry of fs.readdirSync(imgDir)) {
      if (!/^sharp-(libvips-)?/.test(entry)) continue
      const expected = entry.startsWith('sharp-libvips-') ? `sharp-libvips-${targetKey}` : `sharp-${targetKey}`
      if (entry !== expected) throw new Error(`arch check: ${path.join(imgDir, entry)} is not the ${targetKey} package`)
    }
  }
}

/** Step 5: ENPOI TUI CLI launcher (bin/dsh-tui.js) argument forwarding. */
function tuiLauncherCheck(tree, prefix, env) {
  const launcher = path.join(tree, 'apps', 'enpoi-tui', 'bin', 'dsh-tui.js')
  const entry = path.join(tree, 'apps', 'enpoi-tui', 'lib', 'types', 'dsh-adapter', 'host-entry.js')
  for (const file of [launcher, entry]) {
    if (!fs.existsSync(file)) throw new Error(`tui launcher: missing ${file}`)
  }
  // bin/dsh-tui.js spawns host-entry.js for every argument and has no
  // --help/--version handler: running it against the real entry would start
  // the interactive TUI. Prove the launcher contract against a fixture entry
  // copied next to a copy of the launcher instead (never hangs, exits at once).
  const fixture = path.join(prefix, '.tui-launcher-fixture')
  rmRetry(fixture)
  try {
    fs.mkdirSync(path.join(fixture, 'bin'), { recursive: true })
    fs.mkdirSync(path.join(fixture, 'lib', 'types', 'dsh-adapter'), { recursive: true })
    const fixtureLauncher = path.join(fixture, 'bin', 'dsh-tui.js')
    fs.copyFileSync(launcher, fixtureLauncher)
    const fixtureEntry = path.join(fixture, 'lib', 'types', 'dsh-adapter', 'host-entry.js')
    fs.writeFileSync(fixtureEntry, [
      'console.log(JSON.stringify({ argv: process.argv.slice(2), resume: process.env.DSH_TUI_RESUME_SESSION ?? null }))',
      'process.exit(0)',
      '',
    ].join('\n'))
    const forwarded = spawnSync(process.execPath, [
      fixtureLauncher, '--resume', 'sess-smoke-42', '--backend', 'enpoi', 'hello world',
    ], { encoding: 'utf8', env, windowsHide: true, timeout: 30_000, cwd: tree })
    if (forwarded.error !== undefined || forwarded.status !== 0) {
      throw new Error(`tui launcher: fixture run failed (status ${String(forwarded.status)}): ${forwarded.error?.message ?? forwarded.stderr}`)
    }
    let parsed
    try { parsed = JSON.parse(forwarded.stdout.trim().split(/\r?\n/u).at(-1) ?? '') } catch {
      throw new Error(`tui launcher: fixture produced no JSON: ${forwarded.stdout}${forwarded.stderr}`)
    }
    if (JSON.stringify(parsed.argv) !== JSON.stringify(['hello world'])) {
      throw new Error(`tui launcher: argv forwarding mismatch: ${JSON.stringify(parsed.argv)}`)
    }
    if (parsed.resume !== 'sess-smoke-42') {
      throw new Error(`tui launcher: --resume did not map to DSH_TUI_RESUME_SESSION: ${JSON.stringify(parsed.resume)}`)
    }
    console.log('windows-smoke: TUI launcher forwards argv and --resume -> DSH_TUI_RESUME_SESSION (fixture entry, 30s bound)')
  } finally {
    rmRetry(fixture)
  }
}

/** Step 6: ConPTY terminal check through the extracted node-pty (child process). */
function conptyCheck(tree, arch, env) {
  const helper = fs.existsSync(path.join(tree, 'scripts', 'lifecycle', 'windows-conpty-smoke.mjs'))
    ? path.join(tree, 'scripts', 'lifecycle', 'windows-conpty-smoke.mjs')
    : path.join(SCRIPT_DIR, 'windows-conpty-smoke.mjs')
  run('conpty smoke', process.execPath, [helper, '--tree', tree, '--arch', arch], { env, timeout: 90_000 })
}

/** Step 11 helper: install.ps1 -DryRun plus a real offline install from the zip. */
async function installPs1Check(tree, zip, expectedVersion, env) {
  const script = path.join(tree, 'scripts', 'install.ps1')
  if (!fs.existsSync(script)) throw new Error(`install.ps1 check: missing ${script}`)
  const scratch2 = path.join(path.dirname(tree), 'dsh-installps1-prefix')
  const scratch2Home = path.join(path.dirname(tree), 'dsh-installps1-home')
  const outDir = path.join(path.dirname(tree), 'dsh-installps1-out')
  const binDir = path.join(scratch2, 'bin')
  rmRetry(scratch2); rmRetry(scratch2Home); rmRetry(outDir)
  // Windows PowerShell 5.1 inherits PSModulePath from the pwsh 7 caller on CI
  // runners; that value omits its own v1.0\Modules directory, so built-in
  // cmdlets such as Get-FileHash fail to resolve. Let PowerShell compute its
  // default module path (what a normal Windows user session sees).
  const psEnv = { ...env }
  for (const key of Object.keys(psEnv)) {
    if (key.toUpperCase() === 'PSMODULEPATH') delete psEnv[key]
  }
  try {
    const dry = run('install.ps1 -DryRun', 'powershell.exe', [
      '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script,
      '-DryRun', '-Prefix', scratch2, '-DshHome', scratch2Home,
      '-NoService', '-NoPath', '-SkipVCRedist',
    ], { cwd: tree, env: psEnv, timeout: 120_000 })
    if (!/dry run/i.test(dry.stdout)) throw new Error(`install.ps1 -DryRun did not report a dry run: ${dry.stdout}`)
    if (fs.existsSync(scratch2)) throw new Error(`install.ps1 -DryRun wrote the prefix ${scratch2}`)
    console.log('windows-smoke: install.ps1 -DryRun ok (nothing written)')
    // PowerShell 7 parses the same script; prove -DryRun writes nothing there too.
    const pwshProbe = spawnSync('pwsh.exe', ['-NoProfile', '-NonInteractive', '-Command', '$PSVersionTable.PSVersion.Major'], { encoding: 'utf8', windowsHide: true, timeout: 30_000 })
    if (pwshProbe.error === undefined && pwshProbe.status === 0) {
      const dry7 = run('install.ps1 -DryRun (pwsh 7)', 'pwsh.exe', [
        '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script,
        '-DryRun', '-Prefix', scratch2, '-DshHome', scratch2Home,
        '-NoService', '-NoPath', '-SkipVCRedist',
      ], { cwd: tree, env: psEnv, timeout: 120_000 })
      if (!/dry run/i.test(dry7.stdout)) throw new Error(`install.ps1 -DryRun under pwsh 7 did not report a dry run: ${dry7.stdout}`)
      if (fs.existsSync(scratch2)) throw new Error(`install.ps1 -DryRun under pwsh 7 wrote the prefix ${scratch2}`)
      console.log('windows-smoke: install.ps1 -DryRun ok under PowerShell 7 (nothing written)')
    }

    const source = zip !== undefined && fs.existsSync(zip) ? zip : tree
    console.log(`windows-smoke: install.ps1 real offline install from ${source}`)
    const installed = await runAsync('install.ps1 real install', 'powershell.exe', [
      '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script,
      '-Source', source, '-Prefix', scratch2, '-DshHome', scratch2Home,
      '-NoService', '-NoPath', '-SkipVCRedist',
    ], { cwd: tree, env: psEnv, timeout: 1_200_000 })
    if (installed.status !== 0) throw new Error('install.ps1 real install failed')
    const version = activeVersion(scratch2)
    if (version !== expectedVersion) {
      throw new Error(`install.ps1 active.json version ${String(version)} != tree ${expectedVersion}`)
    }
    const cmd = path.join(scratch2, 'bin', 'dsh.cmd')
    if (!fs.existsSync(cmd)) throw new Error(`install.ps1 did not emit ${cmd}`)
    const versionRun = run('install.ps1 dsh.cmd --version', cmd, ['--version'], {
      shell: process.platform === 'win32', env: { ...env, DSH_HOME: scratch2Home }, cwd: tree, timeout: 120_000,
    })
    if (!versionRun.stdout.includes(expectedVersion)) {
      throw new Error(`install.ps1 dsh.cmd --version did not report ${expectedVersion}: ${versionRun.stdout}`)
    }
    console.log(`windows-smoke: install.ps1 offline install ok (active.json ${version}, dsh.cmd --version reported it)`)

    // Real bundled-runtime uninstall path: service running, uninstall through
    // the installed dsh.cmd (node.exe inside <prefix>\runtime), then wait for
    // the detached cleanup to remove runtime and the empty prefix.
    const psStatePath = path.join(scratch2, 'harness', 'install-state.json')
    const psPort = await findFreePort()
    const psEnv2 = { ...env, DSH_HOME: scratch2Home }
    const setPsPort = () => {
      const state = readJsonFile(psStatePath)
      if (state === undefined) throw new Error(`install.ps1: missing ${psStatePath}`)
      fs.writeFileSync(psStatePath, JSON.stringify({ ...state, webPort: psPort }, null, 2))
    }
    setPsPort()
    const psService = run('install.ps1 service install', cmd, ['service', 'install', '--prefix', scratch2, '--dsh-home', scratch2Home], {
      shell: process.platform === 'win32', env: psEnv2, cwd: tree, timeout: 180_000,
    })
    if (psService.status !== 0) throw new Error('install.ps1 service install failed')
    await waitForSupervisorRunning(path.join(scratch2Home, 'state', 'supervisor.json'), 120_000, 'install.ps1 service')
    await waitForWeb(psPort, 180_000)
    const psUninstall = run('install.ps1 uninstall via dsh.cmd', cmd, [
      'uninstall', '--prefix', scratch2, '--dsh-home', scratch2Home, '--no-path', '--keep-data',
    ], { shell: process.platform === 'win32', env: psEnv2, cwd: tree, timeout: 180_000 })
    if (psUninstall.status !== 0) throw new Error('uninstall via installed dsh.cmd failed')

    // Reinstall immediately: the pending detached cleanup must not remove the new runtime.
    const psReinstall = await runAsync('install.ps1 immediate reinstall', 'powershell.exe', [
      '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script,
      '-Source', source, '-Prefix', scratch2, '-DshHome', scratch2Home,
      '-NoService', '-NoPath', '-SkipVCRedist',
    ], { cwd: tree, env: psEnv, timeout: 1_200_000 })
    if (psReinstall.status !== 0) throw new Error('immediate reinstall after uninstall failed')
    await sleep(12_000)
    if (findRuntimeNodeExe(scratch2) === undefined) throw new Error('pending runtime cleanup removed the new runtime after an immediate reinstall')
    if (activeVersion(scratch2) !== expectedVersion) throw new Error('immediate reinstall active.json mismatch')
    console.log('windows-smoke: immediate reinstall after uninstall kept its runtime (pending cleanup cancelled)')

    // Final cycle: service running, uninstall via dsh.cmd, wait for cleanup.
    setPsPort()
    const psService2 = run('install.ps1 service install (final)', cmd, ['service', 'install', '--prefix', scratch2, '--dsh-home', scratch2Home], {
      shell: process.platform === 'win32', env: psEnv2, cwd: tree, timeout: 180_000,
    })
    if (psService2.status !== 0) throw new Error('install.ps1 final service install failed')
    await waitForSupervisorRunning(path.join(scratch2Home, 'state', 'supervisor.json'), 120_000, 'install.ps1 final service')
    await waitForWeb(psPort, 180_000)
    const psUninstall2 = run('install.ps1 final uninstall via dsh.cmd', cmd, [
      'uninstall', '--prefix', scratch2, '--dsh-home', scratch2Home, '--no-path', '--keep-data',
    ], { shell: process.platform === 'win32', env: psEnv2, cwd: tree, timeout: 180_000 })
    if (psUninstall2.status !== 0) throw new Error('final uninstall via installed dsh.cmd failed')
    const cleanupDeadline = Date.now() + 120_000
    while (Date.now() < cleanupDeadline && fs.existsSync(scratch2)) await sleep(500)
    if (fs.existsSync(scratch2)) {
      const left = [...fileManifest(scratch2).keys()]
      throw new Error(`detached cleanup left the prefix behind: ${scratch2} (${String(left.length)} files: ${left.slice(0, 10).join(', ')})`)
    }
    if (findRuntimeNodeExe(scratch2) !== undefined) throw new Error('detached cleanup left the runtime behind')
    console.log('windows-smoke: uninstall via dsh.cmd from bundled runtime removed runtime and prefix after exit')
  } finally {
    rmRetry(scratch2); rmRetry(scratch2Home); rmRetry(outDir)
  }
}

/** Step 12: schtasks create -> query -> delete round-trip (never leaks a task). */
function schtasksCheck(env) {
  const task = `dsh-smoke-schtasks-${process.pid}-${Date.now() % 100000}`
  const runTask = (label, args, options = {}) => spawnSync('schtasks.exe', args, {
    encoding: 'utf8', windowsHide: true, env, timeout: 60_000, ...options,
  })
  let bodyError
  try {
    const created = runTask('create', ['/Create', '/TN', task, '/TR', 'cmd.exe /c exit 0', '/SC', 'ONLOGON', '/RL', 'LIMITED', '/F'])
    if (created.error !== undefined || created.status !== 0) {
      throw new Error(`schtasks /Create failed (status ${String(created.status)}): ${created.stdout ?? ''} ${created.stderr ?? ''} ${created.error?.message ?? ''}`)
    }
    const queried = runTask('query', ['/Query', '/TN', task, '/FO', 'LIST'])
    if (queried.error !== undefined || queried.status !== 0) {
      throw new Error(`schtasks /Query failed (status ${String(queried.status)}): ${queried.stdout ?? ''} ${queried.stderr ?? ''}`)
    }
    if (!queried.stdout.toLowerCase().includes(task.toLowerCase())) {
      throw new Error(`schtasks /Query did not report task ${task}: ${queried.stdout}`)
    }
    console.log(`windows-smoke: schtasks create/query ok (${task})`)
  } catch (error) {
    bodyError = error
  }
  try {
    const deleted = runTask('delete', ['/Delete', '/TN', task, '/F'])
    if (deleted.error !== undefined || deleted.status !== 0) {
      if (bodyError !== undefined) {
        console.warn(`windows-smoke: schtasks cleanup failed for ${task}: ${deleted.stdout ?? ''} ${deleted.stderr ?? ''}`)
      } else {
        throw new Error(`schtasks /Delete failed (status ${String(deleted.status)}): ${deleted.stdout ?? ''} ${deleted.stderr ?? ''}`)
      }
    } else {
      const after = runTask('query-after-delete', ['/Query', '/TN', task])
      if (after.status === 0) throw new Error(`schtasks task ${task} still exists after /Delete /F`)
      console.log(`windows-smoke: schtasks delete ok (${task} gone)`)
    }
  } finally {
    // Belt and braces: /Delete /F is idempotent and MUST leave no test task.
    runTask('delete-fallback', ['/Delete', '/TN', task, '/F'])
  }
  if (bodyError !== undefined) throw bodyError
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  if (!args.tree || !args.prefix || !args.home) {
    process.stderr.write('usage: windows-smoke.mjs --tree <extracted-tree> --prefix <prefix> --home <dsh-home> [--arch x64|arm64] [--zip <release.zip>]\n')
    return 2
  }
  const arch = args.arch ?? process.arch
  if (arch !== 'x64' && arch !== 'arm64') throw new Error(`windows-smoke: unsupported --arch ${arch}`)
  const tree = path.resolve(args.tree)
  const prefix = path.resolve(args.prefix)
  const home = path.resolve(args.home)
  const zip = args.zip === undefined ? undefined : path.resolve(args.zip)
  const harness = path.join(prefix, 'harness')
  const binDir = path.join(prefix, 'bin')
  const engine = path.join(tree, 'scripts', 'lifecycle', 'cli.mjs')
  if (!fs.existsSync(engine)) throw new Error(`windows-smoke: missing engine at ${engine}`)
  const env = {
    ...process.env,
    DSH_HOME: home,
    DSH_TELEMETRY_DISABLED: '1',
    NODE_NO_WARNINGS: '1',
    DEEPSEEK_API_KEY: 'keyless-smoke-no-call',
    SSH_CONNECTION: '',
    SSH_TTY: '',
  }
  const node = process.execPath
  console.log(`windows-smoke: target win32-${arch} (runner arch ${process.arch}), tree ${tree}`)

  // ── 1. Install into a clean prefix (no Developer Mode symlink assumption) ──
  console.log('windows-smoke: 1/12 install (--no-service)')
  if (fs.existsSync(prefix)) rmRetry(prefix)
  if (fs.existsSync(home)) rmRetry(home)
  const installed = run('install', node, [engine, 'install', '--prefix', prefix, '--dsh-home', home, '--bin-dir', binDir, '--channel', 'stable', '--source', tree, '--no-service', '--no-path', '--keep-versions', '1', '--keep-failed', '0'])
  const expectedVersion = JSON.parse(fs.readFileSync(path.join(tree, 'package.json'), 'utf8')).version
  if (installed.status !== 0) throw new Error('install failed')
  const version = activeVersion(prefix)
  if (version !== expectedVersion) throw new Error(`active.json version ${String(version)} != tree ${expectedVersion}`)
  for (const name of ['dsh.cmd', 'ds.cmd', 'enpoi.cmd', 'dsh-peer.cmd', 'dsh-launch.mjs', 'dsh-supervisor.mjs']) {
    if (!fs.existsSync(path.join(binDir, name))) throw new Error(`install did not emit ${name}`)
  }
  if (fs.existsSync(path.join(binDir, 'dsh.ps1'))) throw new Error('install must not emit unsigned dsh.ps1 (blocked by default PowerShell ExecutionPolicy)')
  if (!fs.existsSync(path.join(harness, version, 'scripts', 'lifecycle', 'cli.mjs'))) throw new Error('installed tree missing lifecycle engine')
  console.log(`windows-smoke: installed ${version} at ${prefix}`)
  verifySeededProfile(home, 'fresh install')

  // ── 2. Shims: dsh.cmd --version and dsh.cmd doctor --json ──
  console.log('windows-smoke: 2/12 dsh.cmd --version && doctor')
  const dshCmd = path.join(binDir, 'dsh.cmd')
  const versionRun = run('dsh.cmd --version', dshCmd, ['--version'], { shell: process.platform === 'win32', env, cwd: tree })
  if (!versionRun.stdout.includes(expectedVersion)) throw new Error(`dsh.cmd --version did not report ${expectedVersion}: ${versionRun.stdout}`)
  if (process.platform === 'win32') {
    const psEnv = { ...env, Path: `${binDir};${env.Path ?? env.PATH ?? ''}`, PATH: `${binDir};${env.PATH ?? env.Path ?? ''}` }
    const psVer = run('powershell bare dsh --version', 'powershell.exe', ['-NoProfile', '-Command', 'dsh --version; ds --version'], { env: psEnv, cwd: tree })
    if (!psVer.stdout.includes(expectedVersion)) throw new Error(`stock powershell dsh/ds --version did not report ${expectedVersion}: ${psVer.stdout}`)
  }
  const doctorRun = run('dsh.cmd doctor --json', dshCmd, ['doctor', '--json'], { shell: process.platform === 'win32', env, cwd: tree, allowFailure: true, echo: false, timeout: 180_000 })
  if (doctorRun.stdout.trim() === '') throw new Error(`dsh.cmd doctor produced no output (status ${String(doctorRun.status)})`)
  try {
    JSON.parse(doctorRun.stdout)
    console.log(`windows-smoke: doctor --json parsed (exit ${String(doctorRun.status)})`)
  } catch {
    console.log(`windows-smoke: doctor ran (exit ${String(doctorRun.status)}); non-JSON output tolerated`)
  }

  // ── 3. Arch layout + ONNX Runtime CPU inference + cmd.exe trampoline ──
  console.log('windows-smoke: 3/12 arch layout, onnxruntime-node CPU inference, cmd trampoline')
  verifyArchLayout(tree, arch)
  const vcDlls = ['vcruntime140.dll', 'msvcp140.dll', 'vcruntime140_1.dll', 'msvcp140_1.dll']
  const sys32 = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32')
  const present = vcDlls.filter(dll => fs.existsSync(path.join(sys32, dll)))
  console.log(`windows-smoke: VC++ DLLs present in System32: ${present.join(', ') || '(none)'}`)
  run('onnx-probe', node, [path.join(SCRIPT_DIR, 'onnx-probe.mjs'), tree], { cwd: tree, env })

  if (process.platform === 'win32') {
    console.log('windows-smoke: verifying cmd.exe batch trampoline quoting')
    const probeDir = path.join(prefix, '.cmd-probe')
    fs.mkdirSync(probeDir, { recursive: true })
    const probeCmd = path.join(probeDir, 'echo-args.cmd')
    fs.writeFileSync(probeCmd, '@echo off\r\nnode -e "console.log(JSON.stringify(process.argv.slice(1)))" %*\r\n')
    const testArgs = ['hello world', 'a&b', 'c|d', 'e<f>g']
    // Exercise the real `buildBatchCommandLine` contract (cmd.exe /d /s /c "..."),
    // where /s strips the OUTER pair of quotes around the batch line.
    const batchLine = [probeCmd, ...testArgs]
      .map(v => `"${v.replace(/(\\*)"/gu, '$1$1\\"').replace(/(\\+)$/u, '$1$1')}"`)
      .join(' ')
    const probeOut = spawnSync('cmd.exe', ['/d', '/s', '/c', `"${batchLine}"`], {
      encoding: 'utf8',
      windowsVerbatimArguments: true,
      windowsHide: true,
      timeout: 60_000,
    })
    if (probeOut.status !== 0) throw new Error(`cmd trampoline probe exited ${probeOut.status}: ${probeOut.stderr}`)
    const parsed = JSON.parse(probeOut.stdout.trim())
    if (JSON.stringify(parsed) !== JSON.stringify(testArgs)) {
      throw new Error(`cmd trampoline quoting mismatch: expected ${JSON.stringify(testArgs)}, got ${JSON.stringify(parsed)}`)
    }
    rmRetry(probeDir)
    console.log('windows-smoke: cmd.exe batch trampoline preserved spaces & metacharacters verbatim')
  }

  // ── 4. Compiled TUI import ──
  console.log('windows-smoke: 4/12 TUI import')
  const tuiEntry = path.join(tree, 'apps', 'enpoi-tui', 'lib', 'types', 'index.js')
  if (!fs.existsSync(tuiEntry)) throw new Error(`missing ${tuiEntry}`)
  const tuiImport = spawnSync(node, ['--input-type=module', '-e', `await import(${JSON.stringify(pathToFileURL(tuiEntry).href)})`], { cwd: tree, env, encoding: 'utf8', windowsHide: true, timeout: 120_000 })
  if (tuiImport.status !== 0) throw new Error(`TUI import failed: ${tuiImport.stderr}`)
  console.log('windows-smoke: TUI import ok')

  // ── 5. ENPOI TUI CLI launcher ──
  console.log('windows-smoke: 5/12 TUI launcher')
  tuiLauncherCheck(tree, prefix, env)

  // ── 6. ConPTY terminal check (node-pty) + live TUI boot in ConPTY ──
  console.log('windows-smoke: 6/12 ConPTY (node-pty) + live TUI boot')
  conptyCheck(tree, arch, env)
  const tuiSmoke = fs.existsSync(path.join(tree, 'scripts', 'lifecycle', 'windows-tui-smoke.mjs'))
    ? path.join(tree, 'scripts', 'lifecycle', 'windows-tui-smoke.mjs')
    : path.join(SCRIPT_DIR, 'windows-tui-smoke.mjs')
  run('live TUI ConPTY smoke', node, [tuiSmoke, '--tree', tree, '--home', home], { env, timeout: 60_000 })

  // ── 7. Agent policy/rails + memory SQLite smoke ──
  console.log('windows-smoke: 7/12 capabilities policy + memory SQLite')
  const agentSmoke = fs.existsSync(path.join(tree, 'scripts', 'lifecycle', 'windows-agent-smoke.mjs'))
    ? path.join(tree, 'scripts', 'lifecycle', 'windows-agent-smoke.mjs')
    : path.join(SCRIPT_DIR, 'windows-agent-smoke.mjs')
  run('agent policy/memory smoke', node, [agentSmoke, '--tree', tree, '--home', home], { env, timeout: 180_000 })

  // ── 8. Supervisor: start -> health -> restart -> generation bump -> stop ──
  console.log('windows-smoke: 8/12 supervisor lifecycle')
  const port = await findFreePort()
  const stateFile = path.join(home, 'state', 'supervisor.json')
  const supervisorLog = []
  const directStart = Date.now()
  const supervisor = spawn(node, [engine, 'supervisor', '--prefix', prefix, '--dsh-home', home, '--port', String(port)], {
    cwd: tree,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
    detached: process.platform !== 'win32',
  })
  supervisor.stdout.on('data', chunk => supervisorLog.push(String(chunk)))
  supervisor.stderr.on('data', chunk => supervisorLog.push(String(chunk)))
  try {
    const webDeadline = Date.now() + 180_000
    let baseline
    while (Date.now() < webDeadline) {
      baseline = readJsonFile(stateFile)
      if (baseline && baseline.status === 'running' && Number.isInteger(baseline.generation) && baseline.childPid) break
      if (supervisor.exitCode !== null) break
      await sleep(100)
    }
    if (!baseline || !baseline.childPid) {
      const dump = ['supervisor.log', 'web.log'].map((name) => {
        const p = path.join(home, 'logs', name)
        try { return `--- ${name} ---\n${fs.readFileSync(p, 'utf8').slice(-4000)}` } catch { return `--- ${name} (absent) ---` }
      }).join('\n')
      throw new Error(`supervisor did not start a child (exitCode=${String(supervisor.exitCode)}, state=${JSON.stringify(baseline)})\n${supervisorLog.join('')}\n${dump}`)
    }
    const directSupMs = Date.now() - directStart
    const directWebMs = await waitForWebTimed(port, 180_000)
    const directMetrics = {
      mode: 'direct',
      supervisorMs: directSupMs,
      webMs: directWebMs,
      supervisorPid: baseline.pid,
      webPid: baseline.childPid,
      supervisorPriority: processPriority(baseline.pid),
      webPriority: processPriority(baseline.childPid),
    }
    console.log(`windows-smoke: direct-start metrics ${JSON.stringify(directMetrics)}`)
    console.log(`windows-smoke: supervisor gen ${String(baseline.generation)} child ${String(baseline.childPid)} healthy on :${String(port)}`)

    // Attach record: present, self-heals after deletion, survives a second instance.
    const recordPath = path.join(home, 'state', 'web-url.json')
    const readRecord = () => readJsonFile(recordPath)
    const waitForRecord = async (label, predicate, timeoutMs = 20_000) => {
      const deadline = Date.now() + timeoutMs
      let last
      while (Date.now() < deadline) {
        last = readRecord()
        if (last !== undefined && predicate(last)) return last
        await sleep(200)
      }
      throw new Error(`windows-smoke: ${label}: attach record did not match (last=${JSON.stringify(last)})`)
    }
    const recorded = await waitForRecord('initial record', record => record.pid === baseline.childPid)
    if (recorded.port !== port) throw new Error(`windows-smoke: attach record port ${String(recorded.port)} != ${String(port)}`)
    fs.rmSync(recordPath, { force: true })
    await waitForRecord('record restored after deletion', record => record.pid === baseline.childPid && record.port === port)
    console.log('windows-smoke: deleted attach record returned')
    // The record names the web server, the supervisor's child; doctor must accept that.
    const attachDoctor = run('doctor attach state', dshCmd, ['doctor', '--json'], { shell: process.platform === 'win32', env, cwd: tree, allowFailure: true, echo: false, timeout: 180_000 })
    const attachCheck = JSON.parse(attachDoctor.stdout).checks?.find(check => check.label === 'attach state')
    if (attachCheck === undefined) throw new Error('windows-smoke: doctor reported no attach state')
    if (/but the service pid is/u.test(attachCheck.detail)) throw new Error(`windows-smoke: doctor rejects the managed record: ${attachCheck.detail}`)
    console.log(`windows-smoke: doctor attach state ${attachCheck.status}: ${attachCheck.detail}`)

    const active = readJsonFile(path.join(harness, 'active.json'))
    const activeTree = path.join(harness, active?.dir ?? active?.version ?? 'current')
    const secondPort = await findFreePort()
    const second = spawn(node, [path.join(activeTree, 'apps', 'cli', 'lib', 'bin.js'), 'web', '--foreground', '--host', '127.0.0.1', '--port', String(secondPort), '--no-open'], {
      cwd: tree, env, stdio: 'ignore', windowsHide: true,
    })
    try {
      await waitForWebTimed(secondPort, 120_000)
      await waitForRecord('record kept while second instance runs', record => record.pid === baseline.childPid && record.port === port)
    } finally {
      if (second.exitCode === null) killTree(second.pid)
      await Promise.race([new Promise(resolve => second.once('exit', resolve)), sleep(5000)])
    }
    await waitForRecord('record survives second instance exit', record => record.pid === baseline.childPid && record.port === port)
    console.log('windows-smoke: second instance start/stop preserved the first record')
    // Restart request through the engine CLI (writes state/restart.request).
    run('restart-request', node, [engine, 'restart-request', '--prefix', prefix, '--dsh-home', home], { env })
    const restartDeadline = Date.now() + 120_000
    let after
    while (Date.now() < restartDeadline) {
      after = readJsonFile(stateFile)
      if (after && after.status === 'running' && (after.generation !== baseline.generation || after.pid !== baseline.pid) && after.childPid && after.childPid !== baseline.childPid) break
      await sleep(1000)
    }
    if (!after || after.generation === baseline.generation) throw new Error('supervisor generation did not bump after restart.request')
    await waitForWeb(port)
    console.log(`windows-smoke: restart confirmed gen ${String(after.generation)} child ${String(after.childPid)} healthy again`)
    // Clean stop through the control file (no POSIX SIGTERM dependency).
    fs.mkdirSync(path.join(home, 'state'), { recursive: true })
    fs.writeFileSync(path.join(home, 'state', 'supervisor.stop'), JSON.stringify({ requestedAt: new Date().toISOString(), reason: 'windows-smoke' }))
    const stopDeadline = Date.now() + 30_000
    let stopped
    while (Date.now() < stopDeadline) {
      stopped = readJsonFile(stateFile)
      if (stopped && stopped.status === 'stopped') break
      await sleep(500)
    }
    if (!stopped || stopped.status !== 'stopped') throw new Error('supervisor did not stop via supervisor.stop control file')
    for (const logName of ['web.log', 'supervisor.log']) {
      const logPath = path.join(home, 'logs', logName)
      if (!fs.existsSync(logPath) || fs.statSync(logPath).size === 0) throw new Error(`supervisor did not write ${logName}`)
    }
    console.log('windows-smoke: supervisor stopped cleanly; rotating logs present')
  } catch (error) {
    // Read the logs before the cleanup below stops the server.
    process.stderr.write(`${serviceDiagnostics(prefix, home)}\n${crashRecords()}\n`)
    throw error
  } finally {
    if (supervisor.exitCode === null) killTree(supervisor.pid)
    await Promise.race([new Promise(resolve => supervisor.once('exit', resolve)), sleep(5000)])
  }

  // ── 9. Update lifecycle: rollback, K=1, KEEP_FAILED=0, .cache cleanup ──
  console.log('windows-smoke: 9/12 update lifecycle')
  const cacheDir = path.join(harness, '.cache')
  fs.mkdirSync(cacheDir, { recursive: true })
  fs.writeFileSync(path.join(cacheDir, 'dsh-harness-0.0.1-win32-x64.zip'), 'stale')
  fs.mkdirSync(path.join(harness, '0.0.0.failed-smoke'), { recursive: true })
  const rollback = run('update rollback', node, [
    engine, 'update', '--prefix', prefix, '--dsh-home', home, '--source', tree,
    '--target-version', `${expectedVersion}-smoke.1`, '--health-url', 'http://127.0.0.1:1/health',
    '--health-timeout', '200', '--no-path', '--keep-versions', '1', '--keep-failed', '0',
  ], { env, allowFailure: true })
  if (rollback.status === 0) throw new Error('failed-health update unexpectedly succeeded')
  if (activeVersion(prefix) !== version) throw new Error(`rollback did not restore active.json (now ${String(activeVersion(prefix))})`)
  if (failedTreeNames(harness).length !== 0) throw new Error(`KEEP_FAILED=0 left failed trees: ${failedTreeNames(harness).join(', ')}`)
  if (fs.existsSync(path.join(cacheDir, 'dsh-harness-0.0.1-win32-x64.zip'))) throw new Error('.cache stale artifact survived the update')
  console.log('windows-smoke: failed-health rollback restored active.json and cleaned .cache / failed trees')

  // Operator edits that the update refresh (seedOrRefreshProfile) must keep.
  const cordisPath = path.join(home, 'profiles', 'web', 'cordis.patch.yml')
  const profileSettingsPath = path.join(home, 'profiles', 'web', 'settings.yaml')
  const homeSettingsPath = path.join(home, 'settings.yaml')
  const operatorMarker = `windows-smoke operator edit ${expectedVersion}`
  fs.appendFileSync(cordisPath, `\n# ${operatorMarker}\n`)
  if (fs.existsSync(profileSettingsPath)) fs.appendFileSync(profileSettingsPath, `\n# ${operatorMarker}\n`)
  else fs.writeFileSync(profileSettingsPath, `# ${operatorMarker}\n`)
  fs.appendFileSync(homeSettingsPath, `\n# ${operatorMarker}\n`)

  fs.mkdirSync(cacheDir, { recursive: true })
  fs.writeFileSync(path.join(cacheDir, 'dsh-harness-0.0.2-win32-x64.zip'), 'stale-2')
  const target2 = `${expectedVersion}-smoke.2`
  const updated = run('update success', node, [
    engine, 'update', '--prefix', prefix, '--dsh-home', home, '--source', tree,
    '--target-version', target2, '--no-path', '--keep-versions', '1', '--keep-failed', '0',
  ], { env })
  if (updated.status !== 0) throw new Error('update failed')
  if (activeVersion(prefix) !== target2) throw new Error(`update did not switch active.json to ${target2}`)
  const active = readJsonFile(path.join(harness, 'active.json'))
  if (active?.previous?.version !== version) throw new Error('active.json previous pointer missing the prior version')
  if (fs.existsSync(path.join(harness, version))) throw new Error(`K=1 did not prune the previous tree ${version}`)
  if (fs.existsSync(path.join(cacheDir, 'dsh-harness-0.0.2-win32-x64.zip'))) throw new Error('.cache stale artifact survived the successful update')
  if (failedTreeNames(harness).length !== 0) throw new Error('KEEP_FAILED=0 left failed trees after success')
  const versionAfter = run('dsh.cmd --version after update', dshCmd, ['--version'], { shell: process.platform === 'win32', env, cwd: tree })
  if (!versionAfter.stdout.includes(target2)) throw new Error(`shims did not follow active.json: ${versionAfter.stdout}`)
  for (const [label, file] of [['cordis.patch.yml', cordisPath], ['profile settings.yaml', profileSettingsPath], ['home settings.yaml', homeSettingsPath]]) {
    if (!fs.readFileSync(file, 'utf8').includes(operatorMarker)) {
      throw new Error(`update refresh clobbered operator-edited ${label}`)
    }
  }
  verifySeededProfile(home, 'post-update refresh')
  console.log(`windows-smoke: update switched ${version} -> ${target2}; K=1 pruned previous; shims resolve active.json; profile refresh kept operator edits`)

  // ── 9b. Service update lifecycle (real supervisor / Scheduled Task) ──
  console.log('windows-smoke: 9b/12 service update lifecycle (real supervisor)')
  const servicePort = await findFreePort()
  const serviceStarted = await startServiceForSmoke(prefix, home, servicePort, env, node, engine, tree)
  const serviceStateFile = path.join(home, 'state', 'supervisor.json')
  let serviceBefore = await waitForSupervisorRunning(serviceStateFile, 60_000, 'service start')
  await waitForWeb(servicePort)
  assertNoControlFiles(home, 'service start')
  await assertSingleSupervisor(prefix, 'service start')
  console.log(`windows-smoke: service started via ${serviceStarted.mode} (gen ${String(serviceBefore.generation)}) on :${String(servicePort)} metrics=${JSON.stringify(serviceStarted)}`)

  const serviceUpdateTarget = `${expectedVersion}-svc.1`
  run('service update', node, [
    engine, 'update', '--prefix', prefix, '--dsh-home', home, '--source', tree,
    '--target-version', serviceUpdateTarget, '--no-path', '--keep-versions', '1', '--keep-failed', '0',
  ], { env, timeout: 600_000 })
  if (activeVersion(prefix) !== serviceUpdateTarget) {
    throw new Error(`windows-smoke: service update did not switch active.json to ${serviceUpdateTarget}`)
  }
  await waitForWeb(servicePort)
  const serviceAfter = await waitForSupervisorRunning(serviceStateFile, 60_000, 'service update')
  assertNoControlFiles(home, 'service update')
  await assertSingleSupervisor(prefix, 'service update')
  console.log(`windows-smoke: service update switched to ${serviceUpdateTarget} without manual help; new version answers on :${String(servicePort)}`)

  const generationBeforeRestart = serviceAfter.generation
  const installedCliBin = path.join(prefix, 'harness', serviceUpdateTarget, 'apps', 'cli', 'lib', 'bin.js')
  run('dsh restart --now', node, [installedCliBin, 'restart', '--now'], {
    env: { ...env, DSH_HOME: home }, timeout: 120_000,
  })
  let restartedState
  const restartDeadline = Date.now() + 60_000
  while (Date.now() < restartDeadline) {
    restartedState = readJsonFile(serviceStateFile)
    if (restartedState && restartedState.status === 'running' && restartedState.generation !== generationBeforeRestart && restartedState.childPid) break
    await sleep(500)
  }
  if (!restartedState || restartedState.generation === generationBeforeRestart) {
    throw new Error(`windows-smoke: dsh restart --now did not change supervisor generation (was ${String(generationBeforeRestart)}, now ${String(restartedState?.generation)})`)
  }
  await waitForWeb(servicePort)
  assertNoControlFiles(home, 'restart --now')
  await assertSingleSupervisor(prefix, 'restart --now')
  console.log(`windows-smoke: dsh restart --now confirmed generation ${String(generationBeforeRestart)} -> ${String(restartedState.generation)}`)

  // Node 24 strips TypeScript types natively, so the smoke can import the real
  // launcher source directly without resolving the whole profile bundle's peers.
  const launcherSource = path.join(home, 'profiles', 'web', 'packages', 'enpoi-update-check', 'src', 'launcher.ts')
  const launcherLib = path.join(home, 'profiles', 'web', 'packages', 'enpoi-update-check', 'lib', 'index.js')
  const launcherModule = fs.existsSync(launcherSource) ? launcherSource : launcherLib
  if (!fs.existsSync(launcherModule)) throw new Error(`windows-smoke: child-web update: missing ${launcherModule}`)
  await runChildWebUpdate('graceful', {
    prefix, home, port: servicePort, env, node, engine, tree, expectedVersion, launcherModule,
    stayAlive: false, killParent: false,
  })
  await runChildWebUpdate('kill', {
    prefix, home, port: servicePort, env, node, engine, tree, expectedVersion, launcherModule,
    stayAlive: true, killParent: true,
  })

  // New version fails to start: rollback must restore the old version and bring it back up.
  const rollbackBase = activeVersion(prefix)
  const failingTarget = `${expectedVersion}-failsvc.1`
  run('prepare failing service update', node, [
    engine, 'update', '--prefix', prefix, '--dsh-home', home, '--source', tree,
    '--target-version', failingTarget, '--prepare', '--no-path', '--keep-versions', '1', '--keep-failed', '0',
  ], { env, timeout: 600_000 })
  const failingBin = path.join(harness, `.staging-${failingTarget}`, 'apps', 'cli', 'lib', 'bin.js')
  if (!fs.existsSync(failingBin)) throw new Error(`windows-smoke: failing service update: missing ${failingBin}`)
  fs.writeFileSync(failingBin, 'process.stderr.write("smoke: failing new version\\n"); process.exit(1)\n')
  const failedServiceUpdate = run('failing service apply', node, [
    engine, 'update', '--prefix', prefix, '--dsh-home', home, '--apply',
    '--health-timeout', '30000', '--no-path', '--keep-versions', '1', '--keep-failed', '0',
  ], { env, allowFailure: true, timeout: 240_000 })
  if (failedServiceUpdate.status === 0) throw new Error('windows-smoke: failing-service update unexpectedly succeeded')
  if (activeVersion(prefix) !== rollbackBase) {
    throw new Error(`windows-smoke: failed-service update did not roll back to ${rollbackBase} (active ${String(activeVersion(prefix))})\n${serviceDiagnostics(prefix, home)}`)
  }
  try {
    await waitForWeb(servicePort, 60_000)
  } catch (error) {
    throw new Error(`${error instanceof Error ? error.message : String(error)}\n${serviceDiagnostics(prefix, home)}`)
  }
  assertNoControlFiles(home, 'failed-service rollback')
  await assertSingleSupervisor(prefix, 'failed-service rollback')
  if (failedTreeNames(harness).length !== 0) throw new Error(`windows-smoke: failed-service rollback left failed trees: ${failedTreeNames(harness).join(', ')}`)
  console.log(`windows-smoke: failed new version rolled back; old ${rollbackBase} answers on :${String(servicePort)} again`)

  // ── 10. Uninstall safety: dry-run, purge confirmation, running service,
  //        idempotence, purge completeness, reinstall after purge ──
  console.log('windows-smoke: 10/12 uninstall safety (dry-run, purge, running, reinstall)')
  fs.mkdirSync(home, { recursive: true })
  fs.writeFileSync(path.join(home, 'keep-me.txt'), 'user data')
  const stateBeforeUninstall = readJsonFile(path.join(prefix, 'harness', 'install-state.json'))
  const serviceTask = stateBeforeUninstall?.serviceUnit
  const scratchProfile = path.join(path.dirname(prefix), 'dsh-smoke-profile')
  rmRetry(scratchProfile)
  fs.mkdirSync(path.join(scratchProfile, '.dsh-tui'), { recursive: true })
  fs.writeFileSync(path.join(scratchProfile, '.dsh-tui', 'state.json'), '{}')
  const purgeEnv = { ...env, USERPROFILE: scratchProfile }

  // 10a. --dry-run changes nothing. Hash only stable content (the running
  // service writes logs), and assert task, process and files separately.
  const stablePrefixHash = () => hashTree(prefix, { skip: ['logs'] })
  const homeManifest = () => fileManifest(home, { skip: ['logs', 'state'] })
  const prefixHashBefore = stablePrefixHash()
  const homeBefore = homeManifest()
  const taskExists = () => serviceTask === undefined
    ? true
    : spawnSync('schtasks.exe', ['/Query', '/TN', serviceTask], { encoding: 'utf8', windowsHide: true, timeout: 60_000 }).status === 0
  const assertNothingChanged = (label) => {
    if (stablePrefixHash() !== prefixHashBefore) throw new Error(`${label} changed the prefix`)
    const homeDiff = manifestDiff(homeBefore, homeManifest()).filter(item => !isLiveServiceWrite(item))
    if (homeDiff.length > 0) throw new Error(`${label}: user data differs: ${homeDiff.slice(0, 20).join('; ')}`)
    if (!fs.existsSync(path.join(prefix, 'harness', 'install-state.json'))) throw new Error(`${label} removed install-state.json`)
    if (!fs.existsSync(path.join(binDir, 'dsh.cmd'))) throw new Error(`${label} removed dsh.cmd`)
    if (!fs.existsSync(path.join(home, 'keep-me.txt'))) throw new Error(`${label} removed user data`)
    if (!taskExists()) throw new Error(`${label} removed the Scheduled Task`)
    if (supervisorProcessIds(prefix).length === 0) throw new Error(`${label} stopped the running supervisor`)
    if (fs.existsSync(path.join(prefix, 'harness', '.update.lock'))) throw new Error(`${label} left an update lock`)
  }
  const dryRun = run('uninstall --dry-run', node, [
    engine, 'uninstall', '--prefix', prefix, '--dsh-home', home, '--no-path', '--purge', '--dry-run',
  ], { env: purgeEnv, allowFailure: true })
  if (dryRun.status !== 0) throw new Error(`uninstall --dry-run failed: ${dryRun.stderr}`)
  assertNothingChanged('uninstall --dry-run')
  console.log('windows-smoke: uninstall --dry-run changed nothing and left the service running')

  // 10a2. Mistyped flags and help must change nothing.
  for (const badArgs of [['-n'], ['dry-run'], ['-dry-run'], ['--pruge']]) {
    const bad = run(`uninstall ${badArgs.join(' ')}`, node, [
      engine, 'uninstall', ...badArgs, '--prefix', prefix, '--dsh-home', home, '--no-path',
    ], { env: purgeEnv, allowFailure: true })
    if (bad.status === 0) throw new Error(`uninstall ${badArgs.join(' ')} unexpectedly succeeded`)
    assertNothingChanged(`uninstall ${badArgs.join(' ')}`)
  }
  for (const helpFlag of ['--help', '-h']) {
    const help = run(`uninstall ${helpFlag}`, node, [
      engine, 'uninstall', helpFlag, '--prefix', prefix, '--dsh-home', home, '--no-path',
    ], { env: purgeEnv, allowFailure: true })
    if (help.status !== 0) throw new Error(`uninstall ${helpFlag} failed: ${help.stderr}`)
    assertNothingChanged(`uninstall ${helpFlag}`)
  }
  console.log('windows-smoke: mistyped flags refused and --help/-h changed nothing')

  // 10b. --purge without the typed word changes nothing and exits non-zero.
  const refused = spawnSync(node, [
    engine, 'uninstall', '--prefix', prefix, '--dsh-home', home, '--no-path', '--no-service', '--purge',
  ], { encoding: 'utf8', env: purgeEnv, input: '', windowsHide: true, timeout: 120_000 })
  if (refused.status === 0) throw new Error('uninstall --purge without the typed word unexpectedly succeeded')
  assertNothingChanged('refused --purge')
  console.log('windows-smoke: uninstall --purge without the word changed nothing')

  // 10c. Uninstall while the service is running (keep data).
  const uninstalled = run('uninstall while running', node, [
    engine, 'uninstall', '--prefix', prefix, '--dsh-home', home, '--no-path', '--keep-data',
  ], { env: purgeEnv })
  if (uninstalled.status !== 0) throw new Error('uninstall failed')
  if (fs.existsSync(prefix)) throw new Error(`uninstall left the prefix behind: ${prefix}`)
  if (!fs.existsSync(path.join(home, 'keep-me.txt'))) throw new Error('uninstall removed user data without --purge')
  const stopDeadline = Date.now() + 30_000
  while (Date.now() < stopDeadline && supervisorProcessIds(prefix).length > 0) await sleep(500)
  if (supervisorProcessIds(prefix).length > 0) throw new Error('uninstall left the supervisor running')
  if (serviceTask !== undefined) {
    const query = spawnSync('schtasks.exe', ['/Query', '/TN', serviceTask], { encoding: 'utf8', windowsHide: true, timeout: 60_000 })
    if (query.status === 0) throw new Error(`uninstall left the Scheduled Task ${serviceTask}`)
  }
  console.log('windows-smoke: uninstall stopped the running service, removed the task and prefix, preserved DSH_HOME')

  // 10d. A second uninstall is harmless.
  const second = run('second uninstall', node, [
    engine, 'uninstall', '--prefix', prefix, '--dsh-home', home, '--no-path', '--keep-data',
  ], { env: purgeEnv })
  if (second.status !== 0) throw new Error('second uninstall failed')
  if (!fs.existsSync(path.join(home, 'keep-me.txt'))) throw new Error('second uninstall removed user data')
  console.log('windows-smoke: second uninstall was harmless')

  // 10e. Purge with the piped word removes DSH_HOME and ~/.dsh-tui.
  const purged = spawnSync(node, [
    engine, 'uninstall', '--prefix', prefix, '--dsh-home', home, '--no-path', '--no-service', '--purge',
  ], { encoding: 'utf8', env: purgeEnv, input: 'purge\n', windowsHide: true, timeout: 120_000 })
  if (purged.status !== 0) throw new Error(`uninstall --purge with the piped word failed: ${purged.stderr}`)
  if (fs.existsSync(home)) throw new Error(`uninstall --purge left DSH_HOME behind: ${home}`)
  if (fs.existsSync(path.join(scratchProfile, '.dsh-tui'))) throw new Error('uninstall --purge left ~/.dsh-tui behind')
  console.log('windows-smoke: uninstall --purge removed DSH_HOME and ~/.dsh-tui')

  // 10f. Reinstall after purge starts healthy, then purge with --confirm-purge.
  const reinstalled = run('reinstall after purge', node, [
    engine, 'install', '--prefix', prefix, '--dsh-home', home, '--bin-dir', binDir, '--channel', 'stable',
    '--source', tree, '--no-service', '--no-path', '--keep-versions', '1', '--keep-failed', '0',
  ], { env })
  if (reinstalled.status !== 0) throw new Error('reinstall after purge failed')
  if (activeVersion(prefix) !== expectedVersion) throw new Error(`reinstall after purge active.json ${String(activeVersion(prefix))} != ${expectedVersion}`)
  const reinstallPort = await findFreePort()
  const reinstallStateFile = path.join(home, 'state', 'supervisor.json')
  const reinstallSupervisor = spawn(node, [engine, 'supervisor', '--prefix', prefix, '--dsh-home', home, '--port', String(reinstallPort)], {
    cwd: tree, env, stdio: 'ignore', windowsHide: true, detached: process.platform !== 'win32',
  })
  try {
    await waitForSupervisorRunning(reinstallStateFile, 120_000, 'reinstall supervisor')
    await waitForWeb(reinstallPort, 180_000)
    console.log(`windows-smoke: reinstall after purge started healthy on :${String(reinstallPort)}`)
  } finally {
    fs.mkdirSync(path.join(home, 'state'), { recursive: true })
    fs.writeFileSync(path.join(home, 'state', 'supervisor.stop'), JSON.stringify({ requestedAt: new Date().toISOString(), reason: 'windows-smoke' }))
    const reinstallStopDeadline = Date.now() + 30_000
    while (Date.now() < reinstallStopDeadline) {
      const stopped = readJsonFile(reinstallStateFile)
      if (stopped && stopped.status === 'stopped') break
      await sleep(500)
    }
    if (reinstallSupervisor.exitCode === null) killTree(reinstallSupervisor.pid)
    await Promise.race([new Promise(resolve => reinstallSupervisor.once('exit', resolve)), sleep(5000)])
  }
  const finalPurge = run('final purge', node, [
    engine, 'uninstall', '--prefix', prefix, '--dsh-home', home, '--no-path', '--no-service', '--purge', '--confirm-purge',
  ], { env: purgeEnv })
  if (finalPurge.status !== 0) throw new Error('final purge failed')
  if (fs.existsSync(prefix)) throw new Error(`final purge left the prefix behind: ${prefix}`)
  if (fs.existsSync(home)) throw new Error(`final purge left DSH_HOME behind: ${home}`)
  rmRetry(scratchProfile)
  console.log('windows-smoke: reinstall after purge healthy; final purge removed everything')

  // 10g. Prefix and home with a space and a non-ASCII character.
  const unicodeRoot = path.join(path.dirname(prefix), 'dsh smoke café')
  const unicodePrefix = path.join(unicodeRoot, 'prefix space')
  const unicodeHome = path.join(unicodeRoot, 'home space')
  rmRetry(unicodeRoot)
  const unicodeInstall = run('unicode install', node, [
    engine, 'install', '--prefix', unicodePrefix, '--dsh-home', unicodeHome, '--bin-dir', path.join(unicodePrefix, 'bin'),
    '--source', tree, '--no-service', '--no-path', '--keep-versions', '1', '--keep-failed', '0',
  ], { env })
  if (unicodeInstall.status !== 0) throw new Error('install into a space/non-ASCII prefix failed')
  if (activeVersion(unicodePrefix) !== expectedVersion) throw new Error('space/non-ASCII install active.json mismatch')
  const unicodeUninstall = run('unicode uninstall', node, [
    engine, 'uninstall', '--prefix', unicodePrefix, '--dsh-home', unicodeHome, '--no-path', '--keep-data',
  ], { env })
  if (unicodeUninstall.status !== 0) throw new Error('uninstall from a space/non-ASCII prefix failed')
  if (fs.existsSync(unicodePrefix)) throw new Error(`space/non-ASCII uninstall left the prefix: ${unicodePrefix}`)
  if (!fs.existsSync(unicodeHome)) throw new Error('space/non-ASCII uninstall removed DSH_HOME without --purge')
  const unicodePurge = run('unicode purge', node, [
    engine, 'uninstall', '--prefix', unicodePrefix, '--dsh-home', unicodeHome, '--no-path', '--no-service', '--purge', '--confirm-purge',
  ], { env })
  if (unicodePurge.status !== 0) throw new Error('purge from a space/non-ASCII home failed')
  if (fs.existsSync(unicodeHome)) throw new Error(`space/non-ASCII purge left DSH_HOME: ${unicodeHome}`)
  rmRetry(unicodeRoot)
  console.log('windows-smoke: space/non-ASCII prefix and home install/uninstall/purge ok')

  // ── 11. scripts/install.ps1: -DryRun + real offline install from the zip ──
  console.log('windows-smoke: 11/12 install.ps1 (-DryRun + offline real install)')
  await installPs1Check(tree, zip, expectedVersion, env)

  // ── 12. schtasks create/query/delete round-trip ──
  console.log('windows-smoke: 12/12 schtasks create/query/delete')
  schtasksCheck(env)

  console.log('windows-smoke: ALL PASS')
  return 0
}

main().then(code => {
  process.exitCode = code
  // Safety net: never let a lingering detached handle (supervisor, child tree)
  // keep the smoke process alive after it finished reporting its verdict.
  const guard = setTimeout(() => { process.exit(code) }, 15_000)
  guard.unref()
}, (error) => {
  process.stderr.write(`windows-smoke: FAIL: ${error instanceof Error ? error.message : String(error)}\n`)
  process.exitCode = 1
  const guard = setTimeout(() => { process.exit(1) }, 15_000)
  guard.unref()
})
