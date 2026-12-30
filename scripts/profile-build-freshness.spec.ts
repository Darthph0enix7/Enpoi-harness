import { spawnSync } from 'node:child_process'
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'

/**
 * Behavior guard for `profile/web/build-plugins.sh` and its content
 * fingerprint helper. The profile ships prebuilt bundles, so a skipped build
 * must mean the fingerprint covers both the sources and the exact bytes in
 * `lib/index.js`; mtimes are deliberately not trusted.
 */

const win32 = process.platform === 'win32'
const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..')
const buildScript = join(repoRoot, 'profile/web/build-plugins.sh')
const fingerprintHelper = join(repoRoot, 'profile/web/scripts/profile-bundle-fingerprint.mjs')
const fingerprintFile = '.bundle-fingerprints.json'

interface Fixture {
  root: string
  profile: string
  packageDir: string
  esbuild: string
  log: string
}

interface Invocation {
  args: string[]
  cwd: string
}

const roots: string[] = []

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

const fakeTsc = `#!/usr/bin/env node
const { appendFileSync, mkdirSync, readFileSync, writeFileSync } = require('node:fs')
const { join } = require('node:path')
const log = process.env.FAKE_TSC_LOG
if (log !== undefined) appendFileSync(log, JSON.stringify({ args: process.argv.slice(2), cwd: process.cwd() }) + '\\n')
if (process.env.FAKE_TSC_FAIL === '1') {
  console.error('fake tsc: requested failure')
  process.exit(1)
}
const out = join(process.cwd(), 'lib')
mkdirSync(out, { recursive: true })
const source = readFileSync(join(process.cwd(), 'src/index.ts'), 'utf8')
writeFileSync(join(out, 'index.d.ts'), 'export declare const value: number\\n// ' + source.trim() + '\\n')
if (process.env.FAKE_TSC_MUTATE_SOURCE !== undefined) appendFileSync(process.env.FAKE_TSC_MUTATE_SOURCE, '\\n// mutated during type build\\n')
`

const fakeRewrite = `import { appendFileSync, readFileSync, writeFileSync } from 'node:fs'
import { delimiter, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
const root = dirname(dirname(fileURLToPath(import.meta.url)))
const file = join(root, 'lib/index.d.ts')
const log = process.env.FAKE_REWRITE_LOG
if (log !== undefined) appendFileSync(log, 'rewritten\\n')
writeFileSync(file, readFileSync(file, 'utf8') + '// rewritten\\n')
`

const fakeEsbuild = `#!/usr/bin/env node
const { appendFileSync, readFileSync, writeFileSync } = require('node:fs')
const { join } = require('node:path')
const args = process.argv.slice(2)
if (args.length === 1 && args[0] === '--version') {
  process.stdout.write('0.0.0-test\\n')
  process.exit(0)
}
const log = process.env.FAKE_ESBUILD_LOG
if (log !== undefined) appendFileSync(log, JSON.stringify({ args, cwd: process.cwd() }) + '\\n')
const outfileArg = args.find((arg) => arg.startsWith('--outfile='))
if (outfileArg === undefined) {
  console.error('fake esbuild: missing --outfile')
  process.exit(2)
}
if (process.env.FAKE_ESBUILD_FAIL === '1') {
  console.error('fake esbuild: requested failure')
  process.exit(1)
}
const entry = args.find((arg) => !arg.startsWith('--'))
const source = readFileSync(join(process.cwd(), entry), 'utf8')
writeFileSync(outfileArg.slice('--outfile='.length), '// fake bundle\\n' + source)
const mutateSource = process.env.FAKE_ESBUILD_MUTATE_SOURCE
if (mutateSource !== undefined) appendFileSync(mutateSource, '\\n// mutated during build\\n')
`

function fixture(options: { spaces?: boolean } = {}): Fixture {
  const root = mkdtempSync(join(tmpdir(), options.spaces === true ? 'dsh profile freshness ' : 'dsh-profile-freshness-'))
  roots.push(root)
  const profile = join(root, options.spaces === true ? 'web profile' : 'web')
  const packageDir = join(profile, 'packages/enpoi-one')
  mkdirSync(join(packageDir, 'src'), { recursive: true })
  writeFileSync(join(packageDir, 'package.json'), '{"name":"dsh-enpoi-one","private":true,"type":"module"}\n')
  writeFileSync(join(packageDir, 'src/data.json'), '{"value":1}\n')
  writeFileSync(join(packageDir, 'src/index.ts'), "import data from './data.json'\nexport default data.value\n")
  const esbuild = join(profile, 'node_modules/.bin/esbuild')
  mkdirSync(dirname(esbuild), { recursive: true })
  writeFileSync(esbuild, fakeEsbuild)
  chmodSync(esbuild, 0o755)
  return { root, profile, packageDir, esbuild, log: join(root, 'esbuild-calls.log') }
}

/** A shipped-profile root whose `packages/<pkg>` holds the fixture's original sources. */
function shippedMirror(f: Fixture): string {
  const root = join(f.root, 'shipped')
  const pkg = join(root, 'packages/enpoi-one')
  mkdirSync(join(pkg, 'src'), { recursive: true })
  for (const rel of ['package.json', 'src/data.json', 'src/index.ts']) {
    copyFileSync(join(f.packageDir, rel), join(pkg, rel))
  }
  return root
}

function producerFixture(): Fixture {
  const f = fixture()
  writeFileSync(join(f.packageDir, 'package.json'), `${JSON.stringify({
    name: 'dsh-enpoi-one',
    private: true,
    type: 'module',
    exports: { '.': { types: './lib/index.d.ts', default: './lib/index.js' } },
    scripts: { 'build:types': 'tsc -p tsconfig.json && node scripts/rewrite-dts-imports.mjs' },
  }, null, 2)}\n`)
  writeFileSync(join(f.packageDir, 'tsconfig.json'), '{"compilerOptions":{}}\n')
  mkdirSync(join(f.packageDir, 'scripts'), { recursive: true })
  writeFileSync(join(f.packageDir, 'scripts/rewrite-dts-imports.mjs'), fakeRewrite)
  const tsc = join(f.profile, 'node_modules/typescript/lib/tsc.js')
  mkdirSync(dirname(tsc), { recursive: true })
  writeFileSync(tsc, fakeTsc)
  return f
}

function logCount(path: string): number {
  return existsSync(path) ? readFileSync(path, 'utf8').trim().split('\n').filter(Boolean).length : 0
}

function tscCalls(f: Fixture): number {
  return logCount(join(f.root, 'tsc-calls.log'))
}

function rewriteCalls(f: Fixture): number {
  return logCount(join(f.root, 'rewrite-calls.log'))
}

function runBuild(f: Fixture, overrides: Record<string, string> = {}) {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    NODE_BIN: process.execPath,
    FORCE_BUILD: '0',
    FAKE_ESBUILD_LOG: f.log,
    FAKE_TSC_LOG: join(f.root, 'tsc-calls.log'),
    FAKE_REWRITE_LOG: join(f.root, 'rewrite-calls.log'),
  }
  // npx and pnpm put node_modules/.bin on PATH, which would supply a real esbuild.
  env.PATH = (process.env.PATH ?? '').split(delimiter)
    .filter(entry => !entry.replaceAll('\\', '/').includes('node_modules/.bin')).join(delimiter)
  delete env.ESBUILD_BIN
  delete env.HARNESS_ROOT
  delete env.DSH_SHIPPED_PROFILE
  delete env.DSH_SHIPPED_PACKAGE
  Object.assign(env, overrides)
  return spawnSync('bash', [buildScript, f.profile], { encoding: 'utf8', env })
}

function invocations(f: Fixture): Invocation[] {
  if (!existsSync(f.log)) return []
  return readFileSync(f.log, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line) as Invocation)
}

function fingerprintPath(f: Fixture): string {
  return join(f.profile, fingerprintFile)
}

function sourceHash(f: Fixture): string {
  const result = spawnSync(process.execPath, [fingerprintHelper, 'source-hash', f.profile, 'enpoi-one'], { encoding: 'utf8' })
  expect(result.status).toBe(0)
  return result.stdout.trim()
}

describe.skipIf(win32)('profile plugin bundle freshness', () => {
  it('builds a package with no fingerprint, then records sources, output, and flags', () => {
    const f = fixture()
    const result = runBuild(f)
    expect(result.status).toBe(0)
    expect(result.stdout).toContain('BUILD enpoi-one')
    expect(result.stdout).toContain('OK   enpoi-one')
    expect(invocations(f)).toHaveLength(1)

    const fingerprints = JSON.parse(readFileSync(fingerprintPath(f), 'utf8')) as {
      version: number
      packages: Record<string, { sourceInputs: string; outputSha: string; buildFlags: string }>
    }
    expect(fingerprints.version).toBe(1)
    expect(Object.keys(fingerprints.packages)).toEqual(['enpoi-one'])
    expect(fingerprints.packages['enpoi-one']?.sourceInputs).toMatch(/^[0-9a-f]{64}$/)
    expect(fingerprints.packages['enpoi-one']?.outputSha).toMatch(/^[0-9a-f]{64}$/)
    expect(fingerprints.packages['enpoi-one']?.buildFlags).toMatch(/^[0-9a-f]{64}$/)
  })

  it('accepts NODE_BIN as a node installation directory', () => {
    const f = fixture()
    // Build lanes export the Node installation (e.g. .../bin), not the binary.
    const result = runBuild(f, { NODE_BIN: dirname(process.execPath) })
    expect(result.status).toBe(0)
    expect(result.stdout).toContain('BUILD enpoi-one')
    expect(result.stdout).toContain('OK   enpoi-one')
  })

  it('skips an unchanged prebuilt bundle without invoking esbuild', () => {
    const f = fixture()
    expect(runBuild(f).status).toBe(0)
    rmSync(f.esbuild)

    const result = runBuild(f)
    expect(result.status).toBe(0)
    expect(result.stdout).toContain('prebuilt fingerprint verified')
    expect(invocations(f)).toHaveLength(1)
  })

  it('keeps a verified prebuilt and quarantines a stray source when esbuild is unavailable', () => {
    const f = fixture()
    const shipped = shippedMirror(f)
    expect(runBuild(f).status).toBe(0)
    rmSync(f.esbuild)
    writeFileSync(join(f.packageDir, 'src/contracts.d.ts'), 'export type Stray = true\n')

    const result = runBuild(f, { DSH_SHIPPED_PROFILE: shipped })
    expect(result.status).toBe(0)
    expect(result.stdout).toContain('prebuilt fingerprint verified after source reconcile')
    expect(result.stdout).toContain('preserved stray src/contracts.d.ts')
    // The stray moved aside; only shipped inputs remain fingerprinted.
    expect(existsSync(join(f.packageDir, 'src/contracts.d.ts'))).toBe(false)
    expect(readdirSync(join(f.packageDir, 'src')).some(name => name.startsWith('contracts.d.ts.user-'))).toBe(true)
    expect(readFileSync(join(f.packageDir, 'src/index.ts'), 'utf8')).not.toContain('Stray')
  })

  it('keeps a verified prebuilt when a shipped source was user-edited and esbuild is unavailable', () => {
    const f = fixture()
    const shipped = shippedMirror(f)
    expect(runBuild(f).status).toBe(0)
    rmSync(f.esbuild)
    const edited = "import data from './data.json'\nexport default data.value + 1 // operator edit\n"
    writeFileSync(join(f.packageDir, 'src/index.ts'), edited)

    const result = runBuild(f, { DSH_SHIPPED_PROFILE: shipped })
    expect(result.status).toBe(0)
    expect(result.stdout).toContain('prebuilt fingerprint verified after source reconcile')
    expect(result.stdout).toContain('preserved src/index.ts')
    expect(readFileSync(join(f.packageDir, 'src/index.ts'), 'utf8')).toBe(readFileSync(join(shipped, 'packages/enpoi-one/src/index.ts'), 'utf8'))
    const backups = readdirSync(join(f.packageDir, 'src')).filter(name => name.startsWith('index.ts.user-'))
    expect(backups).toHaveLength(1)
    expect(readFileSync(join(f.packageDir, 'src', backups[0] ?? ''), 'utf8')).toBe(edited)
  })

  it('uses the native esbuild when the release launcher beside it is broken', () => {
    const f = fixture()
    rmSync(f.esbuild)
    // esbuild replaces its JavaScript entry with the native program after pnpm
    // wrote the launcher, so the launcher hands a native program to node.
    const harness = join(f.root, 'harness')
    const store = join(harness, 'node_modules/.pnpm/node_modules')
    mkdirSync(join(store, '.bin'), { recursive: true })
    writeFileSync(join(store, '.bin/esbuild'), '#!/bin/sh\necho "SyntaxError: Invalid or unexpected token" >&2\nexit 1\n')
    chmodSync(join(store, '.bin/esbuild'), 0o755)
    mkdirSync(join(store, 'esbuild/bin'), { recursive: true })
    writeFileSync(join(store, 'esbuild/bin/esbuild'), fakeEsbuild)
    chmodSync(join(store, 'esbuild/bin/esbuild'), 0o755)

    const result = runBuild(f, { HARNESS_ROOT: harness })
    expect(result.stdout).toContain('OK   enpoi-one')
    expect(result.status).toBe(0)
    expect(invocations(f)).toHaveLength(1)
  })

  it('still fails without esbuild when the prebuilt bundle itself is not verified', () => {
    const f = fixture()
    const shipped = shippedMirror(f)
    expect(runBuild(f).status).toBe(0)
    rmSync(f.esbuild)
    writeFileSync(join(f.packageDir, 'src/index.ts'), 'export default 99\n')
    writeFileSync(join(f.packageDir, 'lib/index.js'), '// tampered\n')

    const result = runBuild(f, { DSH_SHIPPED_PROFILE: shipped })
    expect(result.status).toBe(1)
    expect(result.stdout).toContain('esbuild not found')
  })

  it('rebuilds when JSON source content changes even if the mtime is preserved', () => {
    const f = fixture()
    expect(runBuild(f).status).toBe(0)
    const fingerprintBefore = JSON.parse(readFileSync(fingerprintPath(f), 'utf8')) as {
      packages: Record<string, { sourceInputs: string; outputSha: string }>
    }
    const source = join(f.packageDir, 'src/data.json')
    const before = statSync(source)
    writeFileSync(source, '{"value":2}\n')
    utimesSync(source, before.atime, before.mtime)

    const result = runBuild(f)
    expect(result.status).toBe(0)
    expect(result.stdout).toContain('BUILD enpoi-one  (source inputs changed)')
    expect(invocations(f)).toHaveLength(2)
    const fingerprintAfter = JSON.parse(readFileSync(fingerprintPath(f), 'utf8')) as typeof fingerprintBefore
    expect(fingerprintAfter.packages['enpoi-one']?.sourceInputs).not.toBe(fingerprintBefore.packages['enpoi-one']?.sourceInputs)
    expect(fingerprintAfter.packages['enpoi-one']?.outputSha).toBe(fingerprintBefore.packages['enpoi-one']?.outputSha)
  })

  it('rebuilds when sibling plugin source inlined through a relative import changes', () => {
    const f = fixture()
    const sibling = join(f.profile, 'packages/enpoi-two/src')
    mkdirSync(sibling, { recursive: true })
    // No index.ts: the build loop skips it, so only the importer can go stale.
    writeFileSync(join(sibling, 'shared.ts'), "export { value } from './deep.js'\n")
    writeFileSync(join(sibling, 'deep.ts'), 'export const value = 1\n')
    writeFileSync(join(sibling, 'unrelated.ts'), 'export const other = 1\n')
    writeFileSync(join(f.packageDir, 'src/index.ts'), "export { value } from '../../enpoi-two/src/shared.ts'\n")
    expect(runBuild(f).status).toBe(0)
    expect(invocations(f)).toHaveLength(1)

    writeFileSync(join(sibling, 'unrelated.ts'), 'export const other = 2\n')
    expect(runBuild(f).status).toBe(0)
    expect(invocations(f)).toHaveLength(1)

    writeFileSync(join(sibling, 'deep.ts'), 'export const value = 2\n')
    const result = runBuild(f)
    expect(result.status).toBe(0)
    expect(result.stdout).toContain('source inputs changed')
    expect(invocations(f)).toHaveLength(2)
  })

  it('rebuilds when lib/index.js no longer matches its recorded output hash', () => {
    const f = fixture()
    expect(runBuild(f).status).toBe(0)
    const bundle = join(f.packageDir, 'lib/index.js')
    writeFileSync(bundle, `${readFileSync(bundle, 'utf8')}// tampered\n`)

    const result = runBuild(f)
    expect(result.status).toBe(0)
    expect(result.stdout).toContain('BUILD enpoi-one  (bundle content changed)')
    expect(invocations(f)).toHaveLength(2)
    expect(readFileSync(bundle, 'utf8')).not.toContain('// tampered')
  })

  it('forces a rebuild even when the fingerprint matches', () => {
    const f = fixture()
    expect(runBuild(f).status).toBe(0)
    const before = readFileSync(fingerprintPath(f), 'utf8')

    const result = runBuild(f, { FORCE_BUILD: '1' })
    expect(result.status).toBe(0)
    expect(result.stdout).toContain('BUILD enpoi-one  (forced by FORCE_BUILD=1)')
    expect(invocations(f)).toHaveLength(2)
    expect(readFileSync(fingerprintPath(f), 'utf8')).toBe(before)
  })

  it('keeps the previous bundle and fingerprint when the rebuild fails', () => {
    const f = fixture()
    expect(runBuild(f).status).toBe(0)
    const bundle = join(f.packageDir, 'lib/index.js')
    const previousBundle = readFileSync(bundle, 'utf8')
    const previousFingerprint = readFileSync(fingerprintPath(f), 'utf8')
    writeFileSync(join(f.packageDir, 'src/index.ts'), "export default 'broken'\n")

    const result = runBuild(f, { FAKE_ESBUILD_FAIL: '1' })
    expect(result.status).toBe(1)
    expect(result.stdout).toContain('FAIL enpoi-one')
    expect(readFileSync(bundle, 'utf8')).toBe(previousBundle)
    expect(readFileSync(fingerprintPath(f), 'utf8')).toBe(previousFingerprint)
    expect(readdirSync(dirname(bundle)).filter(name => name.startsWith('.index.js.'))).toEqual([])
  })

  it('drops the temporary bundle when sources change during the build', () => {
    const f = fixture()
    expect(runBuild(f).status).toBe(0)
    const bundle = join(f.packageDir, 'lib/index.js')
    const previousBundle = readFileSync(bundle, 'utf8')
    const previousFingerprint = readFileSync(fingerprintPath(f), 'utf8')

    const racy = runBuild(f, {
      FORCE_BUILD: '1',
      FAKE_ESBUILD_MUTATE_SOURCE: join(f.packageDir, 'src/index.ts'),
    })
    expect(racy.status).toBe(1)
    expect(racy.stdout).toContain('source inputs changed during build')
    expect(invocations(f)).toHaveLength(2)
    expect(readFileSync(bundle, 'utf8')).toBe(previousBundle)
    expect(readFileSync(fingerprintPath(f), 'utf8')).toBe(previousFingerprint)
    expect(readdirSync(dirname(bundle)).filter(name => name.startsWith('.index.js.'))).toEqual([])

    const next = runBuild(f)
    expect(next.status).toBe(0)
    expect(invocations(f)).toHaveLength(3)
    expect(readFileSync(bundle, 'utf8')).not.toBe(previousBundle)
  })

  it('refuses to record when the expected pre-build source hash is stale', () => {
    const f = fixture()
    expect(runBuild(f).status).toBe(0)
    const previousFingerprint = readFileSync(fingerprintPath(f), 'utf8')
    const expected = sourceHash(f)
    writeFileSync(join(f.packageDir, 'src/index.ts'), "export default 'changed'\n")

    const result = spawnSync(process.execPath, [fingerprintHelper, 'record', f.profile, 'enpoi-one', expected], { encoding: 'utf8' })
    expect(result.status).toBe(2)
    expect(result.stderr).toContain('source inputs changed during build')
    expect(readFileSync(fingerprintPath(f), 'utf8')).toBe(previousFingerprint)
  })

  it('rejects source symlinks instead of ignoring them', () => {
    const f = fixture()
    expect(runBuild(f).status).toBe(0)
    const bundle = join(f.packageDir, 'lib/index.js')
    const previousBundle = readFileSync(bundle, 'utf8')
    const previousFingerprint = readFileSync(fingerprintPath(f), 'utf8')
    symlinkSync(join(f.packageDir, 'src/data.json'), join(f.packageDir, 'src/linked.ts'))

    const result = runBuild(f)
    expect(result.status).toBe(1)
    expect(result.stdout).toContain('source symlink is not supported')
    expect(invocations(f)).toHaveLength(1)
    expect(readFileSync(bundle, 'utf8')).toBe(previousBundle)
    expect(readFileSync(fingerprintPath(f), 'utf8')).toBe(previousFingerprint)
  })

  it('keeps paths with spaces as single argv entries', () => {
    const f = fixture({ spaces: true })
    writeFileSync(join(f.packageDir, 'src/nested data.json'), '{"value":2}\n')
    writeFileSync(join(f.packageDir, 'src/index.ts'), "import data from './nested data.json'\nexport default data.value\n")

    const result = runBuild(f)
    expect(result.status).toBe(0)
    const calls = invocations(f)
    expect(calls).toHaveLength(1)
    expect(calls[0]?.cwd).toBe(f.packageDir)
    const outfile = calls[0]?.args.find(arg => arg.startsWith('--outfile='))
    expect(outfile).toBeDefined()
    expect(outfile?.slice('--outfile='.length).startsWith(f.profile)).toBe(true)
    expect(existsSync(join(f.packageDir, 'lib/index.js'))).toBe(true)
  })

  it('builds producer declarations and verifies a prebuilt install without TSC or esbuild', () => {
    const f = producerFixture()
    const first = runBuild(f)
    expect(first.status).toBe(0)
    expect(first.stdout).toContain('BUILD enpoi-one')
    expect(tscCalls(f)).toBe(1)
    expect(rewriteCalls(f)).toBe(1)

    const fingerprints = JSON.parse(readFileSync(fingerprintPath(f), 'utf8')) as {
      packages: Record<string, { typesSha?: string }>
    }
    expect(fingerprints.packages['enpoi-one']?.typesSha).toMatch(/^[0-9a-f]{64}$/)

    rmSync(f.esbuild)
    rmSync(join(f.profile, 'node_modules/typescript'), { recursive: true, force: true })
    const second = runBuild(f)
    expect(second.status).toBe(0)
    expect(second.stdout).toContain('prebuilt fingerprint verified')
    expect(invocations(f)).toHaveLength(1)
    expect(tscCalls(f)).toBe(1)
    expect(rewriteCalls(f)).toBe(1)
  })

  it('rebuilds when an emitted declaration changes', () => {
    const f = producerFixture()
    expect(runBuild(f).status).toBe(0)
    const before = JSON.parse(readFileSync(fingerprintPath(f), 'utf8')) as {
      packages: Record<string, { typesSha?: string }>
    }
    writeFileSync(join(f.packageDir, 'lib/index.d.ts'), `${readFileSync(join(f.packageDir, 'lib/index.d.ts'), 'utf8')}// tampered\n`)

    const result = runBuild(f)
    expect(result.status).toBe(0)
    expect(result.stdout).toContain('BUILD enpoi-one  (declaration content changed)')
    expect(tscCalls(f)).toBe(2)
    const after = JSON.parse(readFileSync(fingerprintPath(f), 'utf8')) as typeof before
    expect(after.packages['enpoi-one']?.typesSha).toBe(before.packages['enpoi-one']?.typesSha)
    expect(readFileSync(join(f.packageDir, 'lib/index.d.ts'), 'utf8')).not.toContain('// tampered')
  })

  it('rebuilds when a producer postprocess source changes', () => {
    const f = producerFixture()
    expect(runBuild(f).status).toBe(0)
    const script = join(f.packageDir, 'scripts/rewrite-dts-imports.mjs')
    writeFileSync(script, `${readFileSync(script, 'utf8')}\n// changed\n`)

    const result = runBuild(f)
    expect(result.status).toBe(0)
    expect(result.stdout).toContain('BUILD enpoi-one  (source inputs changed)')
    expect(tscCalls(f)).toBe(2)
    expect(rewriteCalls(f)).toBe(2)
  })

  it('fails explicitly when producer declarations are missing and TSC is unavailable', () => {
    const f = producerFixture()
    expect(runBuild(f).status).toBe(0)
    rmSync(join(f.packageDir, 'lib/index.d.ts'))
    rmSync(join(f.profile, 'node_modules/typescript'), { recursive: true, force: true })

    const result = runBuild(f)
    expect(result.status).toBe(1)
    expect(result.stdout).toContain('FAIL enpoi-one')
    expect(result.stdout).toContain('TypeScript compiler not found')
  })

  it('does not hash non-producer scripts trees', () => {
    const f = fixture()
    mkdirSync(join(f.packageDir, 'scripts'), { recursive: true })
    writeFileSync(join(f.packageDir, 'scripts/helper.mjs'), 'export const value = 1\n')
    expect(runBuild(f).status).toBe(0)
    writeFileSync(join(f.packageDir, 'scripts/helper.mjs'), 'export const value = 2\n')

    const result = runBuild(f)
    expect(result.status).toBe(0)
    expect(result.stdout).toContain('prebuilt fingerprint verified')
    expect(invocations(f)).toHaveLength(1)
  })
})
