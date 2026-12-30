#!/usr/bin/env node
/**
 * Content fingerprints for the profile's prebuilt enpoi-* plugin bundles.
 *
 * The profile ships `lib/index.js` inside a self-contained release, but source
 * checkouts do not have trustworthy mtimes: a checkout can give every file the
 * same timestamp, and a source edit can preserve the old one. This helper
 * therefore hashes the build inputs and the built bundle instead of comparing
 * times.
 *
 * One map lives at `<profile-root>/.bundle-fingerprints.json`:
 *
 *   {
 *     "version": 1,
 *     "packages": {
 *       "enpoi-one": {
 *         "sourceInputs": "<sha256>",
 *         "outputSha": "<sha256>",
 *         "buildFlags": "<sha256>",
 *         "typesSha": "<sha256>"   // only for declaration producers
 *       }
 *     }
 *   }
 *
 * `sourceInputs` covers the package's `src/**` TypeScript/JavaScript/JSON
 * files plus `package.json` and `tsconfig.json`, hashed in sorted relative-path
 * order. Files of sibling plugins that the bundle inlines through relative
 * imports are hashed as well. Declaration producers (`scripts.build:types`) additionally hash their
 * `scripts` tree `.mjs` build helper. Root runtime data JSON is not part of the
 * bundle, so editing it does not force a pointless rebuild. `outputSha` is the
 * SHA-256 of `lib/index.js`. `buildFlags` is the SHA-256 of the canonical
 * esbuild argv printed by `flags`; the build script consumes that same list,
 * keeping the fingerprint and the actual compiler invocation on one source of
 * truth.
 *
 * `typesSha` is present only when a package both opts into declarations and
 * exports a `types` target. It covers every emitted `lib` declaration, so a
 * changed declaration forces a rebuild even when `lib/index.js` is unchanged.
 * Entries written before declaration fingerprints existed stay valid for
 * ordinary plugins; a producer without `typesSha` is rebuilt once, which is
 * the expected packaging change.
 *
 * A prebuilt bundle may be skipped only when every recorded value matches the
 * files on disk. Missing entries always request a build, so a source checkout
 * or an older install can never silently keep a stale bundle. Release builds
 * set `FORCE_BUILD=1` in `profile/web/build-plugins.sh` to regenerate this map
 * for every package before the artifact is staged.
 *
 * Source symlinks under `src` are rejected rather than silently skipped: a
 * link can point outside the package, and esbuild may follow it while this
 * hash could not describe the target safely.
 *
 * Usage:
 *   node profile-bundle-fingerprint.mjs flags
 *   node profile-bundle-fingerprint.mjs source-hash <profile-root> <package>
 *   node profile-bundle-fingerprint.mjs check <profile-root> <package>
 *   node profile-bundle-fingerprint.mjs record <profile-root> <package> [expected-source-inputs]
 *
 * `check` exits 0 when verified, 3 when the bundle must be rebuilt, and 2 on a
 * usage/helper error. This module has no dependencies and never writes outside
 * the profile root.
 */
import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, extname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

/** Fingerprint file at the profile root. */
export const FINGERPRINT_FILE = '.bundle-fingerprints.json'
/** Schema version written into the fingerprint file. */
export const FINGERPRINT_VERSION = 1
/** Canonical esbuild arguments shared by the build script and the hashes. */
export const BUILD_FLAGS = Object.freeze([
  'src/index.ts',
  '--bundle',
  '--format=esm',
  '--platform=node',
  '--target=node22',
  '--external:@deepseek-ai/*',
  '--external:schemastery',
  '--external:dsh-enpoi-*',
])

const SOURCE_EXTENSIONS = new Set(['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs', '.json'])
const SCRIPT_EXTENSIONS = new Set(['.mjs'])
const ROOT_INPUT_FILES = ['package.json', 'tsconfig.json']
const SKIPPED_SOURCE_DIRS = new Set(['node_modules', '.git'])
const MAX_SOURCE_DEPTH = 16

function sha256(value) {
  return createHash('sha256').update(value).digest('hex')
}

function regularFile(path) {
  try {
    return statSync(path).isFile()
  } catch {
    return false
  }
}

/** Read one package manifest, or an empty object when it is absent/unreadable. */
function packageManifest(packageDir) {
  try {
    return JSON.parse(readFileSync(join(resolve(packageDir), 'package.json'), 'utf8'))
  } catch {
    return {}
  }
}

/** Whether one package opts into declaration emit through its manifest build:types script. */
export function isDeclarationProducer(packageDir) {
  const scripts = packageManifest(packageDir).scripts
  return scripts !== null && typeof scripts === 'object' && typeof scripts['build:types'] === 'string'
}

/** The declaration target one package exports, when it publishes types. */
export function declaredTypesTarget(packageDir) {
  const manifest = packageManifest(packageDir)
  const rootExport = manifest.exports?.['.']
  if (rootExport !== null && typeof rootExport === 'object' && typeof rootExport.types === 'string') return rootExport.types
  return typeof manifest.types === 'string' ? manifest.types : undefined
}

/** Whether one declared types target exists and carries declaration content. */
function declarationTargetValid(packageDir, typesTarget) {
  const path = join(resolve(packageDir), typesTarget)
  try {
    const info = statSync(path)
    return info.isFile() && info.size > 0
  } catch {
    return false
  }
}

/** Collect every emitted declaration under lib, sorted by package-relative path. */
function declarationFilesIn(directory, packageRoot, found, depth) {
  if (depth > MAX_SOURCE_DEPTH) {
    throw new Error(`declaration tree exceeds ${MAX_SOURCE_DEPTH} levels below ${packageRoot}`)
  }
  const entries = readdirSync(directory, { withFileTypes: true }).sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0))
  for (const entry of entries) {
    const path = join(directory, entry.name)
    if (entry.isSymbolicLink()) {
      const input = relative(packageRoot, path).split(sep).join('/')
      throw new Error(`declaration symlink is not supported (refusing to hash an unverifiable artifact): ${input}`)
    }
    if (entry.isDirectory()) {
      declarationFilesIn(path, packageRoot, found, depth + 1)
      continue
    }
    if (entry.isFile() && entry.name.endsWith('.d.ts')) found.add(relative(packageRoot, path).split(sep).join('/'))
  }
}

/**
 * SHA-256 of a package's emitted declarations, or null when it publishes none.
 * @param {string} packageDir plugin package directory
 * @returns {string | null} lowercase hex digest
 */
export function declarationDigest(packageDir) {
  const root = resolve(packageDir)
  const lib = join(root, 'lib')
  if (!existsSync(lib) || !statSync(lib).isDirectory()) return null
  const found = new Set()
  declarationFilesIn(lib, root, found, 0)
  if (found.size === 0) return null
  const hash = createHash('sha256')
  hash.update(`dsh-profile-bundle-declarations-v${FINGERPRINT_VERSION}\0`)
  for (const file of [...found].sort()) {
    const data = readFileSync(join(root, file))
    hash.update(`${Buffer.byteLength(file)}:${file}\0`)
    hash.update(`${data.length}\0`)
    hash.update(data)
  }
  return hash.digest('hex')
}

function sourceFilesIn(directory, packageRoot, found, depth, extensions = SOURCE_EXTENSIONS) {
  if (depth > MAX_SOURCE_DEPTH) {
    throw new Error(`source tree exceeds ${MAX_SOURCE_DEPTH} levels below ${packageRoot}`)
  }
  const entries = readdirSync(directory, { withFileTypes: true }).sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0))
  for (const entry of entries) {
    const path = join(directory, entry.name)
    if (entry.isSymbolicLink()) {
      const input = relative(packageRoot, path).split(sep).join('/')
      throw new Error(`source symlink is not supported (refusing to hash an unverifiable import): ${input}`)
    }
    if (entry.isDirectory()) {
      if (SKIPPED_SOURCE_DIRS.has(entry.name)) continue
      sourceFilesIn(path, packageRoot, found, depth + 1, extensions)
      continue
    }
    if (!entry.isFile()) continue
    if (!extensions.has(extname(entry.name).toLowerCase())) continue
    found.add(relative(packageRoot, path).split(sep).join('/'))
  }
}

/**
 * Sorted package-relative paths that affect the bundle.
 * @param {string} packageDir plugin package directory
 * @returns {string[]} relative input paths
 */
export function collectSourceInputs(packageDir) {
  const root = resolve(packageDir)
  const found = new Set()
  for (const name of ROOT_INPUT_FILES) {
    if (regularFile(join(root, name))) found.add(name)
  }
  const src = join(root, 'src')
  if (existsSync(src)) {
    if (lstatSync(src).isSymbolicLink()) {
      throw new Error('source symlink is not supported (refusing to hash an unverifiable src directory): src')
    }
    sourceFilesIn(src, root, found, 0)
  }
  if (isDeclarationProducer(root)) {
    const scripts = join(root, 'scripts')
    if (existsSync(scripts)) {
      if (lstatSync(scripts).isSymbolicLink()) {
        throw new Error('source symlink is not supported (refusing to hash an unverifiable scripts directory): scripts')
      }
      sourceFilesIn(scripts, root, found, 0, SCRIPT_EXTENSIONS)
    }
  }
  return [...found].sort()
}

const RELATIVE_IMPORT = /(?:\bfrom\s*|\bimport\s*\(?\s*)(['"])(\.\.?\/[^'"\n]+)\1/g

/** Resolve one relative import the way esbuild does for this tree, or undefined. */
function resolveRelativeImport(fromFile, specifier) {
  const base = resolve(dirname(fromFile), specifier)
  const candidates = [base]
  const mapped = { '.js': ['.ts', '.tsx'], '.jsx': ['.tsx'], '.mjs': ['.mts'], '.cjs': ['.cts'] }[extname(base)]
  if (mapped !== undefined) for (const extension of mapped) candidates.push(base.slice(0, -extname(base).length) + extension)
  for (const extension of ['.ts', '.tsx', '.js', '.mjs', '.json']) candidates.push(base + extension)
  for (const name of ['index.ts', 'index.js']) candidates.push(join(base, name))
  return candidates.find(regularFile)
}

/**
 * Files outside a package that its bundle inlines through relative imports,
 * followed transitively. A sibling plugin's source changes this bundle too, so
 * it must change this package's fingerprint. Kept separate from
 * `collectSourceInputs`, whose files the package owns and may be reconciled.
 * @param {string} packageDir plugin package directory
 * @returns {string[]} sorted package-relative paths, each starting with `../`
 */
export function collectForeignInputs(packageDir) {
  const root = resolve(packageDir)
  const queue = collectSourceInputs(root).filter(file => file.startsWith('src/')).map(file => join(root, file))
  const seen = new Set(queue)
  const foreign = new Set()
  while (queue.length > 0) {
    const file = queue.pop()
    if (extname(file) === '.json') continue
    for (const match of readFileSync(file, 'utf8').matchAll(RELATIVE_IMPORT)) {
      const target = resolveRelativeImport(file, match[2])
      if (target === undefined || seen.has(target)) continue
      seen.add(target)
      queue.push(target)
      const path = relative(root, target).split(sep).join('/')
      if (path.startsWith('../')) foreign.add(path)
    }
  }
  return [...foreign].sort()
}

/**
 * SHA-256 of the ordered build inputs (paths and contents).
 * @param {string} packageDir plugin package directory
 * @returns {string} lowercase hex digest
 */
export function sourceInputDigest(packageDir) {
  const root = resolve(packageDir)
  const hash = createHash('sha256')
  hash.update(`dsh-profile-bundle-source-v${FINGERPRINT_VERSION}\0`)
  for (const file of [...collectSourceInputs(root), ...collectForeignInputs(root)]) {
    const path = join(root, file)
    const data = readFileSync(path)
    hash.update(`${Buffer.byteLength(file)}:${file}\0`)
    hash.update(`${data.length}\0`)
    hash.update(data)
  }
  return hash.digest('hex')
}

/**
 * SHA-256 of a package's built bundle.
 * @param {string} packageDir plugin package directory
 * @returns {string | null} digest, or null when `lib/index.js` is absent
 */
export function outputDigest(packageDir) {
  const output = join(resolve(packageDir), 'lib', 'index.js')
  if (!regularFile(output)) return null
  return sha256(readFileSync(output))
}

/**
 * SHA-256 of the canonical build argv.
 * @param {readonly string[]} [flags] build arguments
 * @returns {string} lowercase hex digest
 */
export function buildFlagsDigest(flags = BUILD_FLAGS) {
  if (!Array.isArray(flags) || flags.length === 0 || flags.some(flag => typeof flag !== 'string' || flag === '')) {
    throw new TypeError('build flags must be a non-empty array of non-empty strings')
  }
  return sha256(JSON.stringify(flags))
}

/**
 * Validate a package directory name before it becomes a path segment.
 * @param {string} packageName directory name under `packages/`
 * @returns {string} unchanged name
 */
export function assertPackageName(name) {
  if (typeof name !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name)) {
    throw new TypeError(`invalid profile package name: ${JSON.stringify(name)}`)
  }
  return name
}

/**
 * Resolve a package directory under a profile root.
 * @param {string} profileRoot profile web root
 * @param {string} name directory name under `packages/`
 * @returns {string} absolute package directory
 */
export function packageDirectory(profileRoot, name) {
  return join(resolve(profileRoot), 'packages', assertPackageName(name))
}

/**
 * Fingerprint one built package. When `expectedSourceInputs` is supplied, the
 * current sources must still hash to it before the entry is created.
 * @param {string} packageDir plugin package directory
 * @param {readonly string[]} [flags] build arguments
 * @param {string} [expectedSourceInputs] source hash captured before the build
 * @returns {{ sourceInputs: string, outputSha: string, buildFlags: string, typesSha?: string }} entry
 */
export function fingerprintEntry(packageDir, flags = BUILD_FLAGS, expectedSourceInputs = undefined) {
  const sourceInputs = sourceInputDigest(packageDir)
  if (expectedSourceInputs !== undefined && sourceInputs !== expectedSourceInputs) {
    throw new Error(`source inputs changed during build (expected ${expectedSourceInputs}, got ${sourceInputs})`)
  }
  const outputSha = outputDigest(packageDir)
  if (outputSha === null) throw new Error(`no built bundle at ${join(packageDir, 'lib', 'index.js')}`)
  const typesTarget = declaredTypesTarget(packageDir)
  let typesSha
  if (isDeclarationProducer(packageDir) && typesTarget !== undefined) {
    if (!declarationTargetValid(packageDir, typesTarget)) {
      throw new Error(`declared types target was not emitted or is empty: ${typesTarget}`)
    }
    typesSha = declarationDigest(packageDir)
    if (typesSha === null) throw new Error(`declarations declared at ${typesTarget} but none emitted under lib`)
  }
  const compiler = typeof process.env.PROFILE_ESBUILD_ID === 'string' && process.env.PROFILE_ESBUILD_ID !== ''
    ? process.env.PROFILE_ESBUILD_ID
    : undefined
  return {
    sourceInputs,
    outputSha,
    buildFlags: buildFlagsDigest(flags),
    ...(typesSha !== undefined ? { typesSha } : {}),
    ...(compiler !== undefined ? { compiler } : {}),
  }
}

function emptyManifest() {
  return { version: FINGERPRINT_VERSION, packages: {} }
}

/**
 * Read the fingerprint map. A missing, unreadable, or malformed map is treated
 * as empty so every package requests a build instead of inheriting trust.
 * @param {string} profileRoot profile web root
 * @returns {{ version: number, packages: Record<string, { sourceInputs: string, outputSha: string, buildFlags: string, typesSha?: string }> }} manifest
 */
export function readManifest(profileRoot) {
  const path = join(resolve(profileRoot), FINGERPRINT_FILE)
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8'))
    if (parsed?.version !== FINGERPRINT_VERSION || parsed.packages === null || typeof parsed.packages !== 'object' || Array.isArray(parsed.packages)) {
      return emptyManifest()
    }
    return { version: FINGERPRINT_VERSION, packages: parsed.packages }
  } catch {
    return emptyManifest()
  }
}

/**
 * Atomically replace the fingerprint map (temp file in the same directory).
 * @param {string} profileRoot profile web root
 * @param {{ packages: Record<string, { sourceInputs: string, outputSha: string, buildFlags: string, typesSha?: string }> }} manifest manifest to write
 * @returns {string} fingerprint file path
 */
export function writeManifest(profileRoot, manifest) {
  const root = resolve(profileRoot)
  const packages = {}
  for (const name of Object.keys(manifest.packages).sort()) {
    const entry = manifest.packages[name]
    if (entry === null || typeof entry !== 'object') continue
    if (typeof entry.sourceInputs !== 'string' || typeof entry.outputSha !== 'string' || typeof entry.buildFlags !== 'string') continue
    if (entry.typesSha !== undefined && typeof entry.typesSha !== 'string') continue
    if (entry.compiler !== undefined && typeof entry.compiler !== 'string') continue
    packages[name] = {
      sourceInputs: entry.sourceInputs,
      outputSha: entry.outputSha,
      buildFlags: entry.buildFlags,
      ...(entry.typesSha !== undefined ? { typesSha: entry.typesSha } : {}),
      ...(entry.compiler !== undefined ? { compiler: entry.compiler } : {}),
    }
  }
  mkdirSync(root, { recursive: true })
  const target = join(root, FINGERPRINT_FILE)
  const temporary = join(dirname(target), `.${FINGERPRINT_FILE.slice(1)}.${process.pid}.${Date.now()}.tmp`)
  try {
    writeFileSync(temporary, `${JSON.stringify({ version: FINGERPRINT_VERSION, packages }, null, 2)}\n`)
    renameSync(temporary, target)
  } catch (error) {
    rmSync(temporary, { force: true })
    throw error
  }
  return target
}

/**
 * Verify a package against its fingerprint.
 * @param {string} profileRoot profile web root
 * @param {string} name package directory name
 * @param {readonly string[]} [flags] current build arguments
 * @returns {{ ok: boolean, reason?: string, entry?: { sourceInputs: string, outputSha: string, buildFlags: string, typesSha?: string } }} result
 */
export function checkPackage(profileRoot, name, flags = BUILD_FLAGS) {
  const directory = packageDirectory(profileRoot, name)
  if (!existsSync(directory)) return { ok: false, reason: 'package directory missing' }
  const entry = readManifest(profileRoot).packages[name]
  if (entry === undefined) return { ok: false, reason: 'missing fingerprint' }
  if (typeof entry.sourceInputs !== 'string' || typeof entry.outputSha !== 'string' || typeof entry.buildFlags !== 'string') {
    return { ok: false, reason: 'invalid fingerprint entry' }
  }
  let sourceInputs
  try {
    sourceInputs = sourceInputDigest(directory)
  } catch (error) {
    return { ok: false, reason: `source inputs unreadable: ${error instanceof Error ? error.message : String(error)}` }
  }
  if (entry.sourceInputs !== sourceInputs) return { ok: false, reason: 'source inputs changed' }
  const outputSha = outputDigest(directory)
  if (outputSha === null) return { ok: false, reason: 'bundle missing' }
  if (entry.outputSha !== outputSha) return { ok: false, reason: 'bundle content changed' }
  if (entry.buildFlags !== buildFlagsDigest(flags)) return { ok: false, reason: 'build flags changed' }
  const typesTarget = declaredTypesTarget(directory)
  if (isDeclarationProducer(directory) && typesTarget !== undefined) {
    if (!declarationTargetValid(directory, typesTarget)) return { ok: false, reason: 'declared types target missing or empty' }
    if (typeof entry.typesSha !== 'string') return { ok: false, reason: 'declaration fingerprint missing' }
    let typesSha
    try {
      typesSha = declarationDigest(directory)
    } catch (error) {
      return { ok: false, reason: `declarations unreadable: ${error instanceof Error ? error.message : String(error)}` }
    }
    if (typesSha === null) return { ok: false, reason: 'declarations missing' }
    if (entry.typesSha !== typesSha) return { ok: false, reason: 'declaration content changed' }
  }
  return { ok: true, entry }
}

/**
 * Verify only the prebuilt artifacts of a package: the recorded output hash,
 * the canonical build flags, and (for declaration producers) the emitted
 * declarations. Source inputs are deliberately not compared, so a caller can
 * decide whether a present, hash-valid prebuilt bundle may be kept when its
 * sources drifted and no build tool exists.
 * @param {string} profileRoot profile web root
 * @param {string} name package directory name
 * @param {readonly string[]} [flags] current build arguments
 * @returns {{ ok: boolean, reason?: string }} result
 */
export function checkBundle(profileRoot, name, flags = BUILD_FLAGS) {
  const directory = packageDirectory(profileRoot, name)
  if (!existsSync(directory)) return { ok: false, reason: 'package directory missing' }
  const entry = readManifest(profileRoot).packages[name]
  if (entry === undefined) return { ok: false, reason: 'missing fingerprint' }
  if (typeof entry.sourceInputs !== 'string' || typeof entry.outputSha !== 'string' || typeof entry.buildFlags !== 'string') {
    return { ok: false, reason: 'invalid fingerprint entry' }
  }
  const outputSha = outputDigest(directory)
  if (outputSha === null) return { ok: false, reason: 'bundle missing' }
  if (entry.outputSha !== outputSha) return { ok: false, reason: 'bundle content changed' }
  if (entry.buildFlags !== buildFlagsDigest(flags)) return { ok: false, reason: 'build flags changed' }
  const typesTarget = declaredTypesTarget(directory)
  if (isDeclarationProducer(directory) && typesTarget !== undefined) {
    if (!declarationTargetValid(directory, typesTarget)) return { ok: false, reason: 'declared types target missing or empty' }
    if (typeof entry.typesSha !== 'string') return { ok: false, reason: 'declaration fingerprint missing' }
    let typesSha
    try {
      typesSha = declarationDigest(directory)
    } catch (error) {
      return { ok: false, reason: `declarations unreadable: ${error instanceof Error ? error.message : String(error)}` }
    }
    if (typesSha === null) return { ok: false, reason: 'declarations missing' }
    if (entry.typesSha !== typesSha) return { ok: false, reason: 'declaration content changed' }
  }
  return { ok: true }
}

/**
 * Align one live package's source inputs with the shipped tree.
 *
 * A release owns `packages/<name>`, so the prebuilt fingerprint describes the
 * shipped sources. A file the release ships but the operator edited is moved to
 * `<file>.user-<suffix>` and the shipped copy is restored; a source input that
 * the release does not ship at all (a leftover stray) is moved aside the same
 * way. The caller keeps the existing `lib/index.js`; this function only makes
 * the next verification describe the shipped inputs. It never deletes user
 * content — every replaced/moved file is preserved under a `.user-` name.
 * @param {string} profileRoot profile web root
 * @param {string} name package directory name
 * @param {string} shippedPackageDir shipped `packages/<name>` directory
 * @param {string} suffix backup suffix (timestamp)
 * @returns {string[]} human-readable action lines
 */
export function reconcileShippedSources(profileRoot, name, shippedPackageDir, suffix) {
  const live = packageDirectory(profileRoot, name)
  const shipped = resolve(shippedPackageDir)
  const actions = []
  const liveInputs = new Set(collectSourceInputs(live))
  const shippedInputs = new Set(collectSourceInputs(shipped))
  const uniqueBackup = (file) => {
    let backup = `${file}.user-${suffix}`
    let counter = 1
    while (existsSync(backup)) {
      backup = `${file}.user-${suffix}-${String(counter)}`
      counter += 1
    }
    return backup
  }
  for (const rel of [...shippedInputs].sort()) {
    const target = join(live, rel)
    const source = join(shipped, rel)
    let same = false
    try {
      same = readFileSync(target).equals(readFileSync(source))
    } catch {
      same = false
    }
    if (same) continue
    let backup = ''
    if (existsSync(target) || lstatSyncSafe(target)) {
      backup = uniqueBackup(target)
      renameSync(target, backup)
      actions.push(`preserved ${rel} -> ${backup}`)
    }
    mkdirSync(dirname(target), { recursive: true })
    copyFileSync(source, target)
    actions.push(`restored shipped ${rel}`)
  }
  for (const rel of [...liveInputs].sort()) {
    if (shippedInputs.has(rel)) continue
    const target = join(live, rel)
    const backup = uniqueBackup(target)
    renameSync(target, backup)
    actions.push(`preserved stray ${rel} -> ${backup}`)
  }
  return actions
}

function lstatSyncSafe(path) {
  try {
    lstatSync(path)
    return true
  } catch {
    return false
  }
}

/**
 * Record a successfully built package in the profile fingerprint map. The
 * expected pre-build source hash prevents a concurrent source edit from
 * blessing bytes compiled from the old inputs.
 * @param {string} profileRoot profile web root
 * @param {string} name package directory name
 * @param {readonly string[]} [flags] build arguments used
 * @param {string} [expectedSourceInputs] source hash captured before the build
 * @returns {{ entry: { sourceInputs: string, outputSha: string, buildFlags: string, typesSha?: string }, file: string }} recorded entry and file path
 */
export function recordPackage(profileRoot, name, flags = BUILD_FLAGS, expectedSourceInputs = undefined) {
  const manifest = readManifest(profileRoot)
  const entry = fingerprintEntry(packageDirectory(profileRoot, name), flags, expectedSourceInputs)
  manifest.packages[name] = entry
  return { entry, file: writeManifest(profileRoot, manifest) }
}

function usage() {
  console.error('usage: profile-bundle-fingerprint.mjs flags | source-hash <profile-root> <package> | check <profile-root> <package> | check-bundle <profile-root> <package> | reconcile-sources <profile-root> <package> <shipped-package-dir> <suffix> | record <profile-root> <package> [expected-source-inputs]')
}

function main(argv) {
  const [command, ...args] = argv
  if (command === 'flags') {
    if (args.length !== 0) throw new TypeError('flags takes no arguments')
    for (const flag of BUILD_FLAGS) console.log(flag)
    return 0
  }
  if (command === 'source-hash') {
    if (args.length !== 2) throw new TypeError('source-hash needs <profile-root> <package>')
    const [profileRoot, name] = args
    console.log(sourceInputDigest(packageDirectory(profileRoot, name)))
    return 0
  }
  if (command === 'check') {
    if (args.length !== 2) throw new TypeError('check needs <profile-root> <package>')
    const [profileRoot, name] = args
    const result = checkPackage(profileRoot, name)
    if (result.ok) {
      console.log(`VERIFIED ${name}`)
      return 0
    }
    console.log(`STALE ${name}: ${result.reason}`)
    return 3
  }
  if (command === 'check-bundle') {
    if (args.length !== 2) throw new TypeError('check-bundle needs <profile-root> <package>')
    const [profileRoot, name] = args
    const result = checkBundle(profileRoot, name)
    if (result.ok) {
      console.log(`PREBUILT ${name}`)
      return 0
    }
    console.log(`PREBUILT-STALE ${name}: ${result.reason}`)
    return 3
  }
  if (command === 'reconcile-sources') {
    if (args.length !== 4) throw new TypeError('reconcile-sources needs <profile-root> <package> <shipped-package-dir> <suffix>')
    const [profileRoot, name, shippedPackageDir, suffix] = args
    for (const line of reconcileShippedSources(profileRoot, name, shippedPackageDir, suffix)) console.log(line)
    return 0
  }
  if (command === 'record') {
    if (args.length !== 2 && args.length !== 3) throw new TypeError('record needs <profile-root> <package> [expected-source-inputs]')
    const [profileRoot, name, expectedSourceInputs] = args
    const { entry, file } = recordPackage(profileRoot, name, BUILD_FLAGS, expectedSourceInputs)
    console.log(`RECORDED ${name} ${entry.sourceInputs.slice(0, 12)} ${entry.outputSha.slice(0, 12)} ${file}`)
    return 0
  }
  usage()
  return 2
}

const self = fileURLToPath(import.meta.url)
if (process.argv[1] !== undefined && resolve(process.argv[1]) === resolve(self)) {
  try {
    process.exitCode = main(process.argv.slice(2))
  } catch (error) {
    console.error(`profile-bundle-fingerprint: ${error instanceof Error ? error.message : String(error)}`)
    process.exitCode = 2
  }
}
