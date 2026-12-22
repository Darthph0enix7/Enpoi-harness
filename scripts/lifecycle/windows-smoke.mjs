#!/usr/bin/env node
/**
 * Real Windows smoke orchestrator (run by .github/workflows/windows-smoke.yml
 * on a GitHub-hosted windows runner, after the release zip is extracted into a
 * clean prefix).
 *
 * Exercises, against the real extracted release tree:
 *   1. lifecycle install (--no-service) + active.json + shims
 *   2. dsh.cmd --version and dsh.cmd doctor --json
 *   3. onnxruntime-node CPU inference (VC++ runtime + stripped DirectML)
 *   4. apps/enpoi-tui/lib/types/index.js import
 *   5. supervisor start -> HTTP healthy -> restart request -> generation
 *      bumped -> HTTP healthy -> clean stop via control file
 *   6. update lifecycle: rollback on failed health, K=1 prune, KEEP_FAILED=0,
 *      .cache cleanup, successful update and shim resolution
 *   7. clean uninstall (prefix removed, DSH_HOME preserved)
 *
 * Usage: node scripts/lifecycle/windows-smoke.mjs --tree <extracted-tree>
 *          --prefix <clean-prefix> --home <dsh-home>
 */
import fs from 'node:fs'
import path from 'node:path'
import { spawn, spawnSync } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { findFreePort, httpHealth } from './adapters/net.mjs'

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url))

function parseArgs(argv) {
  const options = {}
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]
    if (token === '--tree' || token === '--prefix' || token === '--home') {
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

function sleep(ms) { return new Promise(resolve => setTimeout(resolve, ms)) }

function readJsonFile(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) } catch { return undefined }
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

async function main() {
  const args = parseArgs(process.argv.slice(2))
  if (!args.tree || !args.prefix || !args.home) {
    process.stderr.write('usage: windows-smoke.mjs --tree <extracted-tree> --prefix <prefix> --home <dsh-home>\n')
    return 2
  }
  const tree = path.resolve(args.tree)
  const prefix = path.resolve(args.prefix)
  const home = path.resolve(args.home)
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

  // ── 1. Install into a clean prefix (no Developer Mode symlink assumption) ──
  console.log('windows-smoke: 1/7 install (--no-service)')
  if (fs.existsSync(prefix)) fs.rmSync(prefix, { recursive: true, force: true })
  if (fs.existsSync(home)) fs.rmSync(home, { recursive: true, force: true })
  const installed = run('install', node, [engine, 'install', '--prefix', prefix, '--dsh-home', home, '--bin-dir', binDir, '--channel', 'stable', '--source', tree, '--no-service', '--no-path', '--keep-versions', '1', '--keep-failed', '0'])
  const expectedVersion = JSON.parse(fs.readFileSync(path.join(tree, 'package.json'), 'utf8')).version
  if (installed.status !== 0) throw new Error('install failed')
  const version = activeVersion(prefix)
  if (version !== expectedVersion) throw new Error(`active.json version ${String(version)} != tree ${expectedVersion}`)
  for (const name of ['dsh.cmd', 'dsh.ps1', 'enpoi.cmd', 'dsh-peer.cmd', 'dsh-launch.mjs', 'dsh-supervisor.mjs']) {
    if (!fs.existsSync(path.join(binDir, name))) throw new Error(`install did not emit ${name}`)
  }
  if (!fs.existsSync(path.join(harness, version, 'scripts', 'lifecycle', 'cli.mjs'))) throw new Error('installed tree missing lifecycle engine')
  console.log(`windows-smoke: installed ${version} at ${prefix}`)

  // ── 2. Shims: dsh.cmd --version and dsh.cmd doctor --json ──
  console.log('windows-smoke: 2/7 dsh.cmd --version && doctor')
  const dshCmd = path.join(binDir, 'dsh.cmd')
  const versionRun = run('dsh.cmd --version', dshCmd, ['--version'], { shell: process.platform === 'win32', env, cwd: tree })
  if (!versionRun.stdout.includes(expectedVersion)) throw new Error(`dsh.cmd --version did not report ${expectedVersion}: ${versionRun.stdout}`)
  const doctorRun = run('dsh.cmd doctor --json', dshCmd, ['doctor', '--json'], { shell: process.platform === 'win32', env, cwd: tree, allowFailure: true, echo: false, timeout: 180_000 })
  if (doctorRun.stdout.trim() === '') throw new Error(`dsh.cmd doctor produced no output (status ${String(doctorRun.status)})`)
  try {
    JSON.parse(doctorRun.stdout)
    console.log(`windows-smoke: doctor --json parsed (exit ${String(doctorRun.status)})`)
  } catch {
    console.log(`windows-smoke: doctor ran (exit ${String(doctorRun.status)}); non-JSON output tolerated`)
  }

  // ── 3. ONNX Runtime CPU inference + cmd.exe batch trampoline smoke ──
  console.log('windows-smoke: 3/7 onnxruntime-node CPU inference')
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
    })
    if (probeOut.status !== 0) throw new Error(`cmd trampoline probe exited ${probeOut.status}: ${probeOut.stderr}`)
    const parsed = JSON.parse(probeOut.stdout.trim())
    if (JSON.stringify(parsed) !== JSON.stringify(testArgs)) {
      throw new Error(`cmd trampoline quoting mismatch: expected ${JSON.stringify(testArgs)}, got ${JSON.stringify(parsed)}`)
    }
    fs.rmSync(probeDir, { recursive: true, force: true })
    console.log('windows-smoke: cmd.exe batch trampoline preserved spaces & metacharacters verbatim')
  }

  // ── 4. Compiled TUI import ──
  console.log('windows-smoke: 4/7 TUI import')
  const tuiEntry = path.join(tree, 'apps', 'enpoi-tui', 'lib', 'types', 'index.js')
  if (!fs.existsSync(tuiEntry)) throw new Error(`missing ${tuiEntry}`)
  const tuiImport = spawnSync(node, ['--input-type=module', '-e', `await import(${JSON.stringify(pathToFileURL(tuiEntry).href)})`], { cwd: tree, env, encoding: 'utf8', windowsHide: true, timeout: 120_000 })
  if (tuiImport.status !== 0) throw new Error(`TUI import failed: ${tuiImport.stderr}`)
  console.log('windows-smoke: TUI import ok')

  // ── 5. Supervisor: start -> health -> restart -> generation bump -> stop ──
  console.log('windows-smoke: 5/7 supervisor lifecycle')
  const port = await findFreePort()
  const stateFile = path.join(home, 'state', 'supervisor.json')
  const supervisorLog = []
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
      await sleep(1000)
    }
    if (!baseline || !baseline.childPid) {
      const dump = ['supervisor.log', 'web.log'].map((name) => {
        const p = path.join(home, 'logs', name)
        try { return `--- ${name} ---\n${fs.readFileSync(p, 'utf8').slice(-4000)}` } catch { return `--- ${name} (absent) ---` }
      }).join('\n')
      throw new Error(`supervisor did not start a child (exitCode=${String(supervisor.exitCode)}, state=${JSON.stringify(baseline)})\n${supervisorLog.join('')}\n${dump}`)
    }
    await waitForWeb(port)
    console.log(`windows-smoke: supervisor gen ${String(baseline.generation)} child ${String(baseline.childPid)} healthy on :${String(port)}`)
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
  } finally {
    if (supervisor.exitCode === null) killTree(supervisor.pid)
    await Promise.race([new Promise(resolve => supervisor.once('exit', resolve)), sleep(5000)])
  }

  // ── 6. Update lifecycle: rollback, K=1, KEEP_FAILED=0, .cache cleanup ──
  console.log('windows-smoke: 6/7 update lifecycle')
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
  console.log(`windows-smoke: update switched ${version} -> ${target2}; K=1 pruned previous; shims resolve active.json`)

  // 7. Clean uninstall (keep user data).
  console.log('windows-smoke: 7/7 clean uninstall (--keep-data)')
  fs.mkdirSync(home, { recursive: true })
  fs.writeFileSync(path.join(home, 'keep-me.txt'), 'user data')
  const uninstalled = run('uninstall', node, [engine, 'uninstall', '--prefix', prefix, '--dsh-home', home, '--no-path', '--keep-data'], { env })
  if (uninstalled.status !== 0) throw new Error('uninstall failed')
  if (fs.existsSync(prefix)) throw new Error(`uninstall left the prefix behind: ${prefix}`)
  if (!fs.existsSync(path.join(home, 'keep-me.txt'))) throw new Error('uninstall removed user data without --purge')
  console.log('windows-smoke: uninstall removed prefix and preserved DSH_HOME')
  console.log('windows-smoke: ALL PASS')
  return 0
}

main().then(code => { process.exitCode = code }, (error) => {
  process.stderr.write(`windows-smoke: FAIL: ${error instanceof Error ? error.message : String(error)}\n`)
  process.exitCode = 1
})
