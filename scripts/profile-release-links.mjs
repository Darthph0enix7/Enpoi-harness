#!/usr/bin/env node
/**
 * Project the harness `@deepseek-ai/*` workspace packages that a profile
 * plugin declares as peer dependencies into `<profile>/node_modules`.
 *
 * A prebuilt install creates these links during the profile dependency step
 * (`@deepseek-ai/*` rows in the profile's `node_modules`), so a source
 * declaration build (`tsc`, used by `build:types` producers such as
 * `enpoi-whiteboard`) resolves the same peer imports the runtime will. A bare
 * release checkout has no profile install, so without this step a declaration
 * producer fails with `TS2307 Cannot find module '@deepseek-ai/…'` even though
 * the prebuilt JS bundle verifies. Links are relative so the staged release
 * tree stays relocatable.
 *
 * Usage: node scripts/profile-release-links.mjs <profile-root> <harness-root>
 */
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, symlinkSync, unlinkSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const scriptDir = dirname(fileURLToPath(import.meta.url))
const harnessArg = resolve(process.argv[3] ?? join(scriptDir, '..'))
const harness = realpathSync(harnessArg)
const profile = realpathSync(process.argv[2] ?? join(harness, 'profile/web'))
// An installed harness is `<prefix>/harness/<version>` behind a stable
// `<prefix>/harness/current` symlink. Links must go THROUGH `current`: a link
// into the versioned directory pins the profile to that release, so after the
// next update the profile loads a second copy of core packages (two
// `dsh-tools` registries — "tool_groups did not register into this preset
// scope" on every preset, the 2.10 bricking).
// The installer may pass either `harness/current` or the versioned directory
// it is about to switch to; anchor on the sibling `current` symlink whenever
// one exists so links survive every later update and rollback.
const releasesRoot = dirname(harness)
const currentLink = join(releasesRoot, 'current')
const hasCurrent = lstatSync(currentLink, { throwIfNoEntry: false })?.isSymbolicLink() === true
const linkBase = basename(harnessArg) === 'current' && harnessArg !== harness
  ? harnessArg
  : hasCurrent ? currentLink : harness

function manifest(file) {
  try { return JSON.parse(readFileSync(file, 'utf8')) } catch { return undefined }
}

/** Every workspace package by name, resolved to its real directory. */
const byName = new Map()
function collect(parent) {
  let entries
  try { entries = readdirSync(parent, { withFileTypes: true }) } catch { return }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const dir = join(parent, entry.name)
    const pkg = manifest(join(dir, 'package.json'))
    if (pkg !== undefined && typeof pkg.name === 'string') byName.set(pkg.name, realpathSync(dir))
  }
}
for (const group of readdirSync(join(harness, 'packages'), { withFileTypes: true })) {
  if (group.isDirectory()) collect(join(harness, 'packages', group.name))
}
collect(join(harness, 'vendor'))
collect(join(harness, 'apps'))
// Profile workspace packages (`dsh-enpoi-*`) are workspace dependencies of
// other profile producers. A source declaration build resolves them by name,
// so index them here as well and project them like a harness peer.
collect(join(profile, 'packages'))

/** Read every workspace package specifier (`@deepseek-ai/*` or `dsh-enpoi-*`) a package's sources import. */
function importedHarnessNames(srcDir) {
  const names = new Set()
  const walk = (dir) => {
    let entries
    try { entries = readdirSync(dir, { withFileTypes: true }) } catch { return }
    for (const entry of entries) {
      const path = join(dir, entry.name)
      if (entry.isDirectory()) { walk(path); continue }
      if (!/\.(?:ts|tsx|mts|cts)$/.test(entry.name)) continue
      let text
      try { text = readFileSync(path, 'utf8') } catch { continue }
      for (const match of text.matchAll(/['"](@deepseek-ai\/[^'"/]+|dsh-enpoi-[^'"/]+)(?:\/[^'"]*)?['"]/g)) names.add(match[1])
    }
  }
  walk(srcDir)
  return names
}

/** True when `child` is strictly inside `parent` (platform-independent). */
function isInsideDir(child, parent) {
  const rel = relative(parent, child)
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel)
}

/** Relative symlink target for a workspace package: harness links go through `current`. */
function linkTargetFor(target) {
  return isInsideDir(target, harness)
    ? join(linkBase, relative(harness, target))
    : target
}

/**
 * Harness packages a loader patch row mounts by name (for example the context
 * recall/embedder rows). They are not peers of any profile plugin and no
 * profile source imports them, but the loader still resolves them from the
 * profile's node_modules, so a bare release checkout must project them too.
 */
const loaderHarnessNames = new Set()
for (const file of ['cordis.yml', 'cordis.patch.yml', 'cordis.source.patch.yml']) {
  let text
  try { text = readFileSync(join(profile, file), 'utf8') } catch { continue }
  for (const match of text.matchAll(/^\s*(?:-\s*)?name:\s*['"]?(@deepseek-ai\/[^'"\s#]+)['"]?/gm)) {
    loaderHarnessNames.add(match[1])
  }
}

/** Project one workspace package name into the profile's node_modules. */
function projectName(name) {
  if (!name.startsWith('@deepseek-ai/') && !name.startsWith('dsh-enpoi-')) return 0
  const target = byName.get(name)
  if (target === undefined) return 0
  const link = join(profile, 'node_modules', name)
  const wanted = relative(dirname(link), linkTargetFor(target))
  const stat = lstatSync(link, { throwIfNoEntry: false })
  if (stat === undefined) {
    mkdirSync(dirname(link), { recursive: true })
    symlinkSync(wanted, link, 'dir')
    return 1
  }
  if (!stat.isSymbolicLink() || readlinkSync(link) === wanted) return 0
  let resolved
  try { resolved = realpathSync(link) } catch { resolved = undefined }
  const target_ = readlinkSync(link)
  const absolute = resolve(dirname(link), target_)
  const intoRelease = linkBase !== harness && dirname(dirname(absolute)) !== absolute
    && isInsideDir(absolute, releasesRoot)
  if ((resolved !== undefined && (resolved === byName.get(name) || isInsideDir(resolved, harness))) || intoRelease) {
    unlinkSync(link)
    symlinkSync(wanted, link, 'dir')
    return 1
  }
  return 0
}

/** The profile plugin manifests that may be declaration producers. */
const packagesDir = join(profile, 'packages')
let created = 0
for (const entry of readdirSync(packagesDir, { withFileTypes: true })) {
  if (!entry.isDirectory()) continue
  const packageDir = join(packagesDir, entry.name)
  const pkg = manifest(join(packageDir, 'package.json'))
  if (pkg === undefined) continue
  const declared = [
    ...Object.keys({ ...pkg.dependencies, ...pkg.peerDependencies }),
    ...importedHarnessNames(join(packageDir, 'src')),
    // Tests are part of the profile's dependency surface too: a spec that
    // imports a harness test-support package must resolve it in a bare release
    // checkout, not only in an installed profile.
    ...importedHarnessNames(join(packageDir, 'tests')),
  ].filter(name => name.startsWith('@deepseek-ai/') || name.startsWith('dsh-enpoi-'))
  for (const name of declared) {
    const target = byName.get(name)
    if (target === undefined) continue
    const link = join(profile, 'node_modules', name)
    const wanted = relative(dirname(link), linkTargetFor(target))
    const stat = lstatSync(link, { throwIfNoEntry: false })
    if (stat === undefined) {
      mkdirSync(dirname(link), { recursive: true })
      symlinkSync(wanted, link, 'dir')
      created += 1
    } else if (stat.isSymbolicLink() && readlinkSync(link) !== wanted) {
      // Repoint only a link that already resolves inside this harness; a
      // foreign/installer-owned target is left alone.
      let resolved
      try { resolved = realpathSync(link) } catch { resolved = undefined }
      // Also repoint a link into a sibling release directory (or a pruned one):
      // that is exactly the stale pin this projection exists to undo.
      const target = readlinkSync(link)
      const absolute = resolve(dirname(link), target)
      const intoRelease = linkBase !== harness && dirname(dirname(absolute)) !== absolute
        && isInsideDir(absolute, releasesRoot)
      if ((resolved !== undefined && (resolved === byName.get(name) || isInsideDir(resolved, harness))) || intoRelease) {
        unlinkSync(link)
        symlinkSync(wanted, link, 'dir')
        created += 1
      }
    }
  }
}
// The profile root manifest mounts profile plugin bundles by name; they are
// not necessarily a dependency of any sibling package.
const profileManifest = manifest(join(profile, 'package.json'))
for (const name of Object.keys({
  ...profileManifest?.dependencies,
  ...profileManifest?.devDependencies,
  ...profileManifest?.peerDependencies,
})) {
  created += projectName(name)
}

// The profile-root `tests/` specs import harness packages directly.
for (const name of importedHarnessNames(join(profile, 'tests'))) {
  const target = byName.get(name)
  if (target === undefined) continue
  const link = join(profile, 'node_modules', name)
  const wanted = relative(dirname(link), linkTargetFor(target))
  if (lstatSync(link, { throwIfNoEntry: false }) === undefined) {
    mkdirSync(dirname(link), { recursive: true })
    symlinkSync(wanted, link, 'dir')
    created += 1
  }
}
// Loader-mounted harness packages (context recall/embedder and similar) are
// resolved by name from the profile, even though no profile manifest depends
// on them. Project them from the harness tree so a bare release boot finds them.
for (const name of loaderHarnessNames) {
  const target = byName.get(name)
  if (target === undefined) continue
  const link = join(profile, 'node_modules', name)
  const wanted = relative(dirname(link), join(linkBase, relative(harness, target)))
  if (lstatSync(link, { throwIfNoEntry: false }) === undefined) {
    mkdirSync(dirname(link), { recursive: true })
    symlinkSync(wanted, link, 'dir')
    created += 1
  }
}
// Sweep: any @deepseek-ai link (declared or not — e.g. `cordis`, pnpm-created
// rows) that points into a versioned release directory is re-anchored on
// `current` when the same package path exists there.
if (linkBase !== harness) {
  const scopeDir = join(profile, 'node_modules', '@deepseek-ai')
  let names = []
  try { names = readdirSync(scopeDir) } catch { names = [] }
  for (const entry of names) {
    const link = join(scopeDir, entry)
    const stat = lstatSync(link, { throwIfNoEntry: false })
    if (stat === undefined || !stat.isSymbolicLink()) continue
    const absolute = resolve(dirname(link), readlinkSync(link))
    if (!isInsideDir(absolute, releasesRoot)) continue
    const inRelease = relative(releasesRoot, absolute).split(/[\\/]/).slice(1).join('/')
    if (inRelease === '' || isInsideDir(absolute, linkBase)) continue
    if (!existsSync(join(harness, inRelease))) continue
    const wanted = relative(dirname(link), join(linkBase, inRelease))
    unlinkSync(link)
    symlinkSync(wanted, link, 'dir')
    created += 1
  }
}
if (created > 0) console.log(`profile links: projected ${created} @deepseek-ai peer link(s) into ${relative(harness, profile)}/node_modules`)
