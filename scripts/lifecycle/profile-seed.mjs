/**
 * Cross-platform profile seed/refresh for the lifecycle engine.
 *
 * Mirrors the profile-seeding contract of `scripts/install.sh` (`copy_profile_tree`,
 * `seed_profile_home`, `merge_profile_package_json`) so a fresh Windows install
 * seeds `$DSH_HOME/profiles/web` from the shipped `harness/<version>/profile/web`
 * tree instead of falling back to the bare upstream template.
 *
 * Seed (no live `package.json`):
 *   - copy every shipped file/dir (excluded paths filtered, symlinks dereferenced)
 *   - record the SHA-256 of every seeded file in `<profile>/.shipped-files.tsv`
 *   - copy the shipped `node_modules` tree symlink-free (release-owned packages)
 *   - seed `$DSH_HOME/settings.yaml`, `$DSH_HOME/skins`, and
 *     `$DSH_HOME/skin-center-active.json` only when absent
 *
 * Refresh (live `package.json` exists):
 *   - never touch `cordis.patch.yml`, `settings.yaml`, `providers.yaml`,
 *     `device-patches/`, `fresh-settings.yaml`, `presets/`, `systemd/`
 *   - seed `pnpm-lock.yaml` / `pnpm-workspace.yaml` only when absent
 *   - merge shipped `package.json` dependency maps and `dsh.profile.bundles`
 *     additively (shipped keys added/updated, operator-only keys preserved)
 *   - replace other shipped files only when the live bytes still match the
 *     recorded shipped default (`.shipped-files.tsv`) or the path is a
 *     generated build output (`generated-paths.txt`); keep operator edits and
 *     park the updated shipped copy beside them
 *   - sync shipped `node_modules` packages (new/updated) while keeping
 *     operator-installed packages
 *   - seed the home files only when absent
 *
 * The function never throws: the returned result records `ok`, `mode`, and
 * any per-step error so the caller can report it without aborting a switch.
 */
import crypto from 'node:crypto'
import fsDefault from 'node:fs'
import path from 'node:path'
import { exists, mkdirp, rmWithRetry, writeFileAtomic } from './adapters/fs.mjs'

export const SHIPPED_MANIFEST = '.shipped-files.tsv'
export const EXCLUDED_PACKAGE_DIRS = ['enpoi-jarvis-worker', 'enpoi-job-guard', 'enpoi-worker-credentials']
export const EXCLUDED_PACKAGE_NAMES = ['dsh-enpoi-jarvis-worker', 'dsh-enpoi-job-guard', 'dsh-enpoi-worker-credentials']

const DEFAULT_GENERATED_PATTERNS = [
  'lib', 'lib/*', '*/lib', '*/lib/*', '*.tsbuildinfo', '.bundle-fingerprints.json', '.pnpm-deps.hash', '.dsh-foreign-links',
]
const REFRESH_PRESERVED_FILES = new Set(['cordis.patch.yml', 'package.json'])
const REFRESH_SEED_IF_ABSENT = new Set(['pnpm-lock.yaml', 'pnpm-workspace.yaml'])
const NODE_MODULES_SKIP = new Set(['.bin', '.pnpm', '.modules.yaml', '.pnpm-workspace-state-v1.json'])
const DEPENDENCY_MAPS = ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies']

function sha256(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex')
}

function hashFile(fsImpl, file) {
  return sha256(fsImpl.readFileSync(file))
}

function isFile(fsImpl, file) {
  try { return fsImpl.lstatSync(file).isFile() } catch { return false }
}

function isDirectory(fsImpl, dir) {
  try {
    const stat = fsImpl.statSync(dir)
    return stat.isDirectory()
  } catch { return false }
}

function lstatSafe(fsImpl, target) {
  try { return fsImpl.lstatSync(target) } catch { return undefined }
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** Excluded relative paths, matching `copy_profile_tree` in scripts/install.sh. */
export function isExcludedProfilePath(rel) {
  if (rel === '' || rel === '.') return false
  const segments = rel.split('/')
  if (segments.includes('.git') || segments.includes('node_modules')) return true
  if (segments[0].startsWith('.backup-')) return true
  if (rel === 'settings.yaml' || rel === 'fresh-settings.yaml' || rel === SHIPPED_MANIFEST || rel === '.shipped-defaults.json') return true
  if (rel === 'device-patches' || rel.startsWith('device-patches/')) return true
  if (rel === 'presets' || rel.startsWith('presets/')) return true
  if (rel === 'systemd' || rel.startsWith('systemd/')) return true
  if (rel === 'docs/serverlocal' || rel.startsWith('docs/serverlocal/')) return true
  for (const pkg of EXCLUDED_PACKAGE_DIRS) {
    if (rel === `packages/${pkg}` || rel.startsWith(`packages/${pkg}/`)) return true
  }
  return false
}

/**
 * Walk a tree in one place, dereferencing symlinks and skipping cycles.
 *
 * Below a followed directory link, nested `node_modules` are skipped (the same
 * rule as `pack-windows-release.mjs`): workspace packages link to each other,
 * so following those links revisits the same packages along every dependency
 * path, which grows exponentially. The hoisted tree resolves them upward.
 */
function walkDeref(fsImpl, root, visit, options = {}) {
  const ancestors = new Set()
  const walk = (abs, rel, linked) => {
    if (linked && rel !== '' && path.basename(abs) === 'node_modules') return
    if (rel !== '' && options.skip !== undefined && options.skip(rel)) return
    let stat
    try { stat = fsImpl.lstatSync(abs) } catch { return }
    let real = abs
    if (stat.isSymbolicLink()) {
      try {
        real = fsImpl.realpathSync(abs)
        stat = fsImpl.statSync(real)
      } catch {
        return
      }
      linked = true
    }
    if (stat.isDirectory()) {
      let key
      try { key = fsImpl.realpathSync(real) } catch { key = path.resolve(real) }
      if (ancestors.has(key)) return
      ancestors.add(key)
      visit({ rel, kind: 'dir', abs, real })
      let names = []
      try { names = fsImpl.readdirSync(abs).sort() } catch { names = [] }
      for (const name of names) walk(path.join(abs, name), rel === '' ? name : `${rel}/${name}`, linked)
      ancestors.delete(key)
      return
    }
    if (stat.isFile()) visit({ rel, kind: 'file', abs, real })
  }
  walk(root, '', options.linkedRoot === true)
}

function globToRegExp(pattern) {
  const escaped = pattern
    .replace(/[.+^${}()|[\]\\]/gu, '\\$&')
    .replace(/\*/gu, '.*')
    .replace(/\?/gu, '.')
  return new RegExp(`^${escaped}$`, 'u')
}

function readGeneratedPatterns(fsImpl, shippedDir) {
  const patterns = []
  const file = path.join(shippedDir, 'generated-paths.txt')
  try {
    for (const raw of fsImpl.readFileSync(file, 'utf8').split(/\r?\n/u)) {
      const line = raw.split('#')[0].trim()
      if (line !== '') patterns.push(globToRegExp(line))
    }
  } catch { /* no manifest: historical defaults apply */ }
  if (patterns.length === 0) return DEFAULT_GENERATED_PATTERNS.map(globToRegExp)
  return patterns
}

function readManifest(fsImpl, liveDir) {
  const map = new Map()
  let text
  try { text = fsImpl.readFileSync(path.join(liveDir, SHIPPED_MANIFEST), 'utf8') } catch { return map }
  for (const line of text.split(/\r?\n/u)) {
    const tab = line.indexOf('\t')
    if (tab <= 0) continue
    const hash = line.slice(0, tab)
    const rel = line.slice(tab + 1)
    if (hash !== '' && rel !== '') map.set(rel, hash)
  }
  return map
}

function uniqueBackupPath(fsImpl, base) {
  if (lstatSafe(fsImpl, base) === undefined) return base
  for (let index = 1; index < 1000; index += 1) {
    const candidate = `${base}-${String(index)}`
    if (lstatSafe(fsImpl, candidate) === undefined) return candidate
  }
  return `${base}-${String(process.pid)}`
}

function copyFileFromReal(fsImpl, sourceReal, destination) {
  mkdirp(path.dirname(destination), { fs: fsImpl })
  fsImpl.copyFileSync(sourceReal, destination)
}

function removePath(fsImpl, target) {
  const stat = lstatSafe(fsImpl, target)
  if (stat === undefined) return
  if (stat.isSymbolicLink()) {
    try {
      fsImpl.unlinkSync(target)
    } catch {
      try { fsImpl.rmSync(target, { recursive: false, force: true }) } catch { fsImpl.rmdirSync(target) }
    }
    return
  }
  rmWithRetry(target, { fs: fsImpl })
}

/**
 * Dereference-copy a directory/file tree to `destination` (replaces it).
 * Nested `node_modules` below a followed link are skipped, as in `walkDeref`.
 */
export function copyTreeDeref(source, destination, options = {}) {
  const fsImpl = options.fs ?? fsDefault
  removePath(fsImpl, destination)
  const stats = { files: 0, directories: 0 }
  const ancestors = new Set()
  const copy = (abs, rel, linked) => {
    if (linked && rel !== '' && path.basename(abs) === 'node_modules') return
    let stat
    try { stat = fsImpl.lstatSync(abs) } catch { return }
    let real = abs
    if (stat.isSymbolicLink()) {
      try {
        real = fsImpl.realpathSync(abs)
        stat = fsImpl.statSync(real)
      } catch { return }
      linked = true
    }
    const target = rel === '' ? destination : path.join(destination, ...rel.split('/'))
    if (stat.isDirectory()) {
      let key
      try { key = fsImpl.realpathSync(real) } catch { key = path.resolve(real) }
      if (ancestors.has(key)) return
      ancestors.add(key)
      mkdirp(target, { fs: fsImpl })
      stats.directories += 1
      let names = []
      try { names = fsImpl.readdirSync(abs).sort() } catch { names = [] }
      for (const name of names) copy(path.join(abs, name), rel === '' ? name : `${rel}/${name}`, linked)
      ancestors.delete(key)
      return
    }
    if (stat.isFile()) {
      copyFileFromReal(fsImpl, real, target)
      stats.files += 1
    }
  }
  copy(source, '', false)
  return stats
}

/** Content digest of a file or directory tree (dereferencing symlinks). */
function treeDigest(fsImpl, target) {
  let stat = lstatSafe(fsImpl, target)
  if (stat === undefined) return undefined
  let rootPath = target
  const linkedRoot = stat.isSymbolicLink()
  if (linkedRoot) {
    try {
      rootPath = fsImpl.realpathSync(target)
      stat = fsImpl.statSync(rootPath)
    } catch { return undefined }
  }
  if (stat.isFile()) return hashFile(fsImpl, rootPath)
  if (!stat.isDirectory()) return undefined
  const parts = []
  walkDeref(fsImpl, rootPath, (entry) => {
    if (entry.rel === '') return
    if (entry.kind === 'dir') parts.push(`d\u0000${entry.rel}`)
    else parts.push(`f\u0000${entry.rel}\u0000${hashFile(fsImpl, entry.real)}`)
  }, { linkedRoot })
  return sha256(Buffer.from(parts.join('\n'), 'utf8'))
}

/**
 * Additively merge a shipped profile manifest into a live one.
 * Shipped dependency keys are added/updated; live-only keys stay. Shipped
 * `dsh.profile.bundles` entries are appended when missing; live order and
 * custom entries are preserved and an absent live list adopts the shipped one.
 */
export function mergeProfileManifest(shipped, live) {
  const merged = { ...live }
  const added = []
  const updated = []
  const kept = []
  if (isPlainObject(shipped) && isPlainObject(live)) {
    for (const map of DEPENDENCY_MAPS) {
      const shippedMap = isPlainObject(shipped[map]) ? shipped[map] : {}
      const liveMap = isPlainObject(live[map]) ? live[map] : undefined
      const shippedKeys = Object.keys(shippedMap)
      if (shippedKeys.length === 0 && liveMap === undefined) continue
      const mergedMap = { ...(liveMap ?? {}) }
      for (const key of shippedKeys) {
        if (liveMap === undefined || !(key in liveMap)) added.push(`${map}:${key}`)
        else if (liveMap[key] !== shippedMap[key]) updated.push(`${map}:${key}`)
        mergedMap[key] = shippedMap[key]
      }
      for (const key of Object.keys(liveMap ?? {})) if (!(key in shippedMap)) kept.push(`${map}:${key}`)
      merged[map] = mergedMap
    }
  }
  const bundlesAdded = []
  let bundlesAdopted = false
  let bundlesNote = ''
  const shippedBundles = isPlainObject(shipped?.dsh?.profile) && Array.isArray(shipped.dsh.profile.bundles)
    ? shipped.dsh.profile.bundles
    : []
  const liveDsh = live?.dsh
  const liveProfile = isPlainObject(liveDsh) ? liveDsh.profile : undefined
  const liveBundles = isPlainObject(liveProfile) && Array.isArray(liveProfile.bundles) ? liveProfile.bundles : null
  if (shippedBundles.length > 0) {
    if (liveBundles !== null) {
      const seen = new Set(liveBundles)
      for (const name of shippedBundles) {
        if (typeof name !== 'string' || seen.has(name)) continue
        seen.add(name)
        bundlesAdded.push(name)
      }
      if (bundlesAdded.length > 0) {
        merged.dsh = { ...liveDsh, profile: { ...liveProfile, bundles: [...liveBundles, ...bundlesAdded] } }
      }
    } else if (liveDsh !== undefined && !isPlainObject(liveDsh)) {
      bundlesNote = 'bundles:kept (live dsh is not an object)'
    } else if (liveProfile !== undefined && !isPlainObject(liveProfile)) {
      bundlesNote = 'bundles:kept (live dsh.profile is not an object)'
    } else if (liveProfile?.bundles !== undefined) {
      bundlesNote = 'bundles:kept (live dsh.profile.bundles is not an array)'
    } else {
      merged.dsh = {
        ...(isPlainObject(liveDsh) ? liveDsh : {}),
        profile: { ...(isPlainObject(liveProfile) ? liveProfile : {}), bundles: [...shippedBundles] },
      }
      bundlesAdopted = true
    }
  }
  const changed = `${JSON.stringify(merged, null, 2)}\n` !== `${JSON.stringify(live, null, 2)}\n`
  return { manifest: merged, changed, added, updated, kept, bundlesAdded, bundlesAdopted, bundlesNote }
}

/**
 * Record what a profile refresh is about to replace, so a rolled-back update
 * can start the old harness with its own plugins.
 * @param {string} dir - scratch directory for the previous bytes.
 * @param {object} options - `{ fs? }`
 * @returns `{ note(destination), restore(), discard() }`; `restore` returns the failures.
 */
export function createProfileUndo(dir, options = {}) {
  const fsImpl = options.fs ?? fsDefault
  const entries = new Map()
  return {
    note(destination) {
      if (entries.has(destination)) return
      const saved = path.join(dir, String(entries.size))
      const present = exists(destination, { fs: fsImpl })
      if (present) {
        mkdirp(dir, { fs: fsImpl })
        if (isDirectory(fsImpl, destination)) copyTreeDeref(destination, saved, { fs: fsImpl })
        else fsImpl.copyFileSync(destination, saved)
      }
      entries.set(destination, present ? saved : undefined)
    },
    restore() {
      const failed = []
      for (const [destination, saved] of [...entries].reverse()) {
        try {
          if (saved === undefined || isDirectory(fsImpl, saved)) removePath(fsImpl, destination)
          if (saved === undefined) continue
          if (isDirectory(fsImpl, saved)) copyTreeDeref(saved, destination, { fs: fsImpl })
          else copyFileFromReal(fsImpl, saved, destination)
        } catch (error) {
          failed.push({ path: destination, error: error instanceof Error ? error.message : String(error) })
        }
      }
      return failed
    },
    discard() { removePath(fsImpl, dir) },
  }
}

function copyProfileTree(fsImpl, shippedDir, liveDir, mode, options) {
  const stats = { copied: 0, upgraded: 0, kept: 0, parked: 0, generated: 0 }
  const previous = mode === 'refresh' ? readManifest(fsImpl, liveDir) : new Map()
  const generated = readGeneratedPatterns(fsImpl, shippedDir)
  const isGenerated = (rel) => generated.some(pattern => pattern.test(rel))
  const previousShipped = options.previousShippedDir
  const next = []
  mkdirp(liveDir, { fs: fsImpl })

  const entries = []
  walkDeref(fsImpl, shippedDir, (entry) => { if (entry.rel !== '') entries.push(entry) }, { skip: isExcludedProfilePath })
  entries.sort((left, right) => left.rel.localeCompare(right.rel))

  for (const entry of entries) {
    const rel = entry.rel
    const destination = path.join(liveDir, ...rel.split('/'))
    if (entry.kind === 'dir') {
      mkdirp(destination, { fs: fsImpl })
      continue
    }
    if (mode === 'refresh') {
      if (REFRESH_PRESERVED_FILES.has(rel)) continue
      if (REFRESH_SEED_IF_ABSENT.has(rel) && isFile(fsImpl, destination)) continue
    }
    const want = hashFile(fsImpl, entry.real)
    options.undo?.note(destination)
    if (mode === 'refresh' && isFile(fsImpl, destination)) {
      const have = hashFile(fsImpl, destination)
      if (have !== want) {
        if (isGenerated(rel)) {
          copyFileFromReal(fsImpl, entry.real, destination)
          stats.generated += 1
          options.log(`profile refresh: replaced generated ${rel}`)
        } else {
          let base = previous.get(rel)
          if (base === undefined && typeof previousShipped === 'string' && previousShipped !== '') {
            const prior = path.join(previousShipped, ...rel.split('/'))
            try { base = hashFile(fsImpl, prior) } catch { base = undefined }
          }
          if (base !== undefined && have === base) {
            copyFileFromReal(fsImpl, entry.real, destination)
            stats.upgraded += 1
            options.log(`profile refresh: upgraded ${rel} (shipped default changed)`)
          } else {
            const backup = uniqueBackupPath(fsImpl, `${destination}.dsh-shipped-${options.stamp}`)
            options.undo?.note(backup)
            try {
              copyFileFromReal(fsImpl, entry.real, backup)
              stats.parked += 1
            } catch { /* parking is advisory */ }
            stats.kept += 1
            options.warn(`profile refresh: ${destination} has local edits and was kept; the updated ${rel} is at ${backup}`)
          }
        }
      }
    } else {
      copyFileFromReal(fsImpl, entry.real, destination)
      stats.copied += 1
    }
    next.push({ hash: want, rel })
  }

  next.sort((left, right) => left.rel.localeCompare(right.rel))
  const content = next.length === 0 ? '' : `${next.map(entry => `${entry.hash}\t${entry.rel}`).join('\n')}\n`
  options.undo?.note(path.join(liveDir, SHIPPED_MANIFEST))
  writeFileAtomic(path.join(liveDir, SHIPPED_MANIFEST), content, { fs: fsImpl, pid: options.pid })
  return stats
}

function seedProfileHome(fsImpl, shippedDir, dshHome, options) {
  const stats = { homeSeeded: [] }
  const seedFileOnce = (source, destination) => {
    if (!isFile(fsImpl, source)) return
    if (exists(destination, { fs: fsImpl })) return
    mkdirp(path.dirname(destination), { fs: fsImpl })
    fsImpl.copyFileSync(source, destination)
    stats.homeSeeded.push(destination)
    options.log(`seeded ${destination}`)
  }
  const settingsTarget = path.join(dshHome, 'settings.yaml')
  const settingsImported = `${settingsTarget}.imported`
  const settingsAlreadyHandled = exists(settingsImported, { fs: fsImpl })
  if (options.mode !== 'refresh' && !settingsAlreadyHandled) {
    seedFileOnce(path.join(shippedDir, 'fresh-settings.yaml'), settingsTarget)
  }
  const shippedSkins = path.join(shippedDir, 'skins')
  if (isDirectory(fsImpl, shippedSkins)) {
    walkDeref(fsImpl, shippedSkins, (entry) => {
      if (entry.rel === '' || entry.kind !== 'file') return
      seedFileOnce(entry.real, path.join(dshHome, 'skins', ...entry.rel.split('/')))
    })
  }
  seedFileOnce(path.join(shippedDir, 'skin-center-active.json'), path.join(dshHome, 'skin-center-active.json'))
  return stats
}

function syncNodeModules(fsImpl, liveDir, shippedDir, mode, options) {
  const stats = { nodeModulesAdded: 0, nodeModulesUpdated: 0, nodeModulesUnchanged: 0, workersSkipped: 0 }
  const shippedNm = path.join(shippedDir, 'node_modules')
  if (!isDirectory(fsImpl, shippedNm)) return stats
  const liveNm = path.join(liveDir, 'node_modules')
  mkdirp(liveNm, { fs: fsImpl })

  const packages = []
  let names = []
  try { names = fsImpl.readdirSync(shippedNm).sort() } catch { names = [] }
  for (const name of names) {
    if (name.startsWith('.') || NODE_MODULES_SKIP.has(name)) continue
    if (name.startsWith('@')) {
      let children = []
      try { children = fsImpl.readdirSync(path.join(shippedNm, name)).sort() } catch { children = [] }
      for (const child of children) {
        const full = `${name}/${child}`
        if (EXCLUDED_PACKAGE_NAMES.includes(full)) { stats.workersSkipped += 1; continue }
        packages.push(full)
      }
      continue
    }
    if (EXCLUDED_PACKAGE_NAMES.includes(name)) { stats.workersSkipped += 1; continue }
    packages.push(name)
  }

  for (const pkg of packages) {
    const source = path.join(shippedNm, ...pkg.split('/'))
    const destination = path.join(liveNm, ...pkg.split('/'))
    const want = treeDigest(fsImpl, source)
    if (want === undefined) continue
    if (exists(destination, { fs: fsImpl })) {
      const have = treeDigest(fsImpl, destination)
      if (have === want) {
        stats.nodeModulesUnchanged += 1
        continue
      }
      options.undo?.note(destination)
      removePath(fsImpl, destination)
      copyTreeDeref(source, destination, { fs: fsImpl })
      stats.nodeModulesUpdated += 1
      options.log(`profile ${mode}: updated node_modules/${pkg}`)
    } else {
      options.undo?.note(destination)
      copyTreeDeref(source, destination, { fs: fsImpl })
      stats.nodeModulesAdded += 1
      options.log(`profile ${mode}: seeded node_modules/${pkg}`)
    }
  }
  return stats
}

function mergeLivePackageJson(fsImpl, shippedDir, liveDir, options) {
  const shippedPath = path.join(shippedDir, 'package.json')
  const livePath = path.join(liveDir, 'package.json')
  let shipped
  try {
    shipped = JSON.parse(fsImpl.readFileSync(shippedPath, 'utf8'))
  } catch (error) {
    return { ok: false, error: `cannot parse shipped manifest ${shippedPath}: ${error instanceof Error ? error.message : String(error)}` }
  }
  let live
  try {
    live = JSON.parse(fsImpl.readFileSync(livePath, 'utf8'))
  } catch (error) {
    return { ok: false, error: `cannot parse live manifest ${livePath}: ${error instanceof Error ? error.message : String(error)}` }
  }
  const merged = mergeProfileManifest(shipped, live)
  if (merged.changed) {
    options.undo?.note(livePath)
    writeFileAtomic(livePath, `${JSON.stringify(merged.manifest, null, 2)}\n`, { fs: fsImpl, pid: options.pid })
    const counts = [
      `${String(merged.added.length)} added`,
      `${String(merged.updated.length)} updated`,
      `${String(merged.kept.length)} user-only kept`,
    ]
    if (merged.bundlesAdded.length > 0) counts.push(`${String(merged.bundlesAdded.length)} bundle(s) added`)
    if (merged.bundlesAdopted) counts.push(`${String(merged.manifest.dsh.profile.bundles.length)} bundle(s) adopted`)
    options.log(`profile package.json merge: ${counts.join(', ')}`)
  }
  return { ok: true, ...merged }
}

function stampFor(now) {
  return new Date(now).toISOString().replace(/\.\d+Z$/u, '').replace(/[-:]/gu, '').replace('T', '-')
}

/**
 * Seed or refresh `$DSH_HOME/profiles/web` from a shipped profile tree.
 * @param {object} options - `{ shippedDir, dshHome, liveDir?, previousShippedDir?, fs?, log?, warn?, now?, pid?, skip?, skipProfileSeed? }`
 * @returns `{ ok, mode, skipped, ...stats, errors? }`
 */
export function seedOrRefreshProfile(options = {}) {
  if (options.skip === true || options.skipProfileSeed === true) {
    return { ok: true, skipped: true, mode: null, reason: 'skipProfileSeed' }
  }
  const fsImpl = options.fs ?? fsDefault
  const log = options.log ?? (() => {})
  const warn = options.warn ?? log
  const dshHome = options.dshHome
  if (typeof dshHome !== 'string' || dshHome === '') {
    return { ok: false, skipped: true, mode: null, error: 'profile seed: dshHome is required' }
  }
  const shippedDir = options.shippedDir
  if (typeof shippedDir !== 'string' || shippedDir === '' || !isFile(fsImpl, path.join(shippedDir, 'package.json'))) {
    return { ok: true, skipped: true, mode: null, reason: 'no shipped profile tree' }
  }
  try {
    const liveDir = typeof options.liveDir === 'string' && options.liveDir !== ''
      ? options.liveDir
      : path.join(dshHome, 'profiles', 'web')
    const mode = isFile(fsImpl, path.join(liveDir, 'package.json')) ? 'refresh' : 'seed'
    const stamp = options.stamp ?? stampFor(options.now ?? Date.now())
    const pid = options.pid ?? process.pid
    const context = { ...options, stamp, pid, log, warn }
    const result = { ok: true, skipped: false, mode, shippedDir, liveDir }
    log(`profile ${mode}: ${liveDir}`)
    Object.assign(result, copyProfileTree(fsImpl, shippedDir, liveDir, mode, context))
    if (mode === 'refresh') {
      const merge = mergeLivePackageJson(fsImpl, shippedDir, liveDir, context)
      if (!merge.ok) {
        result.errors = [...(result.errors ?? []), merge.error]
        result.ok = false
        warn(merge.error)
      } else {
        result.packagesAdded = merge.added
        result.packagesUpdated = merge.updated
        result.packagesKept = merge.kept
        result.bundlesAdded = merge.bundlesAdded
        result.bundlesAdopted = merge.bundlesAdopted
        if (merge.bundlesNote !== '') result.bundlesNote = merge.bundlesNote
      }
    }
    Object.assign(result, seedProfileHome(fsImpl, shippedDir, dshHome, { ...context, mode }))
    Object.assign(result, syncNodeModules(fsImpl, liveDir, shippedDir, mode, context))
    return result
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    warn(`profile seed failed: ${message}`)
    return { ok: false, skipped: false, mode: null, error: `profile seed failed: ${message}` }
  }
}
