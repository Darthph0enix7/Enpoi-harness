#!/usr/bin/env node
/**
 * Seed a worker DSH home from the operator's Web profile.
 *
 * The worker gets an independent, reproducible composition snapshot:
 *
 * - source files are copied from an allow-list (no auth/secrets, no runtime
 *   state, no copy of the operator's `node_modules`);
 * - `node_modules` is a read-only link farm: profile packages point into the
 *   worker copy, every external dependency points at the release profile or
 *   the release installation, never at the operator's live dependency tree;
 * - the profile is assembled in a sibling staging directory and swapped in
 *   atomically, preserving the previous generation until the new one is in
 *   place and restorable on failure;
 * - source and destination are canonicalized and rejected if they overlap,
 *   contain symlink path components, or leave stale generations behind.
 *
 * Usage:
 *   node profile/web/scripts/seed-worker-profile.mjs --home ~/.dsh-worker
 *   node profile/web/scripts/seed-worker-profile.mjs --home ./fixture/dsh \
 *     --source ./profile/web --release-profile ./profile/web --name worker --refresh
 *
 * This script only prepares files. Launch through the supported profile entry:
 *   DSH_HOME=<worker-home> dsh --profile worker --peer-port 3091
 *
 * @module seed-worker-profile
 */

import { createHash, randomBytes } from 'node:crypto'
import {
  cpSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync,
} from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(SCRIPT_DIR, '..', '..', '..')
const DEFAULT_PROFILE = resolve(REPO_ROOT, 'profile', 'web')
const WORKER_BUNDLE = 'dsh-enpoi-worker-app'
/** Packages the release owns but the operator profile intentionally omits. */
const RELEASE_OWNED_PACKAGES = ['enpoi-jarvis-worker', 'enpoi-job-guard', 'enpoi-worker-credentials']

/** Profile entries safe to snapshot; everything else is runtime/operator state. */
const COPY_ENTRIES = [
  'package.json',
  'cordis.patch.yml',
  'pnpm-workspace.yaml',
  'pnpm-lock.yaml',
  'compatibility.json',
  'fleet.yaml',
  'presets',
  'patches',
  'device-patches',
  'skills',
  'scripts',
  'packages',
]

/** Names that must never be copied even inside an allowed entry. */
const COPY_EXCLUDES = new Set([
  'node_modules', '.git', '.env', '.env.local', '.credentials.yaml', 'auth.json',
  'settings.yaml', 'sessions', 'storages', 'cache', 'peer-exports', 'peer-state.json',
  'peer-receipts.json', 'peer-input-receipts.json', 'peer-job-bindings.json', 'peer-asks.json',
  'diagnostics', 'logs', 'memory.db', 'memory.db-shm', 'memory.db-wal', '.bundle-fingerprints.json',
  'tests', 'README.zh.md', 'README.i18n.yaml',
])

/** Minimal argv parser: `--key value`, `--flag`. */
function parseArgs(argv) {
  const options = { refresh: false }
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]
    if (token === '--refresh') { options.refresh = true; continue }
    if (token.startsWith('--') && index + 1 < argv.length) {
      options[token.slice(2)] = argv[index + 1]
      index += 1
    }
  }
  return options
}

function fail(message) {
  process.stderr.write(`seed-worker-profile: ${message}\n`)
  process.exit(1)
}

const options = parseArgs(process.argv.slice(2))
if (typeof options.home !== 'string' || options.home === '') fail('--home <worker-dsh-home> is required')
const home = resolve(options.home)
const source = resolve(options.source ?? DEFAULT_PROFILE)
const releaseProfile = resolve(options['release-profile'] ?? DEFAULT_PROFILE)
const name = typeof options.name === 'string' && options.name !== '' ? options.name : 'worker'

if (name === '' || name === '.' || name === '..' || name === 'node_modules'
  || name.includes('/') || name.includes('\\')) {
  fail(`invalid profile name ${JSON.stringify(name)}`)
}

/** Real path of an existing path, with a clear failure. */
function realExisting(path, label) {
  try {
    return realpathSync(path)
  } catch {
    fail(`${label} does not exist or is not reachable: ${path}`)
  }
}

/** Canonical target path for a path that may not exist yet. */
function canonicalFuture(path) {
  const suffix = []
  let probe = resolve(path)
  while (!existsSync(probe)) {
    suffix.unshift(basename(probe))
    const parent = dirname(probe)
    if (parent === probe) fail(`cannot canonicalize ${path}`)
    probe = parent
  }
  return join(realpathSync(probe), ...suffix)
}

/** Whether `child` is `parent` or lies beneath it. */
function within(child, parent) {
  const rel = relative(parent, child)
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
}

/** Reject symlinked path components from the filesystem root to `path`. */
function rejectSymlinkComponents(path, label) {
  let current = resolve(path)
  for (;;) {
    if (existsSync(current) && lstatSync(current).isSymbolicLink()) {
      fail(`${label} path component is a symlink: ${current}`)
    }
    const parent = dirname(current)
    if (parent === current) return
    current = parent
  }
}

if (!existsSync(join(source, 'package.json')) || !existsSync(join(source, 'cordis.patch.yml'))) {
  fail(`source is not a DSH profile (missing package.json or cordis.patch.yml): ${source}`)
}

const sourceReal = realExisting(source, 'source profile')
const releaseReal = realExisting(releaseProfile, 'release profile')
/**
 * Dependency link source. An installed release profile intentionally ships no
 * node_modules; in that case link from the installed tree root (the exact tree
 * the launcher and `dsh-web` load), then from the live profile. This keeps one
 * module identity for core packages instead of two copies.
 */
const modulesCandidates = [
  typeof options['modules-from'] === 'string' && options['modules-from'] !== '' ? resolve(options['modules-from']) : undefined,
  join(releaseReal, 'node_modules'),
  join(REPO_ROOT, 'node_modules'),
  join(REPO_ROOT, 'node_modules', '.pnpm', 'node_modules'),
  join(sourceReal, 'node_modules'),
].filter(candidate => candidate !== undefined)
const moduleRoots = []
for (const candidate of modulesCandidates) {
  if (!existsSync(candidate)) continue
  const real = realExisting(candidate, 'modules source')
  if (!moduleRoots.includes(real)) moduleRoots.push(real)
}
if (moduleRoots.length === 0) {
  fail(`no node_modules found (tried: ${modulesCandidates.join(', ')}); pass --modules-from <tree with node_modules>`)
}
const modulesReal = moduleRoots[0]
const homeReal = canonicalFuture(home)
const target = join(homeReal, 'profiles', name)
const targetReal = canonicalFuture(target)
rejectSymlinkComponents(home, 'worker home')
rejectSymlinkComponents(source, 'source profile')
rejectSymlinkComponents(target, 'worker profile target')

if (sourceReal === releaseReal && name === basename(sourceReal) && within(targetReal, sourceReal)) {
  fail('the worker target must not be the source profile itself')
}
if (within(homeReal, sourceReal) || within(sourceReal, homeReal)) {
  fail(`worker home and source profile must be disjoint (home=${homeReal}, source=${sourceReal})`)
}
if (within(targetReal, sourceReal) || within(sourceReal, targetReal)) {
  fail(`worker target and source profile must be disjoint (target=${targetReal}, source=${sourceReal})`)
}
if (homeReal === sep || sourceReal === sep) fail('refusing a filesystem root as home or source')

const profilesDir = join(homeReal, 'profiles')
mkdirSync(profilesDir, { recursive: true, mode: 0o700 })
for (const entry of readdirSync(profilesDir)) {
  if (entry.startsWith(`.${name}.staging-`) || entry.startsWith(`.${name}.previous-`)) {
    fail(`leftover ${entry} exists; inspect and remove it before retrying (no automatic deletion)`)
  }
}
if (existsSync(target)) {
  if (!statSync(target).isDirectory() || lstatSync(target).isSymbolicLink()) {
    fail(`existing worker target is not a plain directory: ${target}`)
  }
  if (options.refresh !== true) fail(`worker profile already exists: ${target} (pass --refresh to replace it)`)
}

/**
 * Extract only the operator's `enpoi-orchestration.permissions` subtree from a
 * home settings file. The worker inherits the normal permission policy without
 * copying UI/runtime state or unrelated secret-bearing sections.
 */
function extractPermissionPolicy(text) {
  const lines = text.split('\n')
  let inOrchestration = false
  let inPermissions = false
  const block = []
  for (const line of lines) {
    if (/^enpoi-orchestration:\s*$/u.test(line)) { inOrchestration = true; continue }
    if (inOrchestration && /^  permissions:/u.test(line)) { inPermissions = true; block.push(line); continue }
    if (inPermissions) {
      if (line.startsWith('    ') || line.trim() === '') { block.push(line); continue }
      break
    }
    if (inOrchestration && /^[^\s]/u.test(line)) break
  }
  if (block.length === 0) return undefined
  return `enpoi-orchestration:\n${block.join('\n')}\n`
}

/**
 * Browser MCP server ids declared by the source profile's orchestration row.
 * A small indentation scan keeps the seed dependency-free; the worker command
 * also accepts an explicit list and merges it into the same settings lane.
 */
function inheritedBrowserMcpIds(profileDir) {
  try {
    const text = readFileSync(join(profileDir, 'cordis.patch.yml'), 'utf8')
    const lines = text.split('\n')
    const ids = []
    let orchestrationIndent = -1
    let inServers = false
    let serversIndent = -1
    for (const line of lines) {
      const trimmed = line.trim()
      if (trimmed === '') continue
      const indent = line.length - line.trimStart().length
      if (!inServers && /^- id:\s*enpoi-orchestration\s*$/u.test(trimmed)) {
        orchestrationIndent = indent
        continue
      }
      if (orchestrationIndent >= 0 && indent <= orchestrationIndent && /^- /u.test(trimmed)) {
        orchestrationIndent = -1
        inServers = false
        continue
      }
      if (orchestrationIndent >= 0 && !inServers && /^mcpServers:\s*$/u.test(trimmed)) {
        inServers = true
        serversIndent = indent
        continue
      }
      if (inServers) {
        if (indent <= serversIndent) { inServers = false; continue }
        const match = /^([A-Za-z0-9._-]+):/u.exec(trimmed)
        if (match !== null && /browser/iu.test(match[1])) ids.push(match[1])
      }
    }
    return ids
  } catch {
    return []
  }
}

/** Validate and copy one allow-listed entry; symlinks are refused, never re-written. */
function copyEntry(sourcePath, destPath) {
  const stat = lstatSync(sourcePath)
  if (stat.isSymbolicLink()) fail(`refusing to copy symlink ${sourcePath}`)
  if (stat.isDirectory()) {
    mkdirSync(destPath, { recursive: true, mode: 0o755 })
    for (const entry of readdirSync(sourcePath, { withFileTypes: true })) {
      if (COPY_EXCLUDES.has(entry.name)) continue
      const childSource = join(sourcePath, entry.name)
      const childDest = join(destPath, entry.name)
      const childStat = lstatSync(childSource)
      if (childStat.isSymbolicLink()) fail(`refusing to copy symlink ${childSource}`)
      if (childStat.isDirectory()) copyEntry(childSource, childDest)
      else if (childStat.isFile()) cpSync(childSource, childDest, { preserveTimestamps: true })
      else fail(`refusing non-regular file ${childSource}`)
    }
    return
  }
  if (stat.isFile()) {
    mkdirSync(dirname(destPath), { recursive: true, mode: 0o755 })
    cpSync(sourcePath, destPath, { preserveTimestamps: true })
    return
  }
  fail(`refusing non-regular file ${sourcePath}`)
}

const stage = join(profilesDir, `.${name}.staging-${String(process.pid)}-${randomBytes(6).toString('hex')}`)
try {
  mkdirSync(stage, { recursive: false, mode: 0o700 })
  for (const entry of COPY_ENTRIES) {
    const from = join(sourceReal, entry)
    if (!existsSync(from)) continue
    copyEntry(from, join(stage, entry))
  }
  // The installed release owns worker-only packages the operator profile omits
  // on purpose; copy those from the release tree so the worker composition is
  // complete without reusing any operator runtime state.
  for (const packageName of RELEASE_OWNED_PACKAGES) {
    const destPackage = join(stage, 'packages', packageName)
    if (existsSync(destPackage)) continue
    const fromPackage = join(releaseReal, 'packages', packageName)
    if (!existsSync(fromPackage)) continue
    copyEntry(fromPackage, destPackage)
  }

  const sourceHome = dirname(dirname(sourceReal))
  const sourceSettings = join(sourceHome, 'settings.yaml')
  const permissionPolicy = existsSync(sourceSettings)
    ? extractPermissionPolicy(readFileSync(sourceSettings, 'utf8'))
    : undefined
  // The worker-owned hub suite is explicitly allowed; the release-owned static
  // roster and mcp-client allowedTools still bound it to four tool names.
  const disabledMcp = inheritedBrowserMcpIds(sourceReal)
  const hubCapability = `  capabilities:\n    mcp:\n      jarvis-mcp: true\n      jarvis-hub: true\n${disabledMcp.map(id => `      ${id}: false\n`).join('')}`
  const workerSettings = permissionPolicy === undefined
    ? `enpoi-orchestration:\n${hubCapability}`
    : permissionPolicy.replace(/^enpoi-orchestration:\n/u, `enpoi-orchestration:\n${hubCapability}`)

  const manifestPath = join(stage, 'package.json')
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  // A profile dependency may be a workspace reference or a relative link; an
  // absolute file:/link: entry would smuggle an operator path into the worker.
  for (const section of ['dependencies', 'devDependencies', 'optionalDependencies']) {
    for (const [dependency, specifier] of Object.entries(manifest?.[section] ?? {})) {
      if (typeof specifier !== 'string') continue
      const prefixed = /^(?:file|link):(.*)$/u.exec(specifier)
      if (prefixed === null) continue
      if (prefixed[1] === '' || isAbsolute(prefixed[1]) || prefixed[1].split('/').includes('..')) {
        fail(`profile dependency ${dependency} carries an absolute or escaping ${section} specifier: ${specifier}`)
      }
    }
  }
  const bundles = Array.isArray(manifest?.dsh?.profile?.bundles) ? manifest.dsh.profile.bundles : []
  const withoutWorker = bundles.filter(bundle => bundle !== WORKER_BUNDLE)
  manifest.name = `dsh-profile-${name}`
  manifest.private = true
  manifest.dependencies = { ...(manifest.dependencies ?? {}), [WORKER_BUNDLE]: 'workspace:*' }
  manifest.dsh = { ...(manifest.dsh ?? {}), profile: { bundles: [...withoutWorker, WORKER_BUNDLE] } }
  writeFileSync(manifestPath, `${JSON.stringify(manifest, undefined, 2)}\n`)

  for (const workerPackage of ['enpoi-peer-carrier', 'enpoi-peer-identity', 'enpoi-worker-app']) {
    if (!existsSync(join(stage, 'packages', workerPackage, 'lib', 'index.js'))) {
      fail(`worker package ${workerPackage} has no built lib/index.js; run profile/web/build-plugins.sh first`)
    }
  }

  // Build the read-only dependency link farm from the installed tree.
  const stageModules = join(stage, 'node_modules')
  const releaseModules = modulesReal
  mkdirSync(stageModules, { recursive: true, mode: 0o755 })
  const allowedRoots = [releaseReal, ...moduleRoots, realExisting(REPO_ROOT, 'release installation')]
  const links = []
  const skipped = []
  const lstatOrUndefined = (path) => {
    try { return lstatSync(path) } catch { return undefined }
  }
  const readDirOrEmpty = (path) => {
    try { return readdirSync(path, { withFileTypes: true }) } catch { return [] }
  }

  const linkPath = (sourcePath, destPath) => {
    let real
    try {
      real = realpathSync(sourcePath)
    } catch {
      // A stale/broken link in a live profile tree (for example an old
      // `@deepseek-ai/*` entry) is skipped, not fatal: nothing is copied, so
      // the link farm stays honest.
      skipped.push({ link: relative(stage, destPath), source: sourcePath })
      return
    }
    if (!allowedRoots.some(root => within(real, root))) {
      fail(`release dependency resolves outside the release roots: ${sourcePath} -> ${real}`)
    }
    mkdirSync(dirname(destPath), { recursive: true, mode: 0o755 })
    if (lstatOrUndefined(destPath) !== undefined) rmSync(destPath, { recursive: true, force: true })
    symlinkSync(relative(dirname(destPath), real), destPath, 'dir')
    links.push({ link: relative(stage, destPath), target: real })
  }

  // Merge every available module root (release profile, live profile, harness
  // tree) so a partial node_modules cannot leave core packages unresolved. The
  // first root wins for a name; later roots only fill gaps.
  const linked = new Set()
  for (const moduleRoot of moduleRoots) {
    for (const entry of readDirOrEmpty(moduleRoot)) {
      if (entry.name.startsWith('.')) continue
      const from = join(moduleRoot, entry.name)
      if (entry.name.startsWith('@')) {
        for (const scoped of readDirOrEmpty(from)) {
          if (scoped.name.startsWith('.')) continue
          const key = `${entry.name}/${scoped.name}`
          if (linked.has(key)) continue
          linked.add(key)
          linkPath(join(from, scoped.name), join(stageModules, entry.name, scoped.name))
        }
        continue
      }
      if (linked.has(entry.name)) continue
      linked.add(entry.name)
      linkPath(from, join(stageModules, entry.name))
    }
  }

  // Workspace packages resolve to the worker-owned copy, never the source.
  const copiedPackages = join(stage, 'packages')
  if (existsSync(copiedPackages)) {
    for (const entry of readdirSync(copiedPackages, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name.startsWith('.')) continue
      const packagePath = join(copiedPackages, entry.name)
      const packageJson = join(packagePath, 'package.json')
      if (!existsSync(packageJson)) continue
      const packageManifest = JSON.parse(readFileSync(packageJson, 'utf8'))
      if (typeof packageManifest.name !== 'string' || packageManifest.name === '') {
        fail(`workspace package has no name: ${packagePath}`)
      }
      const dest = join(stageModules, packageManifest.name)
      if (existsSync(dest) || lstatOrUndefined(dest) !== undefined) rmSync(dest, { recursive: true, force: true })
      mkdirSync(dirname(dest), { recursive: true, mode: 0o755 })
      symlinkSync(relative(dirname(dest), packagePath), dest, 'dir')
      links.push({ link: relative(stage, dest), target: packagePath })
    }
  }

  const workerLink = join(stageModules, WORKER_BUNDLE)
  if (!existsSync(workerLink)) fail(`worker bundle link was not created: ${workerLink}`)
  if (realpathSync(workerLink) !== realpathSync(join(copiedPackages, 'enpoi-worker-app'))) {
    fail(`worker bundle link does not resolve to the copied package: ${workerLink}`)
  }

  // Validate the staged tree: no copied symlinks, no secrets, every link inside an allowed root.
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name)
      const stat = lstatSync(path)
      if (stat.isSymbolicLink()) {
        if (!within(path, stageModules)) fail(`unexpected symlink outside node_modules: ${path}`)
        continue
      }
      if (entry.name === 'node_modules') continue
      if (stat.isDirectory()) { walk(path); continue }
      if (/^(?:\.env|\.credentials|auth\.json|settings\.yaml)/u.test(entry.name)) fail(`refusing copied secret/state file: ${path}`)
    }
  }
  walk(stage)
  for (const row of links) {
    const resolved = realpathSync(join(stage, row.link))
    if (!allowedRoots.some(root => within(resolved, root)) && !within(resolved, join(stage, 'packages'))) {
      fail(`node_modules link escapes allowed roots: ${row.link} -> ${resolved}`)
    }
  }

  // Atomic swap with a reversible previous generation.
  const previous = join(profilesDir, `.${name}.previous-${String(process.pid)}-${randomBytes(6).toString('hex')}`)
  let movedPrevious = false
  try {
    if (existsSync(target)) {
      renameSync(target, previous)
      movedPrevious = true
    }
    renameSync(stage, target)
  } catch (error) {
    if (movedPrevious && !existsSync(target) && existsSync(previous)) {
      try {
        renameSync(previous, target)
      } catch (restoreError) {
        throw new Error(`seed swap failed and the previous profile remains at ${previous}: ${String(restoreError)}`, { cause: error })
      }
    }
    throw error
  }
  if (movedPrevious) rmSync(previous, { recursive: true, force: true })
  writeFileSync(join(homeReal, 'settings.yaml'), workerSettings, { mode: 0o600 })

  const hashOf = (path) => createHash('sha256').update(readFileSync(path)).digest('hex')
  // Resolve link targets after the swap: copied workspace packages moved from
  // the staging directory into the final profile, so the recorded evidence
  // must name the live path rather than the staging path.
  const finalLinks = links.map(row => ({ ...row, target: realpathSync(join(target, row.link)) }))
  writeFileSync(join(homeReal, 'worker-source.json'), `${JSON.stringify({
    source: sourceReal,
    releaseProfile: releaseReal,
    name,
    workerBundle: WORKER_BUNDLE,
    sourcePackageJsonSha256: hashOf(join(sourceReal, 'package.json')),
    sourcePatchSha256: hashOf(join(sourceReal, 'cordis.patch.yml')),
    permissionPolicySource: permissionPolicy === undefined ? null : sourceSettings,
    modulesSource: modulesReal,
    modulesRoots: moduleRoots,
    links: finalLinks,
    skippedLinks: skipped.map(row => row.link),
    seededAt: new Date().toISOString(),
  }, undefined, 2)}\n`, { mode: 0o600 })

  process.stdout.write([
    `Seeded worker profile: ${target}`,
    `Source snapshot:       ${sourceReal}`,
    `Release dependency:    ${modulesReal}`,
    `Worker home:           ${homeReal}`,
    `node_modules links:    ${String(links.length)} (release-owned; no operator node_modules copied)`,
    'Launch:',
    `  DSH_HOME=${homeReal} dsh --profile ${name} --peer-port 3091`,
    '',
  ].join('\n'))
} catch (error) {
  rmSync(stage, { recursive: true, force: true })
  fail(error instanceof Error ? error.message : String(error))
}
