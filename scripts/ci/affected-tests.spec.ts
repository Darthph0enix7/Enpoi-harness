import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { changedFiles, parseImports, selectAffectedTests } from './affected-tests.mjs'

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
  write(root, 'packages/group/c/tests/undeclared.spec.ts', "import { a } from '@x/a'\n")
  write(root, 'packages/group/c/tests/uses-plugin.spec.ts', "import '../../../../profile/web/packages/enpoi-one/src/index.ts'\n")
  write(root, 'packages/core/x/package.json', JSON.stringify({ name: '@x/core', version: '1.0.0' }))
  write(root, 'packages/core/x/src/index.ts', 'export const core = 4\n')
  write(root, 'packages/core/x/tests/core.spec.ts', '')
  write(root, 'apps/app/package.json', JSON.stringify({ name: '@x/app', version: '1.0.0', dependencies: { '@x/b': 'workspace:*' } }))
  write(root, 'apps/app/tests/app.spec.ts', '')
  write(root, 'scripts/foo.ts', 'export const foo = 1\n')
  write(root, 'scripts/foo.spec.ts', '')
  write(root, 'scripts/repo-wide.spec.ts', "const root = resolve(import.meta.dirname, '..')\n")
  write(root, 'scripts/doc.spec.ts', '// reads docs/readme.md\n')
  write(root, 'scripts/workflow.spec.ts', '// reads .github/workflows/ci.yml\n')
  write(root, 'scripts/bundle.spec.ts', '// reads .bundle-fingerprints.json\n')
  write(root, 'scripts/usb/manifest.mjs', 'export const manifest = 1\n')
  write(root, 'scripts/usb/manifest.spec.ts', '')
  write(root, 'docs/readme.md', '# docs\n')
  write(root, '.github/workflows/ci.yml', 'name: CI\n')
  write(root, 'profile/web/packages/enpoi-one/package.json', JSON.stringify({ name: 'dsh-enpoi-one', version: '1.0.0' }))
  write(root, 'profile/web/packages/enpoi-one/src/index.ts', "import 'dsh-enpoi-two'\n")
  write(root, 'profile/web/packages/enpoi-one/lib/index.js', 'export const one = 1\n')
  write(root, 'profile/web/packages/enpoi-one/tests/one.spec.ts', '')
  write(root, 'profile/web/packages/enpoi-two/package.json', JSON.stringify({ name: 'dsh-enpoi-two', version: '1.0.0' }))
  write(root, 'profile/web/packages/enpoi-two/src/index.ts', 'export const two = 2\n')
  write(root, 'profile/web/packages/enpoi-two/lib/index.js', 'export const two = 2\n')
  write(root, 'profile/web/packages/enpoi-two/tests/two.spec.ts', '')
  write(root, 'profile/web/packages/enpoi-three/package.json', JSON.stringify({ name: 'dsh-enpoi-three', version: '1.0.0' }))
  write(root, 'profile/web/packages/enpoi-three/src/index.ts', "import { a } from '@x/a'\n")
  write(root, 'profile/web/packages/enpoi-three/tests/three.spec.ts', '')
  write(root, 'profile/web/packages/enpoi-four/package.json', JSON.stringify({ name: 'dsh-enpoi-four', version: '1.0.0' }))
  write(root, 'profile/web/packages/enpoi-four/src/index.ts', 'export const four = 4\n')
  write(root, 'profile/web/packages/enpoi-four/tests/four.spec.ts', '')
  write(root, 'profile/web/tests/profile.spec.ts', "import { c } from '@x/c'\n")
  write(root, 'profile/web/cordis.yml', 'plugins: []\n')
  write(root, 'profile/web/.bundle-fingerprints.json', '{}\n')
  write(root, 'profile/web/tests/bundle.spec.ts', '// loads lib/index.js\n')
  return root
}

function minimalFixture(): string {
  const root = mkdtempSync(join(tmpdir(), 'affected-tests-min-'))
  roots.push(root)
  write(root, 'package.json', JSON.stringify({ name: 'root', private: true }))
  write(root, 'profile/web/packages/enpoi-one/package.json', JSON.stringify({ name: 'dsh-enpoi-one', version: '1.0.0' }))
  write(root, 'profile/web/packages/enpoi-one/src/index.ts', 'export const one = 1\n')
  write(root, 'profile/web/packages/enpoi-one/tests/one.spec.ts', '')
  write(root, 'profile/web/packages/enpoi-two/package.json', JSON.stringify({ name: 'dsh-enpoi-two', version: '1.0.0' }))
  write(root, 'profile/web/packages/enpoi-two/src/index.ts', 'export const two = 2\n')
  write(root, 'profile/web/packages/enpoi-two/lib/index.js', 'export const two = 2\n')
  write(root, 'profile/web/packages/enpoi-two/tests/two.spec.ts', '')
  return root
}

describe('affected test selection', () => {
  it('selects a package, its transitive dependents, importing tests and repository-wide specs', () => {
    const root = fixture()
    const selection = selectAffectedTests(root, ['packages/group/a/src/index.ts'])
    expect(selection.root.mode).toBe('affected')
    expect(selection.root.files).toEqual([
      'apps/app/tests/app.spec.ts',
      'packages/group/a/tests/a.spec.ts',
      'packages/group/b/tests/b.spec.ts',
      'packages/group/c/tests/undeclared.spec.ts',
      'scripts/repo-wide.spec.ts',
    ])
    expect(selection.root.filters).toEqual([
      'apps/app',
      'packages/group/a',
      'packages/group/b',
      'packages/group/c/tests/undeclared.spec.ts',
      'scripts/repo-wide.spec.ts',
    ])
    expect(selection.profile.mode).toBe('affected')
    expect(selection.profile.files).toEqual(['profile/web/packages/enpoi-three/tests/three.spec.ts'])
    expect(selection.profile.filters).toEqual(['packages/enpoi-three'])
  })

  it('leaves unrelated packages out', () => {
    const root = fixture()
    const selection = selectAffectedTests(root, ['packages/group/c/src/index.ts'])
    expect(selection.root.mode).toBe('affected')
    expect(selection.root.files).toEqual([
      'packages/group/c/tests/c.spec.ts',
      'packages/group/c/tests/undeclared.spec.ts',
      'packages/group/c/tests/uses-plugin.spec.ts',
      'scripts/repo-wide.spec.ts',
    ])
    expect(selection.profile.mode).toBe('affected')
    expect(selection.profile.files).toEqual(['profile/web/tests/profile.spec.ts'])
  })

  it('follows profile plugin imports and selects root tests importing them', () => {
    const root = fixture()
    const selection = selectAffectedTests(root, ['profile/web/packages/enpoi-two/src/index.ts'])
    expect(selection.profile.mode).toBe('affected')
    expect(selection.profile.files).toEqual([
      'profile/web/packages/enpoi-one/tests/one.spec.ts',
      'profile/web/packages/enpoi-two/tests/two.spec.ts',
    ])
    expect(selection.root.mode).toBe('affected')
    expect(selection.root.files).toEqual([
      'packages/group/c/tests/uses-plugin.spec.ts',
      'scripts/repo-wide.spec.ts',
    ])
  })

  it('selects profile plugin tests when a workspace package they import changes', () => {
    const root = fixture()
    const selection = selectAffectedTests(root, ['packages/group/a/src/index.ts'])
    expect(selection.profile.files).toContain('profile/web/packages/enpoi-three/tests/three.spec.ts')
  })

  it('selects all profile tests for other profile/web files', () => {
    const root = fixture()
    const selection = selectAffectedTests(root, ['profile/web/cordis.yml'])
    expect(selection.profile.mode).toBe('all')
    expect(selection.profile.files.length).toBe(6)
    expect(selection.root.mode).toBe('affected')
    expect(selection.root.files).toEqual([
      'packages/group/c/tests/uses-plugin.spec.ts',
      'scripts/repo-wide.spec.ts',
    ])
  })

  it('narrows documentation and workflow changes to the specs that read them', () => {
    const root = fixture()
    const docs = selectAffectedTests(root, ['docs/readme.md'])
    expect(docs.root.mode).toBe('affected')
    expect(docs.root.files).toEqual(['scripts/doc.spec.ts', 'scripts/repo-wide.spec.ts'])
    expect(docs.profile.mode).toBe('none')
    const readme = selectAffectedTests(root, ['README.md'])
    expect(readme.root.files).toEqual(['scripts/doc.spec.ts', 'scripts/repo-wide.spec.ts'])
    const workflow = selectAffectedTests(root, ['.github/workflows/ci.yml'])
    expect(workflow.root.mode).toBe('affected')
    expect(workflow.root.files).toEqual(['scripts/repo-wide.spec.ts', 'scripts/workflow.spec.ts'])
    expect(workflow.profile.mode).toBe('none')
  })

  it('falls back to the complete set for root configuration, lockfile, shared packages and unknown paths', () => {
    const root = fixture()
    for (const path of ['package.json', 'pnpm-lock.yaml', 'tsconfig.base.json', 'packages/core/x/src/index.ts', 'mystery/file.txt']) {
      const selection = selectAffectedTests(root, [path])
      expect(selection.root.mode, path).toBe('all')
      expect(selection.profile.mode, path).toBe('all')
    }
  })

  it('falls back to the complete set for shared scripts and maps the USB runner to its own specs', () => {
    const root = fixture()
    const shared = selectAffectedTests(root, ['scripts/foo.ts'])
    expect(shared.root.mode).toBe('all')
    expect(shared.profile.mode).toBe('all')
    const usb = selectAffectedTests(root, ['scripts/usb/manifest.mjs'])
    expect(usb.root.mode).toBe('affected')
    expect(usb.root.files).toEqual(['scripts/repo-wide.spec.ts', 'scripts/usb/manifest.spec.ts'])
    expect(usb.profile.mode).toBe('none')
  })

  it('selects a changed script spec directly', () => {
    const root = fixture()
    const selection = selectAffectedTests(root, ['scripts/foo.spec.ts'])
    expect(selection.root.mode).toBe('affected')
    expect(selection.root.files).toEqual(['scripts/foo.spec.ts', 'scripts/repo-wide.spec.ts'])
  })

  it('uses an explicit none mode when a runner has no affected tests', () => {
    const root = minimalFixture()
    const selection = selectAffectedTests(root, ['profile/web/packages/enpoi-one/src/index.ts'])
    expect(selection.root.mode).toBe('none')
    expect(selection.root.files).toEqual([])
    expect(selection.profile.mode).toBe('affected')
    expect(selection.profile.files).toEqual(['profile/web/packages/enpoi-one/tests/one.spec.ts'])
  })

  it('falls back to the complete set when nothing changed', () => {
    const root = fixture()
    const selection = selectAffectedTests(root, [])
    expect(selection.root.mode).toBe('all')
    expect(selection.profile.mode).toBe('all')
  })

  it('parses static, side-effect, dynamic and require imports', () => {
    expect(parseImports("import a from 'a'\nimport 'b'\nexport * from 'c'\nconst d = await import('d')\nconst e = require('e')\n"))
      .toEqual(['a', 'b', 'c', 'd', 'e'])
  })

  it('resolves push diffs against the release merge base so earlier pushes stay covered', () => {
    const root = fixture()
    const git = (...args: string[]) => {
      const result = spawnSync('git', ['-C', root, ...args], { encoding: 'utf8' })
      expect(result.status, result.stderr).toBe(0)
      return result.stdout.trim()
    }
    git('init', '-q')
    git('config', 'user.email', 'test@example.com')
    git('config', 'user.name', 'Test')
    git('add', '.')
    git('commit', '-q', '-m', 'base')
    const base = git('rev-parse', 'HEAD')
    git('branch', 'stable')
    write(root, 'packages/group/c/src/index.ts', 'export const c = 4\n')
    git('add', '.')
    git('commit', '-q', '-m', 'change c')
    write(root, 'packages/group/b/src/index.ts', 'export const b = 5\n')
    git('add', '.')
    git('commit', '-q', '-m', 'change b')
    const head = git('rev-parse', 'HEAD')
    expect(changedFiles(root, { releaseBranch: 'stable', head })).toEqual([
      'packages/group/b/src/index.ts',
      'packages/group/c/src/index.ts',
    ])
    expect(changedFiles(root, { releaseBranch: 'missing', head })).toBeUndefined()
    expect(changedFiles(root, { base, head })).toEqual([
      'packages/group/b/src/index.ts',
      'packages/group/c/src/index.ts',
    ])
    expect(changedFiles(root, { base: 'does-not-exist', head })).toBeUndefined()
  })

  it('treats bundle fingerprints and plugin lib output as generated companions', () => {
    const root = fixture()
    const pluginCommit = [
      'profile/web/.bundle-fingerprints.json',
      'profile/web/packages/enpoi-one/lib/index.js',
      'profile/web/packages/enpoi-two/lib/index.js',
      'profile/web/packages/enpoi-two/src/index.ts',
      'profile/web/packages/enpoi-two/tests/two.spec.ts',
    ]
    const selection = selectAffectedTests(root, pluginCommit)
    expect(selection.profile.mode).toBe('affected')
    expect(selection.profile.files).toEqual([
      'profile/web/packages/enpoi-one/tests/one.spec.ts',
      'profile/web/packages/enpoi-two/tests/two.spec.ts',
      'profile/web/tests/bundle.spec.ts',
    ])
    expect(selection.root.files).toContain('scripts/bundle.spec.ts')
    expect(selection.root.files).toContain('scripts/repo-wide.spec.ts')
    const fingerprintOnly = selectAffectedTests(root, ['profile/web/.bundle-fingerprints.json'])
    expect(fingerprintOnly.root.mode).toBe('all')
    expect(fingerprintOnly.profile.mode).toBe('all')
    const libOnly = selectAffectedTests(root, ['profile/web/packages/enpoi-one/lib/index.js'])
    expect(libOnly.root.mode).toBe('all')
    expect(libOnly.profile.mode).toBe('all')
    const unrelatedLib = selectAffectedTests(root, [
      'profile/web/packages/enpoi-two/src/index.ts',
      'profile/web/packages/enpoi-four/lib/index.js',
    ])
    expect(unrelatedLib.root.mode).toBe('all')
    expect(unrelatedLib.profile.mode).toBe('all')
    const dependentLib = selectAffectedTests(root, [
      'profile/web/packages/enpoi-two/src/index.ts',
      'profile/web/packages/enpoi-one/lib/index.js',
    ])
    expect(dependentLib.profile.mode).toBe('affected')
    expect(dependentLib.profile.files).toContain('profile/web/packages/enpoi-one/tests/one.spec.ts')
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
    expect(result.stdout).toContain('root_mode=affected\n')
    expect(result.stdout).toContain('root_filters=["packages/group/c","scripts/repo-wide.spec.ts"]\n')
    expect(result.stdout).toContain('profile_mode=affected\n')
    expect(result.stdout).toContain('profile_filters=["tests/profile.spec.ts"]\n')
    const all = spawnSync(process.execPath, [script, '--root', root, '--all', '--format', 'github'], { encoding: 'utf8' })
    expect(all.status, all.stderr).toBe(0)
    expect(all.stdout).toContain('root_mode=all\n')
    expect(all.stdout).toContain('profile_mode=all\n')
    const missing = spawnSync(process.execPath, [script, '--root', root, '--base', 'does-not-exist', '--format', 'github'], { encoding: 'utf8' })
    expect(missing.status, missing.stderr).toBe(0)
    expect(missing.stdout).toContain('root_mode=all\n')
  })
})
