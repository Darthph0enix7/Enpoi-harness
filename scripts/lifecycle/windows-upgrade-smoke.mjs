/**
 * Upgrade smoke from a published Windows release to this build. The OLD release's
 * own engine and launcher drive the update, as they do on a user's machine.
 *
 *   web        the running web process starts the update (real process tree)
 *   terminal   `dsh update` from a terminal while the server runs
 *   installer  the new installer engine runs over the live old install
 *
 * Usage: node scripts/lifecycle/windows-upgrade-smoke.mjs --old <tree> --new <tree> --work <dir>
 */
import fs from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import { spawn, spawnSync } from 'node:child_process'
import { pathToFileURL } from 'node:url'

const args = {}
for (let i = 2; i < process.argv.length; i += 2) args[process.argv[i].replace(/^--/u, '')] = process.argv[i + 1]
if (!args.old || !args.new || !args.work) throw new Error('usage: windows-upgrade-smoke.mjs --old <tree> --new <tree> --work <dir>')

const TARGET = '99.0.0-upgrade.1'
const sleep = ms => new Promise(resolve => { setTimeout(resolve, ms) })
const log = message => console.log(`upgrade-smoke: ${message}`)
const readJson = (file) => { try { return JSON.parse(fs.readFileSync(file, 'utf8')) } catch { return undefined } }
const engineOf = tree => path.join(tree, 'scripts', 'lifecycle', 'cli.mjs')

function run(label, command, argv, options = {}) {
  const started = Date.now()
  const result = spawnSync(command, argv, { encoding: 'utf8', windowsHide: true, timeout: 900_000, ...options })
  const output = `${result.stdout ?? ''}${result.stderr ?? ''}`.trim().slice(-1500)
  log(`${label}: exit ${String(result.status)} in ${String(Date.now() - started)} ms\n${output}`)
  return { status: result.status, output }
}

async function freePort() {
  const server = net.createServer()
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  await new Promise(resolve => server.close(resolve))
  return port
}

async function answers(port) {
  try {
    const response = await fetch(`http://127.0.0.1:${String(port)}/`, { redirect: 'manual', signal: AbortSignal.timeout(2000) })
    return response.status < 500
  } catch { return false }
}

async function waitFor(predicate, timeoutMs) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return true
    await sleep(500)
  }
  return false
}

function nodeProcesses(needle) {
  const script = "Get-CimInstance Win32_Process -Filter \"Name='node.exe'\" | Select-Object ProcessId,ParentProcessId,CommandLine | ConvertTo-Json -Compress"
  const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8', windowsHide: true, timeout: 60_000 })
  let rows = []
  try { rows = [JSON.parse(result.stdout)].flat() } catch { /* none */ }
  return rows.filter(row => String(row.CommandLine ?? '').toLowerCase().includes(needle.toLowerCase()))
}

const supervisors = prefix => nodeProcesses(prefix).filter(row => String(row.CommandLine).includes('supervisor'))

async function snapshot(install) {
  const harness = path.join(install.prefix, 'harness')
  const state = path.join(install.home, 'state')
  return {
    active: readJson(path.join(harness, 'active.json'))?.version,
    answers: await answers(install.port),
    marker: readJson(path.join(harness, '.update-run.json'))?.phase,
    lock: fs.existsSync(path.join(harness, '.update.lock')),
    control: ['supervisor.stop', 'restart.request', 'drain.request'].filter(name => fs.existsSync(path.join(state, name))),
    supervisors: supervisors(install.prefix).map(row => row.ProcessId),
    updaters: nodeProcesses(install.prefix).filter(row => /cli\.mjs"?\s+update/u.test(String(row.CommandLine))).map(row => row.ProcessId),
  }
}

/** A real old install: old engine, managed node, recorded port, Scheduled Task. */
async function installOld(name) {
  const root = path.join(args.work, name)
  const install = { name, prefix: path.join(root, 'dsh'), home: path.join(root, 'home'), port: await freePort() }
  install.bin = path.join(install.prefix, 'bin')
  install.env = { ...process.env, DSH_HOME: install.home }
  install.node = path.join(install.prefix, 'runtime', 'node', process.versions.node, 'node.exe')
  fs.mkdirSync(path.dirname(install.node), { recursive: true })
  fs.copyFileSync(process.execPath, install.node)
  install.common = ['--prefix', install.prefix, '--dsh-home', install.home]
  const done = run(`${name}: install old`, install.node, [engineOf(args.old), 'install', ...install.common, '--bin-dir', install.bin, '--source', args.old, '--no-service', '--no-path'], { env: install.env })
  if (done.status !== 0) throw new Error(`${name}: old install failed`)
  const stateFile = path.join(install.prefix, 'harness', 'install-state.json')
  fs.writeFileSync(stateFile, JSON.stringify({ ...readJson(stateFile), webPort: install.port }, null, 2))
  install.oldVersion = readJson(path.join(install.prefix, 'harness', 'active.json')).version
  install.oldTree = path.join(install.prefix, 'harness', install.oldVersion)
  return install
}

const dsh = (install, label, argv) => run(`${install.name}: dsh ${label}`, 'cmd.exe', ['/d', '/c', path.join(install.bin, 'dsh.cmd'), ...argv], { env: install.env })

async function startOldTask(install) {
  run(`${install.name}: old service install`, install.node, [engineOf(install.oldTree), 'service', 'install', ...install.common], { env: install.env })
  if (!await waitFor(() => answers(install.port), 120_000)) throw new Error(`${install.name}: old server never answered ${JSON.stringify(await snapshot(install))}`)
}

async function expectNew(install, how) {
  const up = await waitFor(() => answers(install.port), 120_000)
  await sleep(20_000) // a stale stop request used to end the server after a few seconds
  const state = await snapshot(install)
  log(`RESULT ${install.name}: after ${how}: ${JSON.stringify(state)}`)
  if (!up || !state.answers || state.active !== TARGET || state.supervisors.length !== 1) {
    log(failureLogs(install))
    throw new Error(`${install.name}: new version is not running after ${how}`)
  }
}

/** Server logs and native crash records, printed before cleanup removes them. */
function failureLogs(install) {
  const parts = ['supervisor.log', 'web.log'].map((name) => {
    try { return `--- ${name} ---\n${fs.readFileSync(path.join(install.home, 'logs', name), 'utf8').slice(-5000)}` } catch { return `--- ${name} (absent) ---` }
  })
  const script = "Get-WinEvent -FilterHashtable @{LogName='Application'; ProviderName='Application Error','Windows Error Reporting'; StartTime=(Get-Date).AddMinutes(-10)} -MaxEvents 4 -ErrorAction SilentlyContinue | ForEach-Object { $_.TimeCreated.ToString('o') + ' ' + $_.Message }"
  const crashes = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8', windowsHide: true, timeout: 60_000 })
  parts.push(`--- crash records ---\n${String(crashes.stdout ?? '').trim().slice(0, 5000) || '(none)'}`)
  return parts.join('\n').replace(/token=[^\s"'&]+/gu, 'token=[REDACTED]')
}

async function cleanup(install) {
  // Purge with the explicit automation flag: proves purge removes the prefix
  // and DSH_HOME on a real Windows install, not only --keep-data. A leftover
  // home or prefix FAILS the run (after best-effort disk cleanup).
  const purged = run(`${install.name}: uninstall --purge`, process.execPath, [engineOf(args.new), 'uninstall', ...install.common, '--no-path', '--purge', '--confirm-purge'], { env: install.env })
  for (const row of nodeProcesses(install.prefix)) spawnSync('taskkill.exe', ['/PID', String(row.ProcessId), '/T', '/F'], { windowsHide: true })
  await sleep(2000)
  const homeLeft = fs.existsSync(install.home)
  const prefixLeft = fs.existsSync(install.prefix)
  try { fs.rmSync(path.dirname(install.prefix), { recursive: true, force: true, maxRetries: 10, retryDelay: 500 }) } catch (error) { log(`cleanup: ${String(error)}`) }
  if (purged.status !== 0 || homeLeft || prefixLeft) {
    throw new Error(`${install.name}: purge failed (status ${String(purged.status)}); left ${homeLeft ? 'DSH_HOME ' : ''}${prefixLeft ? 'prefix' : ''}behind`)
  }
}

const localUpdate = ['--source', args.new, '--target-version', TARGET, '--no-path']

async function webScenario() {
  const install = await installOld('web')
  try {
    run('web: old service install', install.node, [engineOf(install.oldTree), 'service', 'install', ...install.common, '--no-start'], { env: install.env })
    // Loaded only by the web process: it starts the update with the old launcher,
    // so the updater sits in the same process tree as after a click in the page.
    const trigger = path.join(install.home, 'start-update')
    const outcome = path.join(install.home, 'start-update.json')
    const packageDir = path.join(install.home, 'profiles', 'web', 'packages', 'enpoi-update-check')
    const launcher = [path.join(packageDir, 'src', 'launcher.ts'), path.join(packageDir, 'lib', 'index.js')].find(file => fs.existsSync(file))
    if (launcher === undefined) throw new Error('web: old launcher not found')
    const hook = path.join(install.home, 'hook.mjs')
    const input = { home: install.home, prefix: install.prefix, shim: path.join(install.bin, 'dsh.cmd'), flag: '--apply', runId: 'upgrade', logPath: path.join(install.home, 'u.log'), pidFile: path.join(install.home, 'u.pid'), platform: 'win32' }
    fs.writeFileSync(hook, [
      "import fs from 'node:fs'",
      `if (/bin\\.js$/u.test(process.argv[1] ?? '') && process.argv.includes('web')) {`,
      '  const timer = setInterval(async () => {',
      `    if (!fs.existsSync(${JSON.stringify(trigger)})) return`,
      '    clearInterval(timer)',
      '    let result',
      `    try { result = (await import(${JSON.stringify(pathToFileURL(launcher).href)})).launchUpdater(${JSON.stringify(input)}) } catch (error) { result = { error: String(error) } }`,
      `    fs.writeFileSync(${JSON.stringify(outcome)}, JSON.stringify({ ...result, webPid: process.pid }))`,
      '  }, 200)',
      '  timer.unref()',
      '}',
      '',
    ].join('\n'))
    const supervisor = spawn(install.node, [path.join(install.bin, 'dsh-supervisor.mjs'), ...install.common, '--port', String(install.port)], {
      env: { ...install.env, NODE_OPTIONS: `--import=${pathToFileURL(hook).href}` }, stdio: 'ignore', windowsHide: true, detached: true,
    })
    supervisor.unref()
    if (!await waitFor(() => answers(install.port), 120_000)) throw new Error(`web: old server never answered ${JSON.stringify(await snapshot(install))}`)
    const prepared = run('web: old prepare', install.node, [engineOf(install.oldTree), 'update', ...install.common, ...localUpdate, '--prepare'], { env: install.env })
    if (prepared.status !== 0) throw new Error('web: old prepare failed')
    fs.writeFileSync(trigger, '')
    if (!await waitFor(() => fs.existsSync(outcome), 30_000)) throw new Error('web: the update was never started')
    log(`web: launch ${fs.readFileSync(outcome, 'utf8')}`)
    if (readJson(outcome)?.error !== undefined) throw new Error('web: the old launcher failed')
    await waitFor(async () => { const now = await snapshot(install); return now.updaters.length === 0 && !now.answers }, 180_000)
    await sleep(5000)
    log(`RESULT web: after the update started from the page: ${JSON.stringify(await snapshot(install))}`)
    dsh(install, 'service start', ['service', 'start'])
    await waitFor(() => answers(install.port), 120_000)
    await sleep(20_000)
    const afterStart = await snapshot(install)
    log(`RESULT web: after dsh service start: ${JSON.stringify(afterStart)}`)
    if (afterStart.active !== TARGET) {
      dsh(install, 'update', ['update', ...localUpdate])
      log(`RESULT web: after a second update from the terminal: ${JSON.stringify(await snapshot(install))}`)
      dsh(install, 'service start', ['service', 'start'])
    }
    await expectNew(install, 'the full recovery')
  } finally { await cleanup(install) }
}

async function terminalScenario() {
  const install = await installOld('terminal')
  try {
    await startOldTask(install)
    dsh(install, 'update', ['update', ...localUpdate])
    log(`RESULT terminal: after dsh update: ${JSON.stringify(await snapshot(install))}`)
    dsh(install, 'service start', ['service', 'start'])
    await expectNew(install, 'dsh update and one dsh service start')
  } finally { await cleanup(install) }
}

async function installerScenario() {
  const install = await installOld('installer')
  try {
    await startOldTask(install)
    const done = run('installer: new install over the live old one', install.node, [engineOf(args.new), 'install', ...install.common, '--bin-dir', install.bin, '--source', args.new, '--version', TARGET, '--no-path'], { env: install.env })
    if (done.status !== 0) throw new Error('installer: install over the old version failed')
    await expectNew(install, 'the installer alone')
  } finally { await cleanup(install) }
}

const failures = []
for (const scenario of [webScenario, terminalScenario, installerScenario]) {
  try { await scenario() } catch (error) {
    failures.push(error instanceof Error ? error.message : String(error))
    log(`FAIL ${failures.at(-1)}`)
  }
}
if (failures.length > 0) process.exit(1)
log('ALL PASS')
