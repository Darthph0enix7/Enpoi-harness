#!/usr/bin/env node
/**
 * Cross-platform release-tree smoke (used by harness-release.yml's Windows
 * build cell; the Unix cells keep their existing bash smoke).
 *
 * Verifies the pruned tree carries the CLI/web/TUI entries, boots the web
 * surface on a free loopback port, probes HTTP, imports the compiled TUI, and
 * shuts the child tree down cleanly (taskkill /T /F on Windows).
 *
 * Usage: node scripts/lifecycle/release-smoke.mjs <tree> [--require-onnx]
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn, spawnSync } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { findFreePort, httpHealth } from './adapters/net.mjs'
import { seedOrRefreshProfile } from './profile-seed.mjs'

function killTree(pid) {
  if (!Number.isInteger(pid)) return
  if (process.platform === 'win32') {
    try { spawnSync('taskkill.exe', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }) } catch { /* gone */ }
    return
  }
  try { process.kill(-pid, 'SIGTERM') } catch { try { process.kill(pid, 'SIGTERM') } catch { /* gone */ } }
  try { spawnSync('pkill', ['-TERM', '-P', String(pid)], { stdio: 'ignore' }) } catch { /* no pkill */ }
}

function run(label, command, args, options = {}) {
  const result = spawnSync(command, args, { encoding: 'utf8', timeout: options.timeout ?? 180_000, cwd: options.cwd, env: options.env ?? process.env, windowsHide: true })
  if (result.error || result.status !== 0) {
    throw new Error(`${label} failed (status ${String(result.status)}): ${result.error?.message ?? ''}\n${result.stdout ?? ''}\n${result.stderr ?? ''}`)
  }
  if (options.echo) process.stdout.write(result.stdout ?? '')
  return result.stdout ?? ''
}

async function main() {
  const args = process.argv.slice(2)
  const requireOnnx = args.includes('--require-onnx')
  const tree = path.resolve(args.find(arg => !arg.startsWith('--')) ?? process.cwd())
  const required = [
    'apps/cli/lib/bin.js',
    'apps/web/dist/index.html',
    '.dsh-build/client-build-environment.json',
    'docs/creator/00-index.md',
    'apps/enpoi-tui/lib/types/dsh-adapter/host-entry.js',
    'apps/enpoi-tui/lib/types/index.js',
    'scripts/lifecycle/cli.mjs',
  ]
  for (const relative of required) {
    const file = path.join(tree, ...relative.split('/'))
    if (!fs.existsSync(file)) throw new Error(`release-smoke: missing ${relative} in ${tree}`)
  }
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-release-smoke-'))
  const home = path.join(scratch, 'home')
  const cwd = path.join(scratch, 'cwd')
  fs.mkdirSync(home, { recursive: true })
  fs.mkdirSync(cwd, { recursive: true })
  const env = {
    ...process.env,
    DSH_HOME: home,
    DSH_AGENTS_HOME: path.join(home, '.agents'),
    DSH_TELEMETRY_DISABLED: '1',
    NODE_NO_WARNINGS: '1',
    DEEPSEEK_API_KEY: 'keyless-smoke-no-call',
    SSH_CONNECTION: '',
    SSH_TTY: '',
  }
  const bin = path.join(tree, 'apps', 'cli', 'lib', 'bin.js')
  const versionOut = run('smoke --version', process.execPath, [bin, '--version'], { cwd, env })
  process.stdout.write(`release-smoke: --version -> ${versionOut.trim()}\n`)
  const configOut = run('smoke --dump-default-config', process.execPath, [bin, '--profile', 'web', '--dump-default-config'], { cwd, env })
  if (configOut.trim().length < 10) throw new Error('release-smoke: --dump-default-config printed nothing')

  // Import the compiled TUI index (requires workspace copies in the tree).
  const tuiEntry = path.join(tree, 'apps', 'enpoi-tui', 'lib', 'types', 'index.js')
  run('smoke tui-import', process.execPath, ['--input-type=module', '-e', `await import(${JSON.stringify(pathToFileURL(tuiEntry).href)})`], { cwd: tree, env, timeout: 60_000 })
  process.stdout.write('release-smoke: tui import ok\n')

  if (requireOnnx) {
    run('smoke onnx-probe', process.execPath, [fileURLToPath(new URL('./onnx-probe.mjs', import.meta.url)), tree], { cwd: tree, env, echo: true })
  }

  // Seed the shipped web profile when present so the boot check verifies every
  // bundled plugin (e.g. dsh-enpoi-*, otel) imports cleanly in the pruned tree.
  const shippedProfile = path.join(tree, 'profile', 'web')
  if (fs.existsSync(path.join(shippedProfile, 'package.json'))) {
    process.stdout.write('release-smoke: seeding the shipped web profile\n')
    const seeded = seedOrRefreshProfile({ shippedDir: shippedProfile, dshHome: home })
    if (!seeded.ok) throw new Error(`release-smoke: profile seed failed: ${seeded.error ?? 'unknown'}`)
    process.stdout.write(`release-smoke: profile seeded (${String(seeded.mode)})\n`)
  }

  // Boot `dsh web --port 0 --no-open` and wait for the served URL + HTTP 200.
  const logFile = path.join(scratch, 'web.log')
  const out = fs.openSync(logFile, 'w')
  const child = spawn(process.execPath, [bin, 'web', '--port', '0', '--no-open'], { cwd, env, stdio: ['ignore', out, out], windowsHide: true, detached: process.platform !== 'win32' })
  let logText = ''
  try {
    const deadline = Date.now() + 180_000
    let url
    while (Date.now() < deadline) {
      logText = fs.readFileSync(logFile, 'utf8')
      const match = /dsh web: (http:\/\/127\.0\.0\.1:\d+\/?[^\s]*)/.exec(logText)
      if (match) { url = match[1]; break }
      if (child.exitCode !== null) break
      await new Promise(resolve => setTimeout(resolve, 500))
    }
    if (!url) {
      throw new Error(`release-smoke: web did not print its URL (exit ${String(child.exitCode)})\n${logText}`)
    }
    const origin = new URL(url).origin
    const healthOk = await httpHealth(`${origin}/health`, { timeoutMs: 2000 })
    let rootStatus = 0
    try {
      const response = await fetch(origin, { redirect: 'manual' })
      rootStatus = response.status
    } catch { rootStatus = 0 }
    process.stdout.write(`release-smoke: web URL ${origin} (health /health=${healthOk ? '200' : 'other'}, / ${String(rootStatus)})\n`)
    if (!healthOk && !(rootStatus > 0 && rootStatus < 500)) {
      throw new Error(`release-smoke: web surface did not answer HTTP (status ${String(rootStatus)})\n${logText}`)
    }
    if (!logText.includes('dsh web: http://127.0.0.1:')) throw new Error('release-smoke: missing web URL evidence line')
    if (/ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING|entries did not activate|failed to import:/i.test(logText)) {
      throw new Error(`release-smoke: web booted with plugin activation errors:\n${logText}`)
    }

    // Attach record self-heal: deleting it while the server runs brings it back.
    const recordPath = path.join(home, 'state', 'web-url.json')
    const readRecord = () => {
      try { return JSON.parse(fs.readFileSync(recordPath, 'utf8')) } catch { return undefined }
    }
    const waitForRecord = async (label, predicate, timeoutMs = 20_000) => {
      const deadline = Date.now() + timeoutMs
      let last
      while (Date.now() < deadline) {
        last = readRecord()
        if (last !== undefined && predicate(last)) return last
        await new Promise(resolve => setTimeout(resolve, 200))
      }
      throw new Error(`release-smoke: ${label}: attach record did not match (last=${JSON.stringify(last)})`)
    }
    const recorded = await waitForRecord('initial record', record => record.pid === child.pid)
    if (recorded.port !== Number(origin.split(':').pop())) {
      throw new Error(`release-smoke: attach record port ${String(recorded.port)} does not match ${origin}`)
    }
    fs.rmSync(recordPath, { force: true })
    await waitForRecord('record restored after deletion', record => record.pid === child.pid && record.port === recorded.port)
    process.stdout.write('release-smoke: deleted attach record returned\n')

    // A second instance on another port must not take or delete the first record.
    const secondPort = await findFreePort()
    const secondLogFile = path.join(scratch, 'web-second.log')
    const secondOut = fs.openSync(secondLogFile, 'w')
    const second = spawn(process.execPath, [bin, 'web', '--foreground', '--host', '127.0.0.1', '--port', String(secondPort), '--no-open'], { cwd, env, stdio: ['ignore', secondOut, secondOut], windowsHide: true, detached: process.platform !== 'win32' })
    const secondAnswers = async () => {
      try {
        const response = await fetch(`http://127.0.0.1:${String(secondPort)}/`, { redirect: 'manual', signal: AbortSignal.timeout(1500) })
        await response.text().catch(() => '')
        return response.status > 0 && response.status < 500
      } catch {
        return false
      }
    }
    try {
      const secondDeadline = Date.now() + 120_000
      // One answer is proof: right after it the server is busy loading for a
      // second or more, so asking again at once fails on a slow machine.
      let answered = false
      while (Date.now() < secondDeadline) {
        answered = await secondAnswers()
        if (answered || second.exitCode !== null) break
        await new Promise(resolve => setTimeout(resolve, 300))
      }
      if (second.exitCode !== null || !answered) {
        let secondLog = ''
        try { secondLog = fs.readFileSync(secondLogFile, 'utf8').slice(-2000) } catch { /* no log */ }
        throw new Error(`release-smoke: second instance did not answer on ${String(secondPort)}\n${secondLog}`)
      }
      await waitForRecord('record kept while second instance runs', record => record.pid === child.pid && record.port === recorded.port)
    } finally {
      killTree(second.pid)
      await new Promise(resolve => {
        const timer = setTimeout(() => { try { second.kill('SIGKILL') } catch { /* gone */ } resolve(undefined) }, 10_000)
        second.once('exit', () => { clearTimeout(timer); resolve(undefined) })
      })
      try { fs.closeSync(secondOut) } catch { /* closed */ }
    }
    await waitForRecord('record survives second instance exit', record => record.pid === child.pid && record.port === recorded.port)
    process.stdout.write('release-smoke: second instance start/stop preserved the first record\n')
  } finally {
    killTree(child.pid)
    await new Promise(resolve => {
      const timer = setTimeout(() => { try { child.kill('SIGKILL') } catch { /* gone */ } resolve(undefined) }, 10_000)
      child.once('exit', () => { clearTimeout(timer); resolve(undefined) })
    })
    try { fs.closeSync(out) } catch { /* closed */ }
    try { fs.rmSync(scratch, { recursive: true, force: true }) } catch { /* best effort */ }
  }
  process.stdout.write('release-smoke: PASS\n')
  return 0
}

const isMain = process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isMain) {
  main().then(code => { process.exitCode = code }, (error) => {
    process.stderr.write(`release-smoke: ${error instanceof Error ? error.message : String(error)}\n`)
    process.exitCode = 1
  })
}
