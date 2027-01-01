#!/usr/bin/env node
/**
 * Unix end-to-end lifecycle smoke for a real release tree.
 *
 * Runs install -> health check -> update from the previous published release ->
 * uninstall (keep data) -> reinstall -> purge -> assert nothing harness-created
 * remains -> reinstall again. Before the real update it also breaks the update
 * on purpose (no network, bad checksum, killed while unpacking, full disk) and
 * checks the old version keeps running. All of it happens inside a throwaway HOME/prefix with a local
 * HTTP server for the release assets and stub service managers that actually
 * launch the unit's ExecStart/ProgramArguments (so the health check is real).
 *
 * Usage:
 *   node scripts/unix-smoke.mjs --candidate <tarball> --previous <tarball>
 *     [--work <dir>] [--keep] [--service-mode stub|real]
 *     [--node <node-binary>] [--pnpm <pnpm-binary>]
 *
 * The candidate and previous tarballs are named
 * dsh-harness-<version>-<os>-<arch>.tar.gz; the version is parsed from the
 * name (override with --candidate-version / --previous-version).
 */
import fs from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { spawn, spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const installSh = path.join(repoRoot, 'scripts', 'install.sh')
const platformOs = process.platform === 'darwin' ? 'darwin' : 'linux'
const platformArch = process.arch === 'arm64' ? 'arm64' : 'x64'

function parseArgs(argv) {
  const out = { keep: false, serviceMode: 'stub' }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--keep') { out.keep = true; continue }
    if (!arg.startsWith('--')) throw new Error(`unexpected argument: ${arg}`)
    const key = arg.slice(2)
    const value = argv[i + 1]
    if (value === undefined || value.startsWith('--')) throw new Error(`missing value for ${arg}`)
    i += 1
    if (key === 'candidate') out.candidate = value
    else if (key === 'previous') out.previous = value
    else if (key === 'work') out.work = value
    else if (key === 'service-mode') out.serviceMode = value
    else if (key === 'node') out.node = value
    else if (key === 'pnpm') out.pnpm = value
    else if (key === 'candidate-version') out.candidateVersion = value
    else if (key === 'previous-version') out.previousVersion = value
    else throw new Error(`unknown option: ${arg}`)
  }
  if (!out.candidate) throw new Error('--candidate <tarball> is required')
  if (!out.previous) throw new Error('--previous <tarball> is required')
  if (!['stub', 'real'].includes(out.serviceMode)) throw new Error('--service-mode must be stub or real')
  return out
}

function versionFromTarball(file) {
  const match = /^dsh-harness-(.+)-(?:linux|darwin)-(?:x64|arm64)\.tar\.gz$/u.exec(path.basename(file))
  if (!match) throw new Error(`cannot parse version from ${path.basename(file)}; pass --candidate-version/--previous-version`)
  return match[1]
}

function sha256File(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')
}

function write(file, content, mode = 0o644) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, content)
  fs.chmodSync(file, mode)
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer()
    server.on('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address()
      server.close(() => resolve(port))
    })
  })
}

function startAssetServer(routes) {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    const file = routes.get(url.pathname)
    if (!file) { res.writeHead(404); res.end('not found'); return }
    const stat = fs.statSync(file)
    const range = req.headers.range
    let start = 0
    let end = stat.size - 1
    let status = 200
    if (typeof range === 'string') {
      const match = /^bytes=(\d*)-(\d*)$/u.exec(range.trim())
      if (match) {
        if (match[1] !== '') start = Number(match[1])
        if (match[2] !== '') end = Number(match[2])
        if (start > end || start >= stat.size) {
          res.writeHead(416, { 'Content-Range': `bytes */${stat.size}` })
          res.end()
          return
        }
        status = 206
      }
    }
    const headers = {
      'Content-Type': 'application/octet-stream',
      'Content-Length': String(end - start + 1),
      'Accept-Ranges': 'bytes',
    }
    if (status === 206) headers['Content-Range'] = `bytes ${start}-${end}/${stat.size}`
    res.writeHead(status, headers)
    if (req.method === 'HEAD') { res.end(); return }
    fs.createReadStream(file, { start, end }).pipe(res)
  })
  return new Promise((resolve, reject) => {
    server.on('error', reject)
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }))
  })
}

function tail(text, limit = 6000) {
  const value = String(text ?? '')
  return value.length <= limit ? value : value.slice(value.length - limit)
}

function run(label, args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn('bash', [installSh, ...args], { env: options.env, stdio: ['pipe', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', chunk => { stdout += chunk })
    child.stderr.on('data', chunk => { stderr += chunk })
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      reject(new Error(`${label}: timed out after ${String(options.timeout ?? 900_000)}ms\n--- stdout ---\n${tail(stdout)}\n--- stderr ---\n${tail(stderr)}`))
    }, options.timeout ?? 900_000)
    child.on('error', error => { clearTimeout(timer); reject(new Error(`${label}: ${error.message}`)) })
    child.on('close', code => {
      clearTimeout(timer)
      if (code !== 0) {
        reject(new Error(`${label} failed (exit ${String(code)})\n--- stdout ---\n${tail(stdout)}\n--- stderr ---\n${tail(stderr)}`))
      } else {
        resolve({ status: code, stdout, stderr })
      }
    })
    if (options.input) child.stdin.write(options.input)
    child.stdin.end()
  })
}

function httpHealth(port, timeoutMs = 60_000) {
  const deadline = Date.now() + timeoutMs
  return new Promise((resolve, reject) => {
    const attempt = () => {
      const req = http.get({ host: '127.0.0.1', port, path: '/', timeout: 3000 }, res => {
        res.resume()
        const code = res.statusCode ?? 0
        if ((code >= 200 && code < 400) || code === 401 || code === 403) resolve(code)
        else retry(new Error(`HTTP ${String(code)}`))
      })
      req.on('timeout', () => { req.destroy(new Error('timeout')) })
      req.on('error', retry)
    }
    const retry = error => {
      if (Date.now() > deadline) reject(new Error(`health check on 127.0.0.1:${String(port)} failed: ${error.message}`))
      else setTimeout(attempt, 500)
    }
    attempt()
  })
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try { process.kill(pid, 0); return true } catch { return false }
}

function servicePids(stateDir) {
  const pids = []
  for (const name of fs.readdirSync(stateDir)) {
    if (!name.endsWith('.pid')) continue
    const pid = Number(fs.readFileSync(path.join(stateDir, name), 'utf8').trim())
    if (pidAlive(pid)) pids.push(pid)
  }
  return pids
}

function stopAllServices(stateDir) {
  for (const name of fs.readdirSync(stateDir)) {
    if (!name.endsWith('.pid')) continue
    const file = path.join(stateDir, name)
    const pid = Number(fs.readFileSync(file, 'utf8').trim())
    if (pidAlive(pid)) {
      try { process.kill(-pid, 'SIGTERM') } catch { try { process.kill(pid, 'SIGTERM') } catch { /* gone */ } }
    }
    fs.rmSync(file, { force: true })
  }
}

function snapshot(root) {
  const out = {}
  const walk = dir => {
    let entries = []
    try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return }
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(dir, entry.name)
      const rel = path.relative(root, full)
      if (entry.isSymbolicLink()) out[rel] = `link:${fs.readlinkSync(full)}`
      else if (entry.isDirectory()) { out[rel] = 'dir'; walk(full) }
      else out[rel] = `file:${sha256File(full)}`
    }
  }
  walk(root)
  return out
}

function writeStubs(stubs, serviceMode) {
  const systemctl = `#!/usr/bin/env node
const fs = require('node:fs'), path = require('node:path'), cp = require('node:child_process')
const log = process.env.STUB_LOG, stateDir = process.env.STUB_STATE, home = process.env.HOME
const args = process.argv.slice(2)
if (log) fs.appendFileSync(log, 'systemctl ' + args.join(' ') + '\\n')
const a = args[0] === '--user' ? args.slice(1) : args.slice()
const cmd = a[0], unit = a[a.length - 1]
const unitDir = path.join(home, '.config/systemd/user')
const unitFile = path.join(unitDir, unit)
const pidFile = path.join(stateDir, 'systemd-' + unit + '.pid')
const alive = pid => Number.isInteger(pid) && pid > 0 && (() => { try { process.kill(pid, 0); return true } catch { return false } })()
const readPid = () => { try { return Number(fs.readFileSync(pidFile, 'utf8').trim()) } catch { return 0 } }
// Real service managers wait for the old process before starting the new one.
const waitGone = pid => {
  const nap = new Int32Array(new SharedArrayBuffer(4))
  for (let i = 0; i < 150 && alive(pid); i += 1) Atomics.wait(nap, 0, 0, 100)
  if (alive(pid)) { try { process.kill(-pid, 'SIGKILL') } catch {} Atomics.wait(nap, 0, 0, 200) }
}
const stop = () => {
  const pid = readPid()
  if (pid && alive(pid)) { try { process.kill(-pid, 'SIGTERM') } catch { try { process.kill(pid, 'SIGTERM') } catch {} } waitGone(pid) }
  fs.rmSync(pidFile, { force: true })
}
const start = () => {
  stop()
  let text = ''
  try { text = fs.readFileSync(unitFile, 'utf8') } catch { process.exit(1) }
  const execLine = text.split('\\n').find(line => line.startsWith('ExecStart='))
  if (!execLine) process.exit(1)
  const parts = execLine.slice('ExecStart='.length).trim().split(/\\s+/)
  const env = { ...process.env }
  for (const line of text.split('\\n')) {
    if (!line.startsWith('Environment=')) continue
    let value = line.slice('Environment='.length)
    if (value.startsWith('"') && value.endsWith('"')) value = value.slice(1, -1)
    const eq = value.indexOf('=')
    if (eq > 0) env[value.slice(0, eq)] = value.slice(eq + 1)
  }
  const child = cp.spawn(parts[0], parts.slice(1), { detached: true, stdio: 'ignore', env })
  child.unref()
  fs.writeFileSync(pidFile, String(child.pid))
}
switch (cmd) {
  case 'cat': try { process.stdout.write(fs.readFileSync(unitFile, 'utf8')) } catch { process.exit(1) } break
  case 'enable': {
    const wants = path.join(unitDir, 'default.target.wants')
    fs.mkdirSync(wants, { recursive: true })
    try { fs.symlinkSync('../' + unit, path.join(wants, unit)) } catch {}
    break
  }
  case 'disable': try { fs.rmSync(path.join(unitDir, 'default.target.wants', unit), { force: true }) } catch {} break
  case 'start': case 'restart': start(); break
  case 'stop': stop(); break
  case 'is-active': {
    const active = alive(readPid())
    if (!a.includes('--quiet')) process.stdout.write(active ? 'active\\n' : 'inactive\\n')
    process.exit(active ? 0 : 3)
  }
  case 'is-enabled': {
    const enabled = fs.existsSync(path.join(unitDir, 'default.target.wants', unit))
    process.stdout.write(enabled ? 'enabled\\n' : 'disabled\\n')
    process.exit(enabled ? 0 : 1)
  }
  case 'list-unit-files': {
    try {
      for (const name of fs.readdirSync(unitDir)) {
        if (!name.endsWith('.service')) continue
        const enabled = fs.existsSync(path.join(unitDir, 'default.target.wants', name))
        process.stdout.write(name + ' ' + (enabled ? 'enabled' : 'disabled') + '\\n')
      }
    } catch {}
    break
  }
  default: break
}
process.exit(0)
`
  const launchctl = `#!/usr/bin/env node
const fs = require('node:fs'), path = require('node:path'), cp = require('node:child_process')
const log = process.env.STUB_LOG, stateDir = process.env.STUB_STATE
const args = process.argv.slice(2)
if (log) fs.appendFileSync(log, 'launchctl ' + args.join(' ') + '\\n')
const cmd = args[0]
const labelOf = target => String(target ?? '').split('/').pop()
const pidFile = label => path.join(stateDir, 'launchd-' + label + '.pid')
const plistFile = label => path.join(stateDir, 'launchd-' + label + '.plist')
const alive = pid => Number.isInteger(pid) && pid > 0 && (() => { try { process.kill(pid, 0); return true } catch { return false } })()
const readPid = label => { try { return Number(fs.readFileSync(pidFile(label), 'utf8').trim()) } catch { return 0 } }
// Real service managers wait for the old process before starting the new one.
const waitGone = pid => {
  const nap = new Int32Array(new SharedArrayBuffer(4))
  for (let i = 0; i < 150 && alive(pid); i += 1) Atomics.wait(nap, 0, 0, 100)
  if (alive(pid)) { try { process.kill(-pid, 'SIGKILL') } catch {} Atomics.wait(nap, 0, 0, 200) }
}
const stop = label => {
  const pid = readPid(label)
  if (pid && alive(pid)) { try { process.kill(-pid, 'SIGTERM') } catch { try { process.kill(pid, 'SIGTERM') } catch {} } waitGone(pid) }
  fs.rmSync(pidFile(label), { force: true })
}
const start = (label, plist) => {
  stop(label)
  const text = fs.readFileSync(plist, 'utf8')
  const arrayMatch = /<key>ProgramArguments<\\/key>\\s*<array>([\\s\\S]*?)<\\/array>/u.exec(text)
  if (!arrayMatch) process.exit(1)
  const parts = [...arrayMatch[1].matchAll(/<string>([\\s\\S]*?)<\\/string>/gu)].map(m => m[1])
  const env = { ...process.env }
  const envMatch = /<key>EnvironmentVariables<\\/key>\\s*<dict>([\\s\\S]*?)<\\/dict>/u.exec(text)
  if (envMatch) {
    for (const pair of envMatch[1].matchAll(/<key>([\\s\\S]*?)<\\/key>\\s*<string>([\\s\\S]*?)<\\/string>/gu)) env[pair[1]] = pair[2]
  }
  const child = cp.spawn(parts[0], parts.slice(1), { detached: true, stdio: 'ignore', env })
  child.unref()
  fs.writeFileSync(pidFile(label), String(child.pid))
  fs.writeFileSync(plistFile(label), plist)
}
switch (cmd) {
  case 'print': {
    const target = args[1] ?? ''
    const parts = target.split('/')
    if (parts.length >= 3) {
      const label = parts[parts.length - 1]
      const pid = readPid(label)
      if (alive(pid)) { process.stdout.write('pid = ' + String(pid) + '\\n'); process.exit(0) }
      process.exit(1)
    }
    process.exit(0)
  }
  case 'bootstrap': {
    const plist = args[args.length - 1]
    const label = path.basename(plist, '.plist')
    start(label, plist)
    break
  }
  case 'bootout': stop(labelOf(args[args.length - 1])); break
  case 'kickstart': {
    const label = labelOf(args[args.length - 1])
    let plist = ''
    try { plist = fs.readFileSync(plistFile(label), 'utf8') } catch {}
    if (plist) start(label, plist)
    break
  }
  default: break
}
process.exit(0)
`
  const tailscale = `#!/usr/bin/env node
const fs = require('node:fs')
if (process.env.STUB_LOG) fs.appendFileSync(process.env.STUB_LOG, 'tailscale ' + process.argv.slice(2).join(' ') + '\\n')
const args = process.argv.slice(2)
if (args[0] === 'ip') process.stdout.write('100.64.0.5\\n')
else if (args[0] === 'status') process.stdout.write('{"Self":{"DNSName":"smoke.tail.ts.net."}}\\n')
process.exit(0)
`
  const noop = name => `#!/usr/bin/env node
const fs = require('node:fs')
if (process.env.STUB_LOG) fs.appendFileSync(process.env.STUB_LOG, '${name} ' + process.argv.slice(2).join(' ') + '\\n')
process.exit(0)
`
  // Only the platform's own manager: the installer picks systemctl whenever it
  // exists, so a stand-in systemctl on macOS would answer for launchd.
  if (platformOs === 'darwin') write(path.join(stubs, 'launchctl'), launchctl, 0o755)
  else write(path.join(stubs, 'systemctl'), systemctl, 0o755)
  write(path.join(stubs, 'tailscale'), tailscale, 0o755)
  write(path.join(stubs, 'socat'), noop('socat'), 0o755)
  write(path.join(stubs, 'loginctl'), noop('loginctl'), 0o755)
  if (serviceMode === 'real') {
    // Real service managers: remove the stubs so the real binaries are used.
    fs.rmSync(path.join(stubs, 'systemctl'), { force: true })
    fs.rmSync(path.join(stubs, 'launchctl'), { force: true })
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  const candidate = path.resolve(args.candidate)
  const previous = path.resolve(args.previous)
  for (const file of [candidate, previous]) {
    if (!fs.existsSync(file)) throw new Error(`missing tarball: ${file}`)
  }
  const candidateVersion = args.candidateVersion ?? versionFromTarball(candidate)
  const previousVersion = args.previousVersion ?? versionFromTarball(previous)
  if (candidateVersion === previousVersion) throw new Error('candidate and previous versions must differ')

  const work = args.work ? path.resolve(args.work) : fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-unix-smoke-'))
  fs.mkdirSync(work, { recursive: true })
  const home = path.join(work, 'home')
  const prefix = path.join(work, 'prefix')
  const dshHome = path.join(work, 'dsh-home')
  const binDir = path.join(work, 'bin')
  const stubs = path.join(work, 'stubs')
  const stateDir = path.join(work, 'state')
  const log = path.join(work, 'stub.log')
  const assets = path.join(work, 'assets')
  for (const dir of [home, prefix, dshHome, binDir, stubs, stateDir, assets]) fs.mkdirSync(dir, { recursive: true })

  // Pre-existing user files that must survive every uninstall.
  write(path.join(home, 'user-file.txt'), 'keep me\n')
  write(path.join(home, '.bashrc'), 'export USER_SETTING=1\n')
  write(path.join(home, '.config/fish/user.fish'), 'function user; end\n')
  const before = snapshot(home)

  writeStubs(stubs, args.serviceMode)

  // Serve both releases from a local HTTP server (no external network).
  const assetName = version => `dsh-harness-${version}-${platformOs}-${platformArch}.tar.gz`
  const sidecarFor = (tarball, version) => {
    const existing = `${tarball}.sha256`
    if (fs.existsSync(existing)) return existing
    const sidecar = path.join(assets, `${assetName(version)}.sha256`)
    write(sidecar, `${sha256File(tarball)}  ${assetName(version)}\n`)
    return sidecar
  }
  const routes = new Map()
  for (const [version, tarball] of [[previousVersion, previous], [candidateVersion, candidate]]) {
    const name = assetName(version)
    routes.set(`/releases/download/v${version}/${name}`, tarball)
    routes.set(`/releases/download/v${version}/${name}.sha256`, sidecarFor(tarball, version))
  }
  const { server, port: assetPort } = await startAssetServer(routes)
  const webPort = await freePort()

  const env = {
    ...process.env,
    HOME: home,
    XDG_CONFIG_HOME: path.join(home, '.config'),
    XDG_DATA_HOME: path.join(home, '.local', 'share'),
    XDG_CACHE_HOME: path.join(home, '.cache'),
    XDG_STATE_HOME: path.join(home, '.local', 'state'),
    SHELL: '/bin/bash',
    DSH_GITHUB_URL: `http://127.0.0.1:${String(assetPort)}`,
    DSH_WEB_PORT: String(webPort),
    DSH_NO_TAILNET: '1',
    // Keep the shared models.dev cache inside DSH_HOME so purge removes it.
    DSH_MODELS_DEV_PATH: path.join(dshHome, 'cache', 'models.json'),
    DSH_TELEMETRY_DISABLED: '1',
    DSH_HEALTH_TIMEOUT: '60',
    STUB_LOG: log,
    STUB_STATE: stateDir,
    PATH: `${stubs}:${args.node ? `${path.dirname(path.resolve(args.node))}:` : ''}${process.env.PATH ?? ''}`,
  }
  if (args.pnpm) {
    // Local runs without a corepack cache: pre-seed the prefix pnpm shim and
    // skip the best-effort pin activation (which would hit the network).
    write(path.join(prefix, 'bin', 'pnpm'), `#!/bin/sh\nexec "${path.resolve(args.pnpm)}" "$@"\n`, 0o755)
    env.DSH_PNPM_PIN = '0'
  }

  const common = ['--prefix', prefix, '--dsh-home', dshHome, '--bin-dir', binDir]
  const install = async (label, version) => run(label, [...common, '--write-rc', '--no-open'], {
    env: { ...env, DSH_RELEASE_TAG: `v${version}` },
  })
  const update = async (label, version) => run(label, ['--update', ...common], {
    env: { ...env, DSH_RELEASE_TAG: `v${version}` },
  })
  const uninstall = async (label, purge) => run(label, ['--uninstall', ...(purge ? ['--purge'] : []), ...common], {
    env,
    input: purge ? 'purge\n' : '',
  })
  const assertHealthy = async label => {
    const code = await httpHealth(webPort)
    const pids = servicePids(stateDir)
    if (pids.length === 0) throw new Error(`${label}: no running service process`)
    console.log(`unix-smoke: ${label}: HTTP ${String(code)}, service pid ${pids.join(',')}`)
  }
  const assertServiceStopped = label => {
    const pids = servicePids(stateDir)
    if (pids.length > 0) throw new Error(`${label}: service still running (pid ${pids.join(',')})`)
  }

  /** Run the installer expecting failure; `killWhen` SIGKILLs its whole process group. */
  const runBroken = (label, command, argv, options = {}) => new Promise((resolve, reject) => {
    const child = spawn(command, argv, { env: options.env ?? env, stdio: ['ignore', 'pipe', 'pipe'], detached: true })
    let output = ''
    child.stdout.on('data', chunk => { output += chunk })
    child.stderr.on('data', chunk => { output += chunk })
    let killed = false
    const killGroup = () => { try { process.kill(-child.pid, 'SIGKILL') } catch { /* gone */ } }
    const poll = options.killWhen === undefined ? undefined : setInterval(() => {
      if (!killed && options.killWhen()) { killed = true; killGroup() }
    }, 20)
    const timer = setTimeout(() => { killGroup(); reject(new Error(`${label}: timed out\n${tail(output)}`)) }, 600_000)
    child.on('close', code => {
      clearTimeout(timer)
      clearInterval(poll)
      if (options.killWhen !== undefined && !killed) reject(new Error(`${label}: finished before it could be killed\n${tail(output)}`))
      else if (code === 0) reject(new Error(`${label}: unexpectedly succeeded\n${tail(output)}`))
      else resolve(output)
    })
  })
  const assertPreviousStillRuns = async label => {
    const current = fs.readlinkSync(path.join(prefix, 'harness', 'current'))
    if (current !== previousVersion) throw new Error(`${label}: current points at ${current}, expected ${previousVersion}`)
    await assertHealthy(`${label}: old version still runs`)
  }
  const brokenUpdates = async () => {
    const updateArgs = [installSh, '--update', ...common]
    const tagged = { ...env, DSH_RELEASE_TAG: `v${candidateVersion}` }
    await runBroken('update without network', 'bash', updateArgs, {
      env: { ...tagged, DSH_GITHUB_URL: `http://127.0.0.1:${String(await freePort())}` },
    })
    await assertPreviousStillRuns('update without network')

    const sumRoute = `/releases/download/v${candidateVersion}/${assetName(candidateVersion)}.sha256`
    const goodSum = routes.get(sumRoute)
    const badSum = path.join(assets, 'bad.sha256')
    write(badSum, `${'0'.repeat(64)}  ${assetName(candidateVersion)}\n`)
    routes.set(sumRoute, badSum)
    const mismatch = await runBroken('update with a bad checksum', 'bash', updateArgs, { env: tagged })
    routes.set(sumRoute, goodSum)
    if (!/checksum/iu.test(mismatch)) throw new Error(`bad checksum was not reported:\n${tail(mismatch)}`)
    await assertPreviousStillRuns('update with a bad checksum')

    const harness = path.join(prefix, 'harness')
    await runBroken('update killed while unpacking', 'bash', updateArgs, {
      env: tagged,
      killWhen: () => fs.readdirSync(harness).some(name => name.startsWith('.staging-') && fs.readdirSync(path.join(harness, name)).length > 0),
    })
    await assertPreviousStillRuns('update killed while unpacking')

    // Full disk: a small private disk as the prefix of a separate new install.
    const probe = spawnSync('unshare', ['-rm', 'true'], { stdio: 'ignore' })
    if (probe.status !== 0) { console.log('unix-smoke: full disk skipped (no private mounts on this system)'); return }
    const small = path.join(work, 'small-disk')
    const smallHome = path.join(work, 'small-home')
    fs.mkdirSync(small, { recursive: true })
    const script = 'mount -t tmpfs -o size=400m,mode=777 tmpfs "$1" && shift && exec unshare -U --map-user="$1" --map-group="$2" bash "${@:3}"'
    const full = await runBroken('install on a full disk', 'unshare', ['-rm', 'bash', '-c', script, 'small',
      small, String(process.getuid()), String(process.getgid()),
      installSh, '--prefix', path.join(small, 'prefix'), '--dsh-home', smallHome, '--bin-dir', path.join(small, 'bin'), '--no-service', '--no-open'], { env: tagged })
    if (!/not enough disk space/u.test(full)) throw new Error(`a full disk was not named as the reason:\n${tail(full)}`)
    console.log(`unix-smoke: full disk refused: ${full.trim().split('\n').slice(-3).join(' | ').slice(0, 500)}`)
    await assertPreviousStillRuns('install on a full disk')
  }
  /** Install, run and purge in folders with spaces and non-ASCII letters. */
  const oddPaths = async () => {
    const root = path.join(work, 'späce dir ü')
    const args2 = ['--prefix', path.join(root, 'pre fix'), '--dsh-home', path.join(root, 'dsh home'), '--bin-dir', path.join(root, 'bin dir')]
    if (args.pnpm) write(path.join(root, 'pre fix', 'bin', 'pnpm'), `#!/bin/sh\nexec "${path.resolve(args.pnpm)}" "$@"\n`, 0o755)
    await run('install in odd folders', [...args2, '--no-service', '--no-open'], { env: { ...env, DSH_RELEASE_TAG: `v${candidateVersion}` } })
    const version = spawnSync(path.join(root, 'bin dir', 'dsh'), ['--version'], { encoding: 'utf8', env: { ...env, DSH_HOME: path.join(root, 'dsh home') }, timeout: 120_000 })
    if (version.status !== 0) throw new Error(`dsh --version failed in odd folders: ${version.stdout}${version.stderr}`)
    await run('purge in odd folders', ['--uninstall', '--purge', ...args2], { env, input: 'purge\n' })
    for (const name of ['pre fix', 'dsh home', 'bin dir']) {
      if (fs.existsSync(path.join(root, name))) throw new Error(`purge left ${path.join(root, name)}`)
    }
    console.log('unix-smoke: install, run and purge work in folders with spaces and special letters')
  }

  try {
    console.log(`unix-smoke: work=${work} previous=${previousVersion} candidate=${candidateVersion} webPort=${String(webPort)}`)
    await install('install previous', previousVersion)
    await assertHealthy('install previous')

    await brokenUpdates()

    await update('update to candidate', candidateVersion)
    await assertHealthy('update to candidate')
    const leftovers = fs.readdirSync(path.join(prefix, 'harness')).filter(name => name.startsWith('.staging-'))
    if (leftovers.length > 0) throw new Error(`update left staging folders behind: ${leftovers.join(', ')}`)
    const current = fs.readlinkSync(path.join(prefix, 'harness', 'current'))
    if (current !== candidateVersion) throw new Error(`update: current points at ${current}, expected ${candidateVersion}`)

    await uninstall('uninstall keep-data', false)
    assertServiceStopped('uninstall keep-data')
    if (fs.existsSync(path.join(prefix, 'harness'))) throw new Error('uninstall keep-data: prefix/harness still exists')
    const settingsKept = fs.existsSync(path.join(dshHome, 'settings.yaml'))
      || fs.existsSync(path.join(dshHome, 'settings.yaml.imported'))
    if (!settingsKept) throw new Error('uninstall keep-data: DSH_HOME settings were removed')
    if (!fs.existsSync(path.join(home, 'user-file.txt'))) throw new Error('uninstall keep-data: user file was removed')

    await install('reinstall after keep-data', candidateVersion)
    await assertHealthy('reinstall after keep-data')

    await uninstall('purge', true)
    assertServiceStopped('purge')
    if (fs.existsSync(prefix)) throw new Error('purge: prefix still exists')
    if (fs.existsSync(dshHome)) throw new Error('purge: DSH_HOME still exists')
    if (fs.existsSync(binDir)) throw new Error('purge: bin dir still exists')
    if (fs.existsSync(path.join(home, '.dsh-tui'))) throw new Error('purge: ~/.dsh-tui still exists')
    const after = snapshot(home)
    const expected = { ...before }
    // The installer may leave pre-existing directories; compare files/links.
    // GitHub's own gh tool writes its device id when anything runs it; not ours.
    const filesOf = snap => Object.fromEntries(Object.entries(snap)
      .filter(([name, v]) => v !== 'dir' && name !== path.join('.local', 'state', 'gh', 'device-id')))
    const beforeFiles = filesOf(expected)
    const afterFiles = filesOf(after)
    if (JSON.stringify(afterFiles) !== JSON.stringify(beforeFiles)) {
      throw new Error('purge left harness files behind:\n'
        + `before=${JSON.stringify(beforeFiles, null, 2)}\n`
        + `after=${JSON.stringify(afterFiles, null, 2)}`)
    }

    await oddPaths()

    await install('reinstall after purge', candidateVersion)
    await assertHealthy('reinstall after purge')
    console.log('unix-smoke: PASS')
  } finally {
    stopAllServices(stateDir)
    server.close()
    if (!args.keep) {
      // A stopping server may still write; cleanup must never hide the real result.
      try { fs.rmSync(work, { recursive: true, force: true, maxRetries: 20, retryDelay: 500 }) }
      catch (error) { console.log(`unix-smoke: could not clean ${work}: ${error.message}`) }
    }
    else console.log(`unix-smoke: kept ${work}`)
  }
}

main().catch(error => {
  console.error(`unix-smoke: FAIL: ${error instanceof Error ? error.message : String(error)}`)
  process.exit(1)
})
