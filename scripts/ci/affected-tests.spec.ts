import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { selectAffectedTests } from './affected-tests.mjs'

const roots: string[] = []
afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true })
})

function write(root: string, path: string, body = ''): void {
  const full = join(root, path)
  mkdirSync(join(full, '..'), { recursive: true })
  writeFileSync(full, body)
}

function fixture(): string {
  const root = mkdtempSync(join(tmpdir(), 'affected-tests-'))
  roots.push(root)
  write(root, 'package.json', JSON.stringify({ name: 'root', private: true }))
  write(root, 'pnpm-lock.yaml', 'lockfileVersion: 9\n')
  write(root, 'packages/group/a/package.json', JSON.stringify({ name: '@x/a', version: '1.0.0' }))
  write(root, 'packages/group/a/src/index.ts', 'export const a = 1\n')
  write(root, 'packages/group/a/tests/a.spec.ts', '')
  write(root, 'packages/group/b/package.json', JSON.stringify({ name: '@x/b', version: '1.0.0', dependencies: { '@x/a': 'workspace:*' } }))
  write(root, 'packages/group/b/src/index.ts', 'export const b = 2\n')
  write(root, 'packages/group/b/tests/b.spec.ts', '')
  write(root, 'packages/group/c/package.json', JSON.stringify({ name: '@x/c', version: '1.0.0' }))
  write(root, 'packages/group/c/src/index.ts', 'export const c = 3\n')
  write(root, 'packages/group/c/tests/c.spec.ts', '')
  write(root, 'packages/core/x/package.json', JSON.stringify({ name: '@x/core', version: '1.0.0' }))
  write(root, 'packages/core/x/src/index.ts', 'export const core = 4\n')
  write(root, 'packages/core/x/tests/core.spec.ts', '')
  write(root, 'apps/app/package.json', JSON.stringify({ name: '@x/app', version: '1.0.0', dependencies: { '@x/b': 'workspace:*' } }))
  write(root, 'apps/app/tests/app.spec.ts', '')
  write(root, 'scripts/foo.ts', 'export const foo = 1\n')
  write(root, 'scripts/foo.spec.ts', '')
  write(root, 'scripts/other.ts', 'export const other = 1\n')
  write(root, 'scripts/usb/manifest.mjs', 'export const manifest = 1\n')
  write(root, 'scripts/usb/manifest.spec.ts', '')
  write(root, 'docs/readme.md', '# docs\n')
  return root
}

describe('affected test selection', () => {
  it('selects a package and its transitive dependents', () => {
    const root = fixture()
    const selection = selectAffectedTests(root, ['packages/group/a/src/index.ts'])
    expect(selection.mode).toBe('affected')
    expect(selection.files).toEqual([
      'apps/app/tests/app.spec.ts',
      'packages/group/a/tests/a.spec.ts',
      'packages/group/b/tests/b.spec.ts',
    ])
    expect(selection.filters).toEqual(['apps/app', 'packages/group/a', 'packages/group/b'])
  })

  it('leaves unrelated packages out', () => {
    const root = fixture()
    const selection = selectAffectedTests(root, ['packages/group/c/src/index.ts'])
    expect(selection.mode).toBe('affected')
    expect(selection.files).toEqual(['packages/group/c/tests/c.spec.ts'])
  })

  it('falls back to the complete set for root configuration and the lockfile', () => {
    const root = fixture()
    for (const path of ['package.json', 'pnpm-lock.yaml', 'tsconfig.base.json', '.github/workflows/ci.yml', 'docs/readme.md']) {
      const selection = selectAffectedTests(root, [path])
      expect(selection.mode, path).toBe('all')
      expect(selection.files.length, path).toBeGreaterThan(1)
    }
  })

  it('falls back to the complete set for shared packages', () => {
    const root = fixture()
    const selection = selectAffectedTests(root, ['packages/core/x/src/index.ts'])
    expect(selection.mode).toBe('all')
  })

  it('falls back to the complete set for scripts and unknown paths', () => {
    const root = fixture()
    expect(selectAffectedTests(root, ['scripts/foo.ts']).mode).toBe('all')
    expect(selectAffectedTests(root, ['scripts/other.ts']).mode).toBe('all')
    expect(selectAffectedTests(root, ['mystery/file.txt']).mode).toBe('all')
  })

  it('selects a changed script spec directly', () => {
    const root = fixture()
    const selection = selectAffectedTests(root, ['scripts/foo.spec.ts'])
    expect(selection.mode).toBe('affected')
    expect(selection.files).toEqual(['scripts/foo.spec.ts'])
    expect(selection.filters).toEqual(['scripts/foo.spec.ts'])
  })

  it('maps the USB and lifecycle runners to their own specs', () => {
    const root = fixture()
    const selection = selectAffectedTests(root, ['scripts/usb/manifest.mjs'])
    expect(selection.mode).toBe('affected')
    expect(selection.files).toEqual(['scripts/usb/manifest.spec.ts'])
    expect(selection.filters).toEqual(['scripts/usb/manifest.spec.ts'])
  })

  it('falls back to the complete set when nothing changed', () => {
    const root = fixture()
    expect(selectAffectedTests(root, []).mode).toBe('all')
  })

  it('reads the diff from git and prints GitHub outputs', () => {
    const root = fixture()
    const git = (...args: string[]) => {
      const result = spawnSync('git', ['-C', root, ...args], { encoding: 'utf8' })
      expect(result.status, result.stderr).toBe(0)
      return result.stdout
    }
    git('init', '-q')
    git('config', 'user.email', 'test@example.com')
    git('config', 'user.name', 'Test')
    git('add', '.')
    git('commit', '-q', '-m', 'base')
    const base = git('rev-parse', 'HEAD').trim()
    write(root, 'packages/group/c/src/index.ts', 'export const c = 4\n')
    git('add', '.')
    git('commit', '-q', '-m', 'change c')
    const head = git('rev-parse', 'HEAD').trim()
    const script = join(import.meta.dirname, 'affected-tests.mjs')
    const result = spawnSync(process.execPath, [script, '--root', root, '--base', base, '--head', head, '--format', 'github'], { encoding: 'utf8' })
    expect(result.status, result.stderr).toBe(0)
    expect(result.stdout).toContain('mode=affected\n')
    expect(result.stdout).toContain('filters=packages/group/c\n')
    const all = spawnSync(process.execPath, [script, '--root', root, '--all', '--format', 'github'], { encoding: 'utf8' })
    expect(all.status, all.stderr).toBe(0)
    expect(all.stdout).toContain('mode=all\n')
    const missing = spawnSync(process.execPath, [script, '--root', root, '--base', 'does-not-exist', '--format', 'github'], { encoding: 'utf8' })
    expect(missing.status, missing.stderr).toBe(0)
    expect(missing.stdout).toContain('mode=all\n')
  })
})
