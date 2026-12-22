/** `dsh doctor` reports a broken cordis.patch.yml as a config error. */
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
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
