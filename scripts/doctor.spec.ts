/** `dsh doctor` reports a broken cordis.patch.yml as a config error. */
import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'

const roots: string[] = []
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })

it('parses cordis.patch.yml (including !!js tags) and flags invalid YAML', () => {
  const root = mkdtempSync(join(tmpdir(), 'doctor-yaml-'))
  roots.push(root)
  mkdirSync(join(root, 'profiles', 'web'), { recursive: true })
  const patch = join(root, 'profiles', 'web', 'cordis.patch.yml')
  writeFileSync(patch, '- id: x\n  config:\n    disabled: !!js process.platform === \'win32\'\n')
  const doctor = join(import.meta.dirname, 'doctor.mjs')
  let result = spawnSync(process.execPath, [doctor, '--json'], {
    env: { ...process.env, DSH_HOME: root, DSH_PORT: '9' }, encoding: 'utf8', timeout: 60_000,
  })
  let report = JSON.parse(result.stdout) as { checks: { label: string; status: string; detail?: string }[] }
  const good = report.checks.filter(check => check.label === 'cordis.patch.yml')
  expect(good.some(check => check.status === 'ok')).toBe(true)

  writeFileSync(patch, 'a: [unterminated\n')
  result = spawnSync(process.execPath, [doctor, '--json'], {
    env: { ...process.env, DSH_HOME: root, DSH_PORT: '9' }, encoding: 'utf8', timeout: 60_000,
  })
  report = JSON.parse(result.stdout) as { checks: { label: string; status: string; detail?: string }[] }
  const bad = report.checks.find(check => check.label === 'cordis.patch.yml' && check.status === 'error')
  expect(bad?.detail).toContain('not valid YAML')
})

it('reports when started through a linked install directory', () => {
  const root = mkdtempSync(join(tmpdir(), 'doctor-link-'))
  roots.push(root)
  const linked = join(root, 'current')
  // A junction needs no elevated rights on Windows; other platforms ignore the type.
  symlinkSync(import.meta.dirname, linked, 'junction')
  const result = spawnSync(process.execPath, [join(linked, 'doctor.mjs'), '--json'], {
    env: { ...process.env, DSH_HOME: root, DSH_PORT: '9' }, encoding: 'utf8', timeout: 60_000,
  })
  expect(result.stdout).not.toBe('')
  const report = JSON.parse(result.stdout) as { checks: unknown[] }
  expect(report.checks.length).toBeGreaterThan(0)
})

it('does not warn about deliberately uninstalled worker packages in the fingerprint map', () => {
  const root = mkdtempSync(join(tmpdir(), 'doctor-bundles-'))
  roots.push(root)
  const profile = join(root, 'profiles', 'web')
  mkdirSync(join(profile, 'packages', 'enpoi-capabilities', 'lib'), { recursive: true })
  writeFileSync(join(profile, 'cordis.patch.yml'), '[]\n')
  const bundle = join(profile, 'packages', 'enpoi-capabilities', 'lib', 'index.js')
  writeFileSync(bundle, 'export const ok = true\n')
  const outputSha = createHash('sha256').update('export const ok = true\n').digest('hex')
  const entry = { sourceInputs: 'a'.repeat(64), outputSha, buildFlags: 'b'.repeat(64) }
  writeFileSync(join(profile, '.bundle-fingerprints.json'), JSON.stringify({
    version: 1,
    packages: {
      'enpoi-capabilities': entry,
      'enpoi-jarvis-worker': entry,
      'enpoi-job-guard': entry,
      'enpoi-worker-credentials': entry,
    },
  }, null, 2))
  const doctor = join(import.meta.dirname, 'doctor.mjs')
  const result = spawnSync(process.execPath, [doctor, '--json'], {
    env: { ...process.env, DSH_HOME: root, DSH_PORT: '9' }, encoding: 'utf8', timeout: 60_000,
  })
  const report = JSON.parse(result.stdout) as { checks: { label: string; status: string; detail?: string }[] }
  const bundles = report.checks.find(check => check.label === 'profile plugin bundles')
  expect(bundles?.status).toBe('ok')
})

it.skipIf(process.platform !== 'linux')('reports a missing or stale attach record while the service runs', async () => {
  const root = mkdtempSync(join(tmpdir(), 'doctor-attach-'))
  roots.push(root)
  const bin = mkdtempSync(join(tmpdir(), 'doctor-bin-'))
  roots.push(bin)
  const serverScript = `
import { createServer } from 'node:http'
const server = createServer((_request, response) => { response.writeHead(303); response.end() })
server.listen(0, '127.0.0.1', () => { process.stdout.write(String(server.address().port) + '\\n') })
setInterval(() => {}, 1000)
`
  const server = spawn(process.execPath, ['-e', serverScript, 'apps/cli/lib/bin.js'], { stdio: ['ignore', 'pipe', 'ignore'] })
  let stdout = ''
  server.stdout.on('data', (chunk) => { stdout += String(chunk) })
  try {
    const deadline = Date.now() + 10_000
    while (stdout.trim() === '' && Date.now() < deadline) await new Promise((resolve) => { setTimeout(resolve, 25) })
    const port = Number(stdout.trim())
    if (!Number.isInteger(port) || port <= 0) throw new Error(`fake harness server did not start (${stdout})`)
    const systemctl = join(bin, 'systemctl')
    writeFileSync(systemctl, [
      '#!/bin/sh',
      'echo "ActiveState=active"',
      'echo "SubState=running"',
      `echo "MainPID=${String(server.pid)}"`,
      'echo "MemoryCurrent=1024"',
      'echo "ActiveEnterTimestamp=$(date -u +%Y-%m-%dT%H:%M:%SZ)"',
      'echo "NRestarts=0"',
      'echo "ExecMainStatus=0"',
    ].join('\n') + '\n')
    chmodSync(systemctl, 0o755)
    const env = { ...process.env, DSH_HOME: root, DSH_PORT: '9', PATH: `${bin}:${process.env.PATH ?? ''}` }
    const doctor = join(import.meta.dirname, 'doctor.mjs')
    const runDoctor = (): { checks: { label: string; status: string; detail?: string }[] } => {
      const result = spawnSync(process.execPath, [doctor, '--json'], { env, encoding: 'utf8', timeout: 60_000 })
      return JSON.parse(result.stdout) as { checks: { label: string; status: string; detail?: string }[] }
    }
    const missing = runDoctor().checks.find(check => check.label === 'attach state')
    expect(missing?.status).toBe('warn')
    expect(missing?.detail).toContain('missing')

    mkdirSync(join(root, 'state'), { recursive: true })
    const statePath = join(root, 'state', 'web-url.json')
    writeFileSync(statePath, JSON.stringify({ url: `http://127.0.0.1:${String(port)}/?token=t`, host: '127.0.0.1', port, pid: 999999, startedAt: 'x' }))
    const stale = runDoctor().checks.find(check => check.label === 'attach state')
    expect(stale?.status).toBe('warn')
    expect(stale?.detail).toContain('stale')

    // Another live program (not a Harness) or a non-answering record is stale too.
    writeFileSync(statePath, JSON.stringify({ url: 'http://127.0.0.1:9/?token=t', host: '127.0.0.1', port: 9, pid: process.pid, startedAt: 'x' }))
    const nonHarness = runDoctor().checks.find(check => check.label === 'attach state')
    expect(nonHarness?.status).toBe('warn')
    expect(nonHarness?.detail).toContain('stale')

    writeFileSync(statePath, JSON.stringify({ url: `http://127.0.0.1:${String(port)}/?token=t`, host: '127.0.0.1', port, pid: server.pid, startedAt: 'x' }))
    const live = runDoctor().checks.find(check => check.label === 'attach state')
    expect(live?.status).toBe('ok')
    expect(live?.detail).toContain(`pid ${String(server.pid)}`)
  } finally {
    server.kill('SIGKILL')
  }
})

it.skipIf(process.platform !== 'linux')('waits for the running service to restore the record and trusts a self-signed HTTPS listener', async () => {
  const root = mkdtempSync(join(tmpdir(), 'doctor-recheck-'))
  roots.push(root)
  const bin = mkdtempSync(join(tmpdir(), 'doctor-bin2-'))
  roots.push(bin)
  const certPath = join(import.meta.dirname, '..', 'packages', 'api', 'peer', 'tests', 'fixtures', 'tls', 'cert.pem')
  const keyPath = join(import.meta.dirname, '..', 'packages', 'api', 'peer', 'tests', 'fixtures', 'tls', 'key.pem')
  const serverScript = `
import { createServer } from 'node:https'
import { readFileSync } from 'node:fs'
const server = createServer({ cert: readFileSync(${JSON.stringify(certPath)}), key: readFileSync(${JSON.stringify(keyPath)}) }, (_request, response) => { response.writeHead(303); response.end() })
server.listen(0, '127.0.0.1', () => { process.stdout.write(String(server.address().port) + '\\n') })
setInterval(() => {}, 1000)
`
  const server = spawn(process.execPath, ['-e', serverScript, 'apps/cli/lib/bin.js'], { stdio: ['ignore', 'pipe', 'ignore'] })
  let stdout = ''
  server.stdout.on('data', (chunk) => { stdout += String(chunk) })
  try {
    const deadline = Date.now() + 10_000
    while (stdout.trim() === '' && Date.now() < deadline) await new Promise((resolve) => { setTimeout(resolve, 25) })
    const port = Number(stdout.trim())
    if (!Number.isInteger(port) || port <= 0) throw new Error(`fake HTTPS harness did not start (${stdout})`)
    const systemctl = join(bin, 'systemctl')
    writeFileSync(systemctl, [
      '#!/bin/sh',
      'echo "ActiveState=active"',
      'echo "SubState=running"',
      `echo "MainPID=${String(server.pid)}"`,
      'echo "MemoryCurrent=1024"',
      'echo "ActiveEnterTimestamp=$(date -u +%Y-%m-%dT%H:%M:%SZ)"',
      'echo "NRestarts=0"',
      'echo "ExecMainStatus=0"',
    ].join('\n') + '\n')
    chmodSync(systemctl, 0o755)
    const env = { ...process.env, DSH_HOME: root, DSH_PORT: '9', PATH: `${bin}:${process.env.PATH ?? ''}` }
    const doctor = join(import.meta.dirname, 'doctor.mjs')
    const runDoctor = (): { label: string; status: string; detail?: string }[] => {
      const result = spawnSync(process.execPath, [doctor, '--json'], { env, encoding: 'utf8', timeout: 60_000 })
      const parsed = JSON.parse(result.stdout) as { checks: { label: string; status: string; detail?: string }[] }
      return parsed.checks
    }
    mkdirSync(join(root, 'state'), { recursive: true })
    const statePath = join(root, 'state', 'web-url.json')
    const liveRecord = JSON.stringify({ url: `https://127.0.0.1:${String(port)}/?token=t`, host: '127.0.0.1', port, pid: server.pid, startedAt: 'x' })
    // Missing record restored by the running server during the doctor's wait.
    const restore = (delayMs: number): void => {
      spawn(process.execPath, ['-e', 'setTimeout(() => require("node:fs").writeFileSync(process.argv[1], process.argv[2]), Number(process.argv[3]))', statePath, liveRecord, String(delayMs)], { stdio: 'ignore' })
    }
    restore(600)
    const recovered = runDoctor().find(check => check.label === 'attach state')
    expect(recovered?.status).toBe('ok')

    // Stale dead-pid record replaced by the running server during the wait.
    writeFileSync(statePath, JSON.stringify({ url: 'http://127.0.0.1:9/?token=dead', host: '127.0.0.1', port: 9, pid: 999999, startedAt: 'x' }))
    restore(600)
    const restored = runDoctor().find(check => check.label === 'attach state')
    expect(restored?.status).toBe('ok')

    // Self-signed HTTPS listener counts as answering.
    writeFileSync(statePath, liveRecord)
    const httpsCheck = runDoctor().find(check => check.label === 'attach state')
    expect(httpsCheck?.status).toBe('ok')
    expect(httpsCheck?.detail).toContain(`pid ${String(server.pid)}`)
  } finally {
    server.kill('SIGKILL')
  }
})
