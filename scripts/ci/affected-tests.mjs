/**
 * Choose the tests a change can affect, with a safe fallback to the complete
 * set whenever the mapping is uncertain.
 *
 * A change inside one workspace package selects that package's tests plus the
 * tests of every workspace package that transitively depends on it. Anything
 * shared (root configuration, lockfile, scripts, workflows, docs, vendor and
 * core packages) or any change whose package cannot be resolved selects every
 * test. The selection is deliberately conservative: over-running a test is
 * cheap, missing one is not.
 *
 * usage: node scripts/ci/affected-tests.mjs --base <ref> [--head <ref>]
 *          [--root <dir>] [--format json|lines|github] [--all]
 */
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join, relative, resolve, sep } from 'node:path'
import { parseArgs } from 'node:util'

const TEST_FILE = /\.spec\.tsx?$/
const SHARED_PACKAGE = [
  /^vendor\//,
  /^packages\/test-support\//,
  /^packages\/core\//,
  /^packages\/util\//,
  /^packages\/boot\//,
  /^packages\/typert\//,
  /^packages\/llm\/llm$/,
  /^packages\/llm\/llm-shared$/,
  /^packages\/support\//,
  /^native\/system$/,
]

function git(root, args) {
  const result = spawnSync('git', ['-C', root, '-c', 'core.fsmonitor=false', ...args], {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', LANG: 'C', LC_ALL: 'C' },
  })
  if (result.error !== undefined) return undefined
  if (result.status !== 0) return undefined
  return result.stdout
}

function changedFiles(root, base, head) {
  if (base === undefined || base === '') return undefined
  const mergeBase = git(root, ['merge-base', base, head])
  const range = mergeBase !== undefined && mergeBase.trim() !== ''
    ? `${mergeBase.trim()}...${head}`
    : `${base}...${head}`
  const output = git(root, ['diff', '--name-only', '--no-renames', range])
  if (output === undefined) return undefined
  return output.split('\n').map(line => line.trim()).filter(line => line !== '')
}

function walk(dir, visit) {
  if (!existsSync(dir)) return
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === '.git') continue
    const path = join(dir, entry.name)
    if (entry.isDirectory()) walk(path, visit)
    else if (entry.isFile()) visit(path)
  }
}

function readJson(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return undefined
  }
}

/** Workspace packages by directory and by package name. */
export function workspacePackages(root) {
  const byDir = new Map()
  const byName = new Map()
  const add = (dir) => {
    const manifest = readJson(join(root, dir, 'package.json'))
    if (manifest === undefined || typeof manifest.name !== 'string') return
    const entry = { dir, name: manifest.name, manifest }
    byDir.set(dir, entry)
    byName.set(manifest.name, entry)
  }
  const packagesDir = join(root, 'packages')
  if (existsSync(packagesDir)) {
    for (const group of readdirSync(packagesDir, { withFileTypes: true })) {
      if (!group.isDirectory()) continue
      for (const pkg of readdirSync(join(packagesDir, group.name), { withFileTypes: true })) {
        if (pkg.isDirectory()) add(`packages/${group.name}/${pkg.name}`)
      }
    }
  }
  const appsDir = join(root, 'apps')
  if (existsSync(appsDir)) {
    for (const app of readdirSync(appsDir, { withFileTypes: true })) {
      if (app.isDirectory()) add(`apps/${app.name}`)
    }
  }
  const vendorDir = join(root, 'vendor')
  if (existsSync(vendorDir)) {
    for (const vendor of readdirSync(vendorDir, { withFileTypes: true })) {
      if (vendor.isDirectory()) add(`vendor/${vendor.name}`)
    }
  }
  add('website')
  add('native/system')
  const nativePackages = join(root, 'native/system/packages')
  if (existsSync(nativePackages)) {
    for (const pkg of readdirSync(nativePackages, { withFileTypes: true })) {
      if (pkg.isDirectory()) add(`native/system/packages/${pkg.name}`)
    }
  }
  return { byDir, byName }
}

/** Reverse workspace dependency map: dependency directory -> dependent directories. */
export function reverseDependencies(packages) {
  const reverse = new Map()
  for (const entry of packages.byDir.values()) {
    const manifest = entry.manifest
    const names = new Set()
    for (const field of ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies']) {
      for (const name of Object.keys(manifest[field] ?? {})) names.add(name)
    }
    for (const name of names) {
      const dependency = packages.byName.get(name)
      if (dependency === undefined || dependency.dir === entry.dir) continue
      if (!reverse.has(dependency.dir)) reverse.set(dependency.dir, new Set())
      reverse.get(dependency.dir).add(entry.dir)
    }
  }
  return reverse
}

function dependentsOf(dir, reverse) {
  const seen = new Set([dir])
  const queue = [dir]
  while (queue.length > 0) {
    const current = queue.shift()
    for (const dependent of reverse.get(current) ?? []) {
      if (seen.has(dependent)) continue
      seen.add(dependent)
      queue.push(dependent)
    }
  }
  return seen
}

/** Every test file the repository's Vitest configuration includes. */
export function allTestFiles(root) {
  const files = []
  const add = (dir, filter) => {
    walk(join(root, dir), (path) => {
      const rel = relative(root, path).split(sep).join('/')
      if (TEST_FILE.test(rel) && filter(rel)) files.push(rel)
    })
  }
  add('packages', rel => /^packages\/[^/]+\/[^/]+\/tests\//.test(rel))
  add('apps', rel => /^apps\/[^/]+\/tests\//.test(rel))
  add('scripts', rel => /^scripts\/.*\.spec\.ts$/.test(rel))
  add('website', rel => /^website\/tests\/.*\.spec\.ts$/.test(rel))
  return files.sort()
}

function packageOfPath(path, packages) {
  const parts = path.split('/')
  if (parts[0] === 'packages' && parts.length >= 4) {
    const dir = parts.slice(0, 3).join('/')
    return packages.byDir.has(dir) ? dir : undefined
  }
  if (parts[0] === 'apps' && parts.length >= 3) {
    const dir = parts.slice(0, 2).join('/')
    return packages.byDir.has(dir) ? dir : undefined
  }
  if (parts[0] === 'vendor' && parts.length >= 3) {
    const dir = parts.slice(0, 2).join('/')
    return packages.byDir.has(dir) ? dir : undefined
  }
  if (parts[0] === 'website' && parts.length >= 2) return 'website'
  if (parts[0] === 'native' && parts[1] === 'system') {
    if (parts[2] === 'packages' && parts.length >= 5) {
      const dir = parts.slice(0, 4).join('/')
      return packages.byDir.has(dir) ? dir : undefined
    }
    return 'native/system'
  }
  return undefined
}

function isShared(dir) {
  return SHARED_PACKAGE.some(pattern => pattern.test(dir))
}

/**
 * Select the tests affected by a list of changed repository-relative paths.
 * @param {string} root - repository root.
 * @param {string[]} changed - changed paths, repository-relative with `/` separators.
 * @returns {{ mode: 'all' | 'affected', reason: string, filters: string[], files: string[] }}
 */
export function selectAffectedTests(root, changed) {
  const all = allTestFiles(root)
  const allResult = (reason) => ({ mode: 'all', reason, filters: [], files: all })
  if (changed.length === 0) return allResult('no changed files')
  const packages = workspacePackages(root)
  const reverse = reverseDependencies(packages)
  const affectedPackages = new Set()
  const exactFiles = new Set()
  for (const path of changed) {
    if (path.startsWith('scripts/')) {
      if (TEST_FILE.test(path) && all.includes(path)) {
        exactFiles.add(path)
        continue
      }
      // The USB and lifecycle runners own their own specs; every other script
      // is shared build/test infrastructure and selects the complete set.
      const runner = /^scripts\/(usb|lifecycle)\//.exec(path)
      if (runner !== null) {
        const matched = all.filter(file => file.startsWith(`scripts/${runner[1]}/`))
        if (matched.length > 0) {
          for (const file of matched) exactFiles.add(file)
          continue
        }
      }
      return allResult(`shared script changed: ${path}`)
    }
    const dir = packageOfPath(path, packages)
    if (dir === undefined) return allResult(`unmapped path: ${path}`)
    if (isShared(dir)) return allResult(`shared package changed: ${dir}`)
    for (const affected of dependentsOf(dir, reverse)) affectedPackages.add(affected)
  }
  const files = new Set(exactFiles)
  const filters = new Set(exactFiles)
  for (const dir of affectedPackages) {
    const prefix = dir === 'website' ? 'website/tests/' : `${dir}/tests/`
    const matched = all.filter(file => file.startsWith(prefix))
    if (matched.length === 0) continue
    for (const file of matched) files.add(file)
    filters.add(dir === 'website' ? 'website/tests' : dir)
  }
  if (files.size === 0) return allResult('no tests map to the changed packages')
  if (files.size * 2 > all.length) return allResult(`affected tests cover ${files.size}/${all.length} files`)
  return {
    mode: 'affected',
    reason: `changed packages: ${[...affectedPackages].sort().join(', ')}`,
    filters: [...filters].sort(),
    files: [...files].sort(),
  }
}

function main() {
  const { values } = parseArgs({
    options: {
      base: { type: 'string' },
      head: { type: 'string', default: 'HEAD' },
      root: { type: 'string', default: process.cwd() },
      format: { type: 'string', default: 'json' },
      all: { type: 'boolean', default: false },
    },
    allowPositionals: false,
  })
  const root = resolve(values.root)
  let selection
  if (values.all) {
    selection = selectAffectedTests(root, [])
    selection.reason = 'forced complete set'
  } else {
    const changed = changedFiles(root, values.base, values.head)
    selection = changed === undefined
      ? { ...selectAffectedTests(root, []), reason: 'cannot read the git diff' }
      : selectAffectedTests(root, changed)
  }
  if (values.format === 'json') {
    process.stdout.write(`${JSON.stringify(selection, null, 2)}\n`)
    return
  }
  if (values.format === 'lines') {
    for (const filter of selection.filters) process.stdout.write(`${filter}\n`)
    return
  }
  if (values.format === 'github') {
    const reason = selection.reason.replace(/[\r\n]+/g, ' ')
    process.stdout.write(`mode=${selection.mode}\n`)
    process.stdout.write(`filters=${selection.filters.join(' ')}\n`)
    process.stdout.write(`reason=${reason}\n`)
    return
  }
  throw new Error(`affected-tests: unknown format ${JSON.stringify(values.format)}`)
}

if (import.meta.main) main()
