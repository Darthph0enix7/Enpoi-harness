/**
 * Choose the tests a change can affect, with a safe fallback to the complete
 * set whenever the mapping is uncertain.
 *
 * Two independent selections are produced:
 *   - root: the root Vitest configuration (packages, apps, scripts, website).
 *   - profile: profile/web's own Vitest configuration (plugins and profile tests).
 *
 * A change inside one workspace package selects that package's tests plus the
 * tests of every workspace package that transitively depends on it, including
 * dependencies found only in real imports. A change inside one profile plugin
 * selects that plugin's tests plus plugins that depend on or import it. A
 * workspace package imported by profile plugins selects those plugin tests too.
 *
 * Repository-wide specs in scripts/ are always included in an affected root
 * run. Documentation and workflow changes select the specs that read them.
 * Anything shared (lockfile, root configuration, shared build/test scripts,
 * vendor, core and other shared packages) or any unmapped path selects the
 * complete set for both runners.
 *
 * usage: node scripts/ci/affected-tests.mjs [--base <ref>] [--head <ref>]
 *          [--before <sha>] [--release-branch <ref>] [--root <dir>]
 *          [--format json|lines|github] [--all]
 */
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { parseArgs } from 'node:util'

const TEST_FILE = /\.spec\.tsx?$/
const PROFILE_TEST_FILE = /\.spec\.ts$/
const SOURCE_FILE = /\.[cm]?[jt]sx?$/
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
const REPO_WIDE_SPEC = /import\.meta\.dirname[^\n]*['"]\.\.['"]|process\.cwd\(\)|uniqueRepoFiles|\brepoRoot\b|readFileSync\(resolve\(root|globSync\([^)]*cwd:\s*root/
const DOC_SPEC = /docs\/|catalog|\.md\b|README/i
const WORKFLOW_SPEC = /\.github\/workflows/
const BUNDLE_SPEC = /bundle-fingerprints|profile-bundle-fingerprint|build-plugins\.sh|verify-profile-bundles|lib\/client\.js|lib\/index\.js/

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

function diffRange(root, range) {
  const output = git(root, ['diff', '--name-only', '--no-renames', range])
  if (output === undefined) return undefined
  return output.split('\n').map(line => line.trim()).filter(line => line !== '')
}

/**
 * Resolve the changed files for a pull request or a push.
 * A pull request compares against its base; a push always compares against the
 * merge base with the release branch, so a cancelled or failed earlier push
 * cannot leave its changes untested. Anything unresolvable returns undefined,
 * which selects everything.
 */
export function changedFiles(root, { base, head = 'HEAD', releaseBranch } = {}) {
  if (base !== undefined && base !== '') {
    const mergeBase = git(root, ['merge-base', base, head])
    if (mergeBase === undefined || mergeBase.trim() === '') return undefined
    return diffRange(root, `${mergeBase.trim()}..${head}`)
  }
  if (releaseBranch !== undefined && releaseBranch !== '') {
    for (const candidate of [releaseBranch, `origin/${releaseBranch}`, `enpoi/${releaseBranch}`]) {
      const mergeBase = git(root, ['merge-base', candidate, head])
      if (mergeBase !== undefined && mergeBase.trim() !== '') {
        return diffRange(root, `${mergeBase.trim()}..${head}`)
      }
    }
  }
  return undefined
}

function walk(dir, visit, filter = () => true) {
  if (!existsSync(dir)) return
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === '.git') continue
    const path = join(dir, entry.name)
    if (entry.isDirectory()) walk(path, visit, filter)
    else if (entry.isFile() && filter(path)) visit(path)
  }
}

function readJson(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return undefined
  }
}

function readText(file) {
  try {
    return readFileSync(file, 'utf8')
  } catch {
    return ''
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

/** Profile plugins by directory and by package name. */
export function profilePackages(root) {
  const byDir = new Map()
  const byName = new Map()
  const packagesDir = join(root, 'profile/web/packages')
  if (existsSync(packagesDir)) {
    for (const pkg of readdirSync(packagesDir, { withFileTypes: true })) {
      if (!pkg.isDirectory()) continue
      const dir = `profile/web/packages/${pkg.name}`
      const manifest = readJson(join(root, dir, 'package.json'))
      if (manifest === undefined || typeof manifest.name !== 'string') continue
      const entry = { dir, name: manifest.name, manifest }
      byDir.set(dir, entry)
      byName.set(manifest.name, entry)
    }
  }
  return { byDir, byName }
}

function manifestDependencyNames(manifest) {
  const names = new Set()
  for (const field of ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies']) {
    for (const name of Object.keys(manifest[field] ?? {})) names.add(name)
  }
  return names
}

/** Reverse workspace dependency map: dependency directory -> dependent directories. */
export function reverseDependencies(packages) {
  const reverse = new Map()
  for (const entry of packages.byDir.values()) {
    for (const name of manifestDependencyNames(entry.manifest)) {
      const dependency = packages.byName.get(name)
      if (dependency === undefined || dependency.dir === entry.dir) continue
      if (!reverse.has(dependency.dir)) reverse.set(dependency.dir, new Set())
      reverse.get(dependency.dir).add(entry.dir)
    }
  }
  return reverse
}

function addEdge(reverse, from, to) {
  if (from === to) return
  if (!reverse.has(from)) reverse.set(from, new Set())
  reverse.get(from).add(to)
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

/** Every test file the root Vitest configuration includes. */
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

/** Every test file profile/web's Vitest configuration includes. */
export function allProfileTestFiles(root) {
  const files = []
  const add = (dir, filter) => {
    walk(join(root, dir), (path) => {
      const rel = relative(root, path).split(sep).join('/')
      if (PROFILE_TEST_FILE.test(rel) && filter(rel)) files.push(rel)
    })
  }
  add('profile/web/packages', rel => /^profile\/web\/packages\/[^/]+\/tests\//.test(rel))
  add('profile/web/tests', rel => /^profile\/web\/tests\/.*\.spec\.ts$/.test(rel))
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

function profilePackageOfPath(path, profile) {
  const parts = path.split('/')
  if (parts[0] === 'profile' && parts[1] === 'web' && parts[2] === 'packages' && parts.length >= 5) {
    const dir = parts.slice(0, 4).join('/')
    return profile.byDir.has(dir) ? dir : undefined
  }
  return undefined
}

function isShared(dir) {
  return SHARED_PACKAGE.some(pattern => pattern.test(dir))
}

/** Import specifiers in a source file (static, side-effect, dynamic and require). */
export function parseImports(source) {
  const specs = new Set()
  const pattern = /\bfrom\s+['"]([^'"]+)['"]|\bimport\s+['"]([^'"]+)['"]|\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)|\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/g
  for (const match of source.matchAll(pattern)) {
    specs.add(match[1] ?? match[2] ?? match[3] ?? match[4])
  }
  return [...specs]
}

function matchPackageName(spec, byName) {
  let best
  for (const name of byName.keys()) {
    if (spec === name || spec.startsWith(`${name}/`)) {
      if (best === undefined || name.length > best.length) best = name
    }
  }
  return best
}

/** Resolve an import specifier from `fromFile` to a workspace or profile package. */
export function resolveSpecifier(root, fromFile, spec, packages, profile) {
  if (spec.startsWith('.')) {
    const rel = relative(root, resolve(root, dirname(fromFile), spec)).split(sep).join('/')
    const workspaceDir = packageOfPath(rel, packages)
    if (workspaceDir !== undefined) return { kind: 'workspace', dir: workspaceDir }
    const profileDir = profilePackageOfPath(rel, profile)
    if (profileDir !== undefined) return { kind: 'profile', dir: profileDir }
    return undefined
  }
  const workspaceName = matchPackageName(spec, packages.byName)
  if (workspaceName !== undefined) return { kind: 'workspace', dir: packages.byName.get(workspaceName).dir }
  const profileName = matchPackageName(spec, profile.byName)
  if (profileName !== undefined) return { kind: 'profile', dir: profile.byName.get(profileName).dir }
  return undefined
}

function sourceFilesIn(root, dir) {
  const files = []
  walk(join(root, dir), (path) => {
    const rel = relative(root, path).split(sep).join('/')
    if (!SOURCE_FILE.test(rel)) return
    if (rel.includes('/tests/') || rel.includes('/lib/') || rel.includes('/dist/')) return
    files.push(rel)
  })
  return files
}

/**
 * Build the real import graph used by selection and by the verification script.
 * @returns {{
 *   packages: ReturnType<typeof workspacePackages>,
 *   profile: ReturnType<typeof profilePackages>,
 *   rootTests: string[],
 *   profileTests: string[],
 *   rootTestImports: Map<string, Set<{kind: string, dir: string}>>,
 *   profileTestImports: Map<string, Set<{kind: string, dir: string}>>,
 *   workspaceSourceImports: Map<string, Set<string>>,
 *   profileSourceImports: Map<string, Set<{kind: string, dir: string}>>,
 *   workspaceReverse: Map<string, Set<string>>,
 *   profileReverse: Map<string, Set<string>>,
 * }}
 */
export function buildImportGraph(root) {
  const packages = workspacePackages(root)
  const profile = profilePackages(root)
  const rootTests = allTestFiles(root)
  const profileTests = allProfileTestFiles(root)
  const rootTestImports = new Map()
  const profileTestImports = new Map()
  const rootTestsByTarget = new Map()
  const profileTestsByTarget = new Map()
  const workspaceSourceImports = new Map()
  const profileSourceImports = new Map()
  const workspaceReverse = reverseDependencies(packages)
  const profileReverse = new Map()

  for (const entry of profile.byDir.values()) {
    for (const name of manifestDependencyNames(entry.manifest)) {
      const dependency = profile.byName.get(name)
      if (dependency !== undefined) addEdge(profileReverse, dependency.dir, entry.dir)
    }
  }

  const record = (map, file, target) => {
    if (!map.has(file)) map.set(file, new Set())
    map.get(file).add(target)
  }
  const recordTarget = (map, file, target) => {
    const key = `${target.kind}:${target.dir}`
    if (!map.has(key)) map.set(key, new Set())
    map.get(key).add(file)
  }

  for (const file of rootTests) {
    for (const spec of parseImports(readText(join(root, file)))) {
      const target = resolveSpecifier(root, file, spec, packages, profile)
      if (target === undefined) continue
      record(rootTestImports, file, target)
      recordTarget(rootTestsByTarget, file, target)
    }
  }
  for (const file of profileTests) {
    for (const spec of parseImports(readText(join(root, file)))) {
      const target = resolveSpecifier(root, file, spec, packages, profile)
      if (target === undefined) continue
      record(profileTestImports, file, target)
      recordTarget(profileTestsByTarget, file, target)
    }
  }
  for (const entry of packages.byDir.values()) {
    for (const file of sourceFilesIn(root, entry.dir)) {
      for (const spec of parseImports(readText(join(root, file)))) {
        const target = resolveSpecifier(root, file, spec, packages, profile)
        if (target === undefined || target.kind !== 'workspace' || target.dir === entry.dir) continue
        if (!workspaceSourceImports.has(entry.dir)) workspaceSourceImports.set(entry.dir, new Set())
        workspaceSourceImports.get(entry.dir).add(target.dir)
        addEdge(workspaceReverse, target.dir, entry.dir)
      }
    }
  }
  for (const entry of profile.byDir.values()) {
    for (const file of sourceFilesIn(root, entry.dir)) {
      for (const spec of parseImports(readText(join(root, file)))) {
        const target = resolveSpecifier(root, file, spec, packages, profile)
        if (target === undefined || (target.kind === 'profile' && target.dir === entry.dir)) continue
        if (!profileSourceImports.has(entry.dir)) profileSourceImports.set(entry.dir, new Set())
        profileSourceImports.get(entry.dir).add(target)
        if (target.kind === 'profile') addEdge(profileReverse, target.dir, entry.dir)
      }
    }
  }
  return {
    packages,
    profile,
    rootTests,
    profileTests,
    rootTestImports,
    profileTestImports,
    rootTestsByTarget,
    profileTestsByTarget,
    workspaceSourceImports,
    profileSourceImports,
    workspaceReverse,
    profileReverse,
  }
}

function specsMatching(root, all, pattern) {
  return all.filter(file => file.startsWith('scripts/') && pattern.test(readText(join(root, file))))
}

function emptySelection(mode, reason) {
  return { mode, reason, filters: [], files: [] }
}

function allSelection(all, reason) {
  return { mode: 'all', reason, filters: [], files: all }
}

function affectedSelection(all, files, filters, reason) {
  if (files.size === 0) return emptySelection('none', reason)
  if (filters.size === 0) throw new Error(`affected-tests: affected selection has no filters (${reason})`)
  if (files.size * 2 > all.length) return allSelection(all, `affected tests cover ${files.size}/${all.length} files`)
  return { mode: 'affected', reason, filters: [...filters].sort(), files: [...files].sort() }
}

function rootTestsForPackages(graph, workspaceDirs, profileDirs) {
  const files = new Set()
  for (const dir of workspaceDirs) {
    for (const file of graph.rootTestsByTarget.get(`workspace:${dir}`) ?? []) files.add(file)
  }
  for (const dir of profileDirs) {
    for (const file of graph.rootTestsByTarget.get(`profile:${dir}`) ?? []) files.add(file)
  }
  return files
}

function profileTestsForPackages(graph, profileDirs) {
  const files = new Set()
  for (const dir of profileDirs) {
    for (const file of graph.profileTestsByTarget.get(`profile:${dir}`) ?? []) files.add(file)
  }
  return files
}

function profileTestsImportingWorkspace(graph, workspaceDirs) {
  const files = new Set()
  for (const dir of workspaceDirs) {
    for (const file of graph.profileTestsByTarget.get(`workspace:${dir}`) ?? []) files.add(file)
  }
  return files
}

function profileDependents(graph, dirs) {
  const affected = new Set()
  for (const dir of dirs) {
    for (const dependent of dependentsOf(dir, graph.profileReverse)) affected.add(dependent)
  }
  return affected
}

function workspaceDependents(graph, dirs) {
  const affected = new Set()
  for (const dir of dirs) {
    for (const dependent of dependentsOf(dir, graph.workspaceReverse)) affected.add(dependent)
  }
  return affected
}

function profilePluginsImportingWorkspace(graph, workspaceDirs) {
  const affected = new Set()
  for (const [pluginDir, targets] of graph.profileSourceImports) {
    for (const target of targets) {
      if (target.kind === 'workspace' && workspaceDirs.has(target.dir)) affected.add(pluginDir)
    }
  }
  for (const [testFile, targets] of graph.profileTestImports) {
    const pluginDir = profilePackageOfPath(testFile, graph.profile)
    if (pluginDir === undefined) continue
    for (const target of targets) {
      if (target.kind === 'workspace' && workspaceDirs.has(target.dir)) affected.add(pluginDir)
    }
  }
  return profileDependents(graph, affected)
}

function addPackageTests(all, dirs, files, filters, prefixFor, filterFor) {
  for (const dir of dirs) {
    const prefix = prefixFor(dir)
    const matched = all.filter(file => file.startsWith(prefix))
    if (matched.length === 0) continue
    for (const file of matched) files.add(file)
    filters.add(filterFor(dir))
  }
}

/**
 * Select the tests affected by a list of changed repository-relative paths.
 * @param {string} root - repository root.
 * @param {string[]} changed - changed paths, repository-relative with `/` separators.
 * @returns {{ root: {mode: string, reason: string, filters: string[], files: string[]}, profile: {mode: string, reason: string, filters: string[], files: string[]} }}
 */
export function selectAffectedTests(root, changed, graph = buildImportGraph(root)) {
  const allRoot = graph.rootTests
  const allProfile = graph.profileTests
  const bothAll = (reason) => ({ root: allSelection(allRoot, reason), profile: allSelection(allProfile, reason) })
  if (changed.length === 0) return bothAll('no changed files')

  const repoWide = specsMatching(root, allRoot, REPO_WIDE_SPEC)
  const docSpecs = specsMatching(root, allRoot, DOC_SPEC)
  const workflowSpecs = specsMatching(root, allRoot, WORKFLOW_SPEC)
  const bundleRootSpecs = specsMatching(root, allRoot, BUNDLE_SPEC)
  const bundleProfileSpecs = allProfile.filter(file => BUNDLE_SPEC.test(readText(join(root, file))))

  const rootFiles = new Set(repoWide)
  const rootFilters = new Set(repoWide)
  const profileFiles = new Set()
  const profileFilters = new Set()
  const rootReasons = []
  const profileReasons = []
  let rootAllReason
  let profileAllReason

  const addRootExact = (files) => {
    for (const file of files) {
      if (!allRoot.includes(file)) continue
      rootFiles.add(file)
      rootFilters.add(file)
    }
  }
  const addProfileExact = (files) => {
    for (const file of files) {
      if (!allProfile.includes(file)) continue
      profileFiles.add(file)
      profileFilters.add(file.slice('profile/web/'.length))
    }
  }

  const companionPaths = new Set()
  const changedPluginDirs = new Set()
  for (const path of changed) {
    const pluginDir = profilePackageOfPath(path, graph.profile)
    if (path === 'profile/web/.bundle-fingerprints.json' || (pluginDir !== undefined && path.startsWith(`${pluginDir}/lib/`))) {
      companionPaths.add(path)
    } else if (pluginDir !== undefined) {
      changedPluginDirs.add(pluginDir)
    }
  }
  if (companionPaths.size > 0) {
    if (changedPluginDirs.size === 0) {
      return bothAll(`generated bundle companion changed without a plugin change: ${[...companionPaths].sort()[0]}`)
    }
    const coveredPlugins = profileDependents(graph, changedPluginDirs)
    for (const path of companionPaths) {
      const pluginDir = profilePackageOfPath(path, graph.profile)
      if (pluginDir !== undefined && !coveredPlugins.has(pluginDir)) {
        return bothAll(`generated bundle output changed for an unaffected plugin: ${path}`)
      }
    }
    addRootExact(bundleRootSpecs)
    addProfileExact(bundleProfileSpecs)
    rootReasons.push('bundle companion changed')
    profileReasons.push('bundle companion changed')
  }

  for (const path of changed) {
    if (companionPaths.has(path)) continue
    if (path.startsWith('profile/web/')) {
      const pluginDir = profilePackageOfPath(path, graph.profile)
      if (pluginDir !== undefined) {
        const affected = profileDependents(graph, [pluginDir])
        addPackageTests(allProfile, affected, profileFiles, profileFilters, dir => `${dir}/tests/`, dir => dir.slice('profile/web/'.length))
        addProfileExact(profileTestsForPackages(graph, affected))
        profileReasons.push(`profile plugins: ${[...affected].sort().join(', ')}`)
        const rootImports = rootTestsForPackages(graph, new Set(), affected)
        addRootExact(rootImports)
        rootReasons.push(`root tests importing profile plugins: ${[...affected].sort().join(', ')}`)
        continue
      }
      profileAllReason = `profile/web file changed: ${path}`
      const rootImports = rootTestsForPackages(graph, new Set(), new Set(graph.profile.byDir.keys()))
      addRootExact(rootImports)
      rootReasons.push('root tests importing profile plugins')
      continue
    }
    if (path.startsWith('docs/') || path.endsWith('.md')) {
      addRootExact(docSpecs)
      rootReasons.push(`documentation changed: ${path}`)
      continue
    }
    if (path.startsWith('.github/workflows/')) {
      addRootExact(workflowSpecs)
      rootReasons.push(`workflow changed: ${path}`)
      continue
    }
    if (path.startsWith('scripts/')) {
      if (TEST_FILE.test(path) && allRoot.includes(path)) {
        addRootExact([path])
        rootReasons.push(`changed spec: ${path}`)
        continue
      }
      const runner = /^scripts\/(usb|lifecycle)\//.exec(path)
      if (runner !== null) {
        const matched = allRoot.filter(file => file.startsWith(`scripts/${runner[1]}/`))
        if (matched.length > 0) {
          addRootExact(matched)
          rootReasons.push(`changed ${runner[1]} script: ${path}`)
          continue
        }
      }
      return bothAll(`shared script changed: ${path}`)
    }
    const dir = packageOfPath(path, graph.packages)
    if (dir === undefined) return bothAll(`unmapped path: ${path}`)
    if (isShared(dir)) return bothAll(`shared package changed: ${dir}`)
    const affectedWorkspace = workspaceDependents(graph, [dir])
    addPackageTests(allRoot, affectedWorkspace, rootFiles, rootFilters, d => `${d}/tests/`, d => d)
    addRootExact(rootTestsForPackages(graph, affectedWorkspace, new Set()))
    rootReasons.push(`workspace packages: ${[...affectedWorkspace].sort().join(', ')}`)
    const affectedProfile = profilePluginsImportingWorkspace(graph, affectedWorkspace)
    if (affectedProfile.size > 0) {
      addPackageTests(allProfile, affectedProfile, profileFiles, profileFilters, d => `${d}/tests/`, d => d.slice('profile/web/'.length))
      addProfileExact(profileTestsForPackages(graph, affectedProfile))
      profileReasons.push(`profile plugins importing workspace packages: ${[...affectedProfile].sort().join(', ')}`)
      addRootExact(rootTestsForPackages(graph, new Set(), affectedProfile))
    }
    const profileRootImports = profileTestsImportingWorkspace(graph, affectedWorkspace)
    if (profileRootImports.size > 0) {
      addProfileExact(profileRootImports)
      profileReasons.push('profile tests importing workspace packages')
    }
  }

  const rootSelection = rootAllReason !== undefined
    ? allSelection(allRoot, rootAllReason)
    : affectedSelection(allRoot, rootFiles, rootFilters, rootReasons.join('; ') || 'no root tests affected')
  const profileSelection = profileAllReason !== undefined
    ? allSelection(allProfile, profileAllReason)
    : affectedSelection(allProfile, profileFiles, profileFilters, profileReasons.join('; ') || 'no profile tests affected')
  return { root: rootSelection, profile: profileSelection }
}

function main() {
  const { values } = parseArgs({
    options: {
      base: { type: 'string' },
      head: { type: 'string', default: 'HEAD' },
      'release-branch': { type: 'string' },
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
    selection.root.reason = 'forced complete set'
    selection.profile.reason = 'forced complete set'
  } else {
    const changed = changedFiles(root, {
      base: values.base,
      head: values.head,
      releaseBranch: values['release-branch'],
    })
    selection = changed === undefined
      ? (() => {
          const all = selectAffectedTests(root, [])
          all.root.reason = 'cannot read the git diff'
          all.profile.reason = 'cannot read the git diff'
          return all
        })()
      : selectAffectedTests(root, changed)
  }
  if (values.format === 'json') {
    process.stdout.write(`${JSON.stringify(selection, null, 2)}\n`)
    return
  }
  if (values.format === 'lines') {
    for (const filter of selection.root.filters) process.stdout.write(`${filter}\n`)
    return
  }
  if (values.format === 'github') {
    const clean = (text) => text.replace(/[\r\n]+/g, ' ')
    process.stdout.write(`root_mode=${selection.root.mode}\n`)
    process.stdout.write(`root_filters=${JSON.stringify(selection.root.filters)}\n`)
    process.stdout.write(`root_reason=${clean(selection.root.reason)}\n`)
    process.stdout.write(`profile_mode=${selection.profile.mode}\n`)
    process.stdout.write(`profile_filters=${JSON.stringify(selection.profile.filters)}\n`)
    process.stdout.write(`profile_reason=${clean(selection.profile.reason)}\n`)
    return
  }
  throw new Error(`affected-tests: unknown format ${JSON.stringify(values.format)}`)
}

if (import.meta.main) main()
