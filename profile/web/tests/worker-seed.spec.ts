/**
 * Seed safety: the worker snapshot must not copy operator node_modules or
 * secrets, must be atomic and reversible, and must reject overlapping or
 * symlink-aliased source/destination paths before writing.
 */

import { spawnSync } from 'node:child_process'
import { copyFileSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'

const REPO_ROOT = fileURLToPath(new URL('../../..', import.meta.url))
const PROFILE_ROOT = join(REPO_ROOT, 'profile', 'web')
const SCRIPT = join(PROFILE_ROOT, 'scripts', 'seed-worker-profile.mjs')
const roots: string[] = []

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function tempRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'dsh-w1-seed-'))
  roots.push(root)
  return root
}

function seed(home: string, extra: string[] = [], source = PROFILE_ROOT, release = PROFILE_ROOT) {
  return spawnSync(process.execPath, [
    SCRIPT, '--home', home, '--source', source, '--release-profile', release, '--name', 'worker', ...extra,
  ], { encoding: 'utf8' })
}

function dirSize(path: string): number {
  let total = 0
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const child = join(dir, entry.name)
      const stat = lstatSync(child)
      if (stat.isSymbolicLink()) continue
      if (stat.isDirectory()) { walk(child); continue }
      total += stat.size
    }
  }
  walk(path)
  return total
}

function expectOnlyLinks(nodeModules: string): void {
  for (const entry of readdirSync(nodeModules, { withFileTypes: true })) {
    const path = join(nodeModules, entry.name)
    const stat = lstatSync(path)
    if (stat.isSymbolicLink()) continue
    if (entry.name.startsWith('@')) {
      for (const scoped of readdirSync(path, { withFileTypes: true })) {
        expect(lstatSync(join(path, scoped.name)).isSymbolicLink(), `non-link ${join(path, scoped.name)}`).toBe(true)
      }
      continue
    }
    throw new Error(`real dependency entry was copied: ${path}`)
  }
}

describe('worker seed safety', () => {
  it('creates a small link-farm profile with no secrets or operator node_modules', () => {
    const root = tempRoot()
    const home = join(root, 'dsh')
    const result = seed(home)
    expect(result.status, result.stderr).toBe(0)
    const target = join(home, 'profiles', 'worker')
    expect(existsSync(join(target, 'package.json'))).toBe(true)
    expect(existsSync(join(target, 'node_modules'))).toBe(true)
    expectOnlyLinks(join(target, 'node_modules'))
    expect(dirSize(target)).toBeLessThan(40 * 1024 * 1024)
    for (const forbidden of ['auth.json', '.credentials.yaml', 'settings.yaml', '.env', '.env.local']) {
      expect(existsSync(join(target, forbidden))).toBe(false)
    }
    const manifest = JSON.parse(readFileSync(join(target, 'package.json'), 'utf8')) as { dsh: { profile: { bundles: string[] } } }
    expect(manifest.dsh.profile.bundles.at(-1)).toBe('dsh-enpoi-worker-app')
    const marker = JSON.parse(readFileSync(join(home, 'worker-source.json'), 'utf8')) as { links: Array<{ link: string; target: string }> }
    expect(marker.links.length).toBeGreaterThan(100)
    expect(marker.links.every(row => row.target.startsWith(PROFILE_ROOT) || row.target.startsWith(REPO_ROOT) || row.target.startsWith(join(target, 'packages')))).toBe(true)
  })

  it('refuses an existing profile without --refresh and preserves it', () => {
    const root = tempRoot()
    const home = join(root, 'dsh')
    expect(seed(home).status).toBe(0)
    const patch = join(home, 'profiles', 'worker', 'cordis.patch.yml')
    const before = readFileSync(patch, 'utf8')
    const refused = seed(home)
    expect(refused.status).not.toBe(0)
    expect(refused.stderr).toContain('already exists')
    expect(readFileSync(patch, 'utf8')).toBe(before)
    const refreshed = seed(home, ['--refresh'])
    expect(refreshed.status, refreshed.stderr).toBe(0)
    expect(readdirSync(join(home, 'profiles')).some(entry => entry.startsWith('.worker.previous-'))).toBe(false)
  })

  it('rejects overlapping and symlink-aliased source/home paths before writing', () => {
    const root = tempRoot()
    const inside = seed(join(PROFILE_ROOT, 'worker-inside'))
    expect(inside.status).not.toBe(0)
    expect(inside.stderr).toContain('disjoint')

    const alias = join(root, 'source-alias')
    symlinkSync(PROFILE_ROOT, alias, 'dir')
    const aliased = seed(alias)
    expect(aliased.status).not.toBe(0)
    expect(aliased.stderr).toMatch(/disjoint|symlink/)
  })

  it('refuses to delete a leftover previous generation', () => {
    const root = tempRoot()
    const home = join(root, 'dsh')
    mkdirSync(join(home, 'profiles', '.worker.previous-stale'), { recursive: true })
    const result = seed(home)
    expect(result.status).not.toBe(0)
    expect(result.stderr).toContain('leftover')
    expect(existsSync(join(home, 'profiles', '.worker.previous-stale'))).toBe(true)
  })


  it('carries only the operator permission policy from the source home settings', { timeout: 20_000 }, () => {
    const root = tempRoot()
    const operatorHome = join(root, 'operator')
    const operatorProfile = join(operatorHome, 'profiles', 'web')
    cpSync(PROFILE_ROOT, operatorProfile, {
      recursive: true,
      dereference: false,
      filter: (path) => !path.includes('/node_modules'),
    })
    writeFileSync(join(operatorHome, 'settings.yaml'), [
      'ui-theme:',
      '  preference: dark',
      'llm-pi-ai:',
      '  apiKey: SUPER_SECRET_SHOULD_NOT_COPY',
      'enpoi-orchestration:',
      '  parameters:',
      '    verifyGate: off',
      '  permissions:',
      '    tools:',
      '      bash: ask',
      '      write: deny',
      '  seatToolDeny:',
      '    creator: [bash]',
      'another-plugin:',
      '  secret: NOPE',
    ].join('\n'))
    const home = join(root, 'dsh')
    const result = seed(home, [], operatorProfile, PROFILE_ROOT)
    expect(result.status, result.stderr).toBe(0)
    const policy = readFileSync(join(home, 'settings.yaml'), 'utf8')
    expect(policy).toContain('enpoi-orchestration:')
    expect(policy).toContain('permissions:')
    expect(policy).toContain('bash: ask')
    expect(policy).toContain('write: deny')
    expect(policy).not.toContain('SUPER_SECRET_SHOULD_NOT_COPY')
    expect(policy).not.toContain('seatToolDeny')
    expect(policy).not.toContain('another-plugin')
    expect(policy).not.toContain('ui-theme')
    const marker = JSON.parse(readFileSync(join(home, 'worker-source.json'), 'utf8')) as { permissionPolicySource: string | null }
    expect(marker.permissionPolicySource).toBe(join(operatorHome, 'settings.yaml'))
  })

  it('seeds from an installed release without node_modules and skips stale live links', { timeout: 20_000 }, () => {
    const root = tempRoot()
    const operator = join(root, 'operator-profile')
    cpSync(PROFILE_ROOT, operator, {
      recursive: true,
      dereference: false,
      filter: (path) => !path.includes('/node_modules'),
    })
    mkdirSync(join(operator, 'node_modules'))
    symlinkSync(join(root, 'missing-target'), join(operator, 'node_modules', 'broken-stale'))
    symlinkSync(join(REPO_ROOT, 'node_modules', '@deepseek-ai'), join(operator, 'node_modules', '@deepseek-ai'), 'dir')

    // An installed release profile ships no node_modules; the seed must find a
    // module tree (here the live one) instead of failing.
    const release = join(root, 'installed-release')
    mkdirSync(release)
    copyFileSync(join(PROFILE_ROOT, 'package.json'), join(release, 'package.json'))
    copyFileSync(join(PROFILE_ROOT, 'cordis.patch.yml'), join(release, 'cordis.patch.yml'))

    const home = join(root, 'dsh')
    const result = seed(home, ['--modules-from', join(operator, 'node_modules')], operator, release)
    expect(result.status, result.stderr).toBe(0)
    const marker = JSON.parse(readFileSync(join(home, 'worker-source.json'), 'utf8')) as {
      modulesSource: string, links: Array<{ target: string }>, skippedLinks: string[]
    }
    expect(marker.modulesSource).toBe(realpathSync(join(operator, 'node_modules')))
    expect(marker.skippedLinks.some(link => link.endsWith('broken-stale'))).toBe(true)
    expect(marker.links.length).toBeGreaterThan(0)
    expect(marker.links.every(row => !row.target.includes('missing-target'))).toBe(true)
  })

  it('links dependencies from the release profile, not from a different operator source', { timeout: 20_000 }, () => {
    const root = tempRoot()
    const operator = join(root, 'operator-profile')
    cpSync(PROFILE_ROOT, operator, {
      recursive: true,
      dereference: false,
      filter: (path) => !path.includes('/node_modules'),
    })
    // Add an operator-only package file that must not become a dependency link.
    writeFileSync(join(operator, 'operator-only.txt'), 'operator state\n')
    const home = join(root, 'dsh')
    const result = seed(home, [], operator, PROFILE_ROOT)
    expect(result.status, result.stderr).toBe(0)
    const marker = JSON.parse(readFileSync(join(home, 'worker-source.json'), 'utf8')) as { links: Array<{ link: string; target: string }> }
    expect(marker.links.every(row => !row.target.startsWith(operator + '/'))).toBe(true)
    expect(marker.links.every(row => row.target.startsWith(join(home, 'profiles', 'worker', 'packages')) || row.target.startsWith(PROFILE_ROOT) || row.target.startsWith(REPO_ROOT))).toBe(true)
    expect(existsSync(join(home, 'profiles', 'worker', 'operator-only.txt'))).toBe(false)
  })
})
