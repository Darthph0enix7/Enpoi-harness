#!/usr/bin/env node
/**
 * Pack a symlink-free Windows release `.zip` from a staged tree.
 *
 * - Dereferences every symlink/junction in place (`apps/enpoi-tui/node_modules/
 *   @deepseek-ai/*` workspace links, pnpm links) by copying the real target.
 * - Verifies the tree carries zero symlinks afterwards (a zip cannot represent
 *   them, and Windows extraction without Developer Mode would break).
 * - Writes a pure-Node zip (long paths supported; forward-slash entries) and
 *   optionally a `<out>.sha256` sidecar and a JSON stats line.
 *
 * Usage: node scripts/lifecycle/pack-windows-release.mjs <tree> --out <zip>
 *        [--top <directory-name>] [--sha256 <file>] [--stats <file>]
 *        [--strict-links] [--no-dereference] [--json]
 *    or: node scripts/lifecycle/pack-windows-release.mjs <tree> --dereference-only
 *        (make the tree symlink-free in place, so a smoke can test the exact
 *        tree the zip will carry)
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createZip, createZipWithTar, sha256File } from './adapters/archive.mjs'
import { listDir } from './adapters/fs.mjs'
import { dereferenceCopy } from './deref-copy.mjs'

/** Walk a tree and return every symlink/junction path. */
export function findLinks(root) {
  const links = []
  const stack = [root]
  while (stack.length > 0) {
    const current = stack.pop()
    let stat
    try { stat = fs.lstatSync(current) } catch { continue }
    if (stat.isSymbolicLink()) {
      links.push(current)
      continue
    }
    if (!stat.isDirectory()) continue
    let names = []
    try { names = fs.readdirSync(current) } catch { continue }
    for (const name of names) stack.push(path.join(current, name))
  }
  return links.sort()
}

/**
 * Replace one symlink with a real copy of its target (dereferenced).
 * @returns {'copied'|'broken-skipped'}
 */
export function dereferenceLink(linkPath, options = {}) {
  const fsImpl = options.fs ?? fs
  let real
  try {
    real = fsImpl.realpathSync(linkPath)
  } catch {
    if (options.allowBroken) {
      fsImpl.rmSync(linkPath, { force: true })
      return 'broken-skipped'
    }
    throw new Error(`broken symlink in release tree: ${linkPath}`)
  }
  const stat = fsImpl.statSync(real)
  // Remove the link itself (never recurse through it).
  try { fsImpl.unlinkSync(linkPath) } catch { fsImpl.rmSync(linkPath, { force: true, recursive: false }) }
  if (stat.isDirectory()) {
    // Cycle-safe copy: pnpm workspace links can point back to an ancestor
    // (vendor/cordis node_modules/@deepseek-ai/cordis -> vendor/cordis), and
    // following nested node_modules links duplicates the whole store
    // (exponential). Skip nested node_modules: the hoisted release tree
    // resolves those packages upward from node_modules/.
    dereferenceCopy(real, linkPath, { fs: fsImpl, skipNodeModules: true })
  } else {
    fsImpl.mkdirSync(path.dirname(linkPath), { recursive: true })
    fsImpl.copyFileSync(real, linkPath)
  }
  return 'copied'
}

/**
 * Build a map of `realpath(target) -> packageName` for every `@deepseek-ai/*`
 * link sitting directly under `<root>/node_modules/@deepseek-ai/`. Any nested
 * `.../node_modules/@deepseek-ai/<name>` symlink resolving to the exact same
 * real target is redundant under Node's upward module resolution (the root
 * copy is dereferenced once instead of duplicating every workspace package
 * 10-15x across the tree).
 */
function rootWorkspaceLinkTargets(root, fsImpl) {
  const targets = new Map()
  const scopeDir = path.join(root, 'node_modules', '@deepseek-ai')
  let names = []
  try { names = fsImpl.readdirSync(scopeDir) } catch { return targets }
  for (const name of names) {
    const full = path.join(scopeDir, name)
    let real
    try { real = fsImpl.realpathSync(full) } catch { continue }
    targets.set(`@deepseek-ai/${name}`, real)
  }
  return targets
}

/** Whether `linkPath` is a nested `node_modules/@deepseek-ai/<pkg>` link duplicated by root `node_modules/`. */
function isRedundantNestedWorkspaceLink(root, linkPath, rootTargets, fsImpl) {
  const rel = path.relative(root, linkPath).split(path.sep)
  // Keep root `node_modules/@deepseek-ai/<pkg>` and the standalone TUI closure.
  if (rel[0] === 'node_modules') return false
  if (rel[0] === 'apps' && rel[1] === 'enpoi-tui') return false
  if (rel.length < 4) return false
  const pkg = rel[rel.length - 1]
  const scope = rel[rel.length - 2]
  const nm = rel[rel.length - 3]
  if (nm !== 'node_modules' || !scope.startsWith('@')) return false
  const rootReal = rootTargets.get(`${scope}/${pkg}`)
  if (rootReal === undefined) return false
  let linkReal
  try { linkReal = fsImpl.realpathSync(linkPath) } catch { return false }
  return linkReal === rootReal
}

/** Dereference every symlink under `root`; returns counts. */
export function dereferenceTree(root, options = {}) {
  const fsImpl = options.fs ?? fs
  const rootTargets = options.dedupNestedWorkspaceLinks === false
    ? new Map()
    : rootWorkspaceLinkTargets(root, fsImpl)
  const before = findLinks(root)
  const buckets = new Map()
  for (const link of before) {
    const rel = path.relative(root, link).split(path.sep)
    const key = rel.slice(0, 2).join('/')
    buckets.set(key, (buckets.get(key) ?? 0) + 1)
  }
  const topBuckets = [...buckets.entries()].sort((a, b) => b[1] - a[1]).slice(0, 10)
  let copied = 0
  let brokenSkipped = 0
  let deduped = 0
  // Remove redundant nested workspace links BEFORE dereferencing root links,
  // because once a root link is replaced by a real copy its realpath changes.
  const toCopy = []
  for (const link of before) {
    if (isRedundantNestedWorkspaceLink(root, link, rootTargets, fsImpl)) {
      try { fsImpl.unlinkSync(link) } catch { fsImpl.rmSync(link, { force: true, recursive: false }) }
      deduped += 1
      continue
    }
    toCopy.push(link)
  }
  for (const link of toCopy) {
    const result = dereferenceLink(link, options)
    if (result === 'copied') copied += 1
    else brokenSkipped += 1
  }
  const remaining = findLinks(root)
  return { linksFound: before.length, copied, deduped, brokenSkipped, remaining: remaining.length, remainingLinks: remaining, topBuckets }
}

/** Collect every regular file under `root` as zip entry descriptors. */
export function collectEntries(root, top) {
  const entries = []
  const stack = [root]
  while (stack.length > 0) {
    const current = stack.pop()
    let stat
    try { stat = fs.lstatSync(current) } catch { continue }
    if (stat.isSymbolicLink()) throw new Error(`collectEntries: symlink left in tree: ${current}`)
    if (stat.isDirectory()) {
      let names = []
      try { names = fs.readdirSync(current) } catch { continue }
      for (const name of names) stack.push(path.join(current, name))
      continue
    }
    if (!stat.isFile()) continue
    const relative = path.relative(root, current).split(path.sep).join('/')
    const name = top === undefined ? relative : `${top}/${relative}`
    entries.push({ name, filePath: current, size: stat.size })
  }
  return entries.sort((left, right) => left.name.localeCompare(right.name))
}

/** Pack one tree into a `.zip`; returns stats. */
export function packWindowsRelease(tree, outFile, options = {}) {
  const root = path.resolve(tree)
  if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) throw new Error(`pack: not a directory: ${tree}`)
  let dereference = { linksFound: 0, copied: 0, remaining: 0, remainingLinks: [] }
  if (options.dereference !== false) {
    // Broken links left by pruned packages (e.g. apps/desktop-publisher) are
    // removed and counted; --strict-links turns one into a hard failure.
    dereference = dereferenceTree(root, { allowBroken: options.allowBrokenLinks !== false })
    if (dereference.remaining > 0) {
      throw new Error(`pack: ${String(dereference.remaining)} symlink(s) remain after dereference (e.g. ${dereference.remainingLinks[0]})`)
    }
  }
  const entries = collectEntries(root, options.top)
  for (const entry of entries) {
    if (entry.name.length > 1000 || entry.filePath.length > 32_000) throw new Error(`pack: path too long: ${entry.name}`)
  }
  const uncompressedBytes = entries.reduce((sum, entry) => sum + entry.size, 0)
  // Full Windows release trees carry >65,535 files (overflows classic 16-bit
  // zip central directories and runs 40+ min in synchronous JS deflate). Use
  // bsdtar/tar.exe (ZIP64, C-speed) when available or required, and keep the
  // pure-Node packer for small archives and tests without bsdtar.
  let usedTar = false
  if (options.pureNode !== true && (process.platform === 'win32' || entries.length > 0xffff)) {
    const viaTar = createZipWithTar(root, outFile, { top: options.top })
    if (viaTar.ok) {
      usedTar = true
    } else if (entries.length > 0xffff) {
      throw new Error(`pack: bsdtar ZIP64 failed for ${entries.length} entries: ${viaTar.error}`)
    }
  }
  if (!usedTar) {
    createZip(entries, outFile)
  }
  const digest = sha256File(outFile)
  if (options.sha256Out) {
    fs.writeFileSync(options.sha256Out, `${digest}  ${path.basename(outFile)}\n`)
  }
  const stats = {
    ok: true,
    tree: root,
    out: path.resolve(outFile),
    top: options.top ?? path.basename(root),
    entries: entries.length,
    uncompressedBytes,
    zipBytes: fs.statSync(outFile).size,
    sha256: digest,
    packer: usedTar ? 'tar' : 'node',
    dereferenced: dereference,
    remainingSymlinks: 0,
  }
  if (options.statsOut) fs.writeFileSync(options.statsOut, `${JSON.stringify(stats, null, 2)}\n`)
  return stats
}

export function parsePackArgs(argv) {
  const options = {}
  const positionals = []
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]
    if (token === '--out' || token === '--top' || token === '--sha256' || token === '--stats') {
      const value = argv[index + 1]
      index += 1
      if (token === '--out') options.out = value
      else if (token === '--top') options.top = value
      else if (token === '--sha256') options.sha256Out = value
      else options.statsOut = value
      continue
    }
    if (token === '--dereference-only') { options.dereferenceOnly = true; continue }
    if (token === '--no-dereference') { options.dereference = false; continue }
    if (token === '--allow-broken-links') { options.allowBrokenLinks = true; continue }
    if (token === '--strict-links') { options.allowBrokenLinks = false; continue }
    if (token === '--json') { options.json = true; continue }
    if (token === '-h' || token === '--help') { options.help = true; continue }
    positionals.push(token)
  }
  return { options, positionals }
}

const isMain = process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isMain) {
  const { options, positionals } = parsePackArgs(process.argv.slice(2))
  const tree = positionals[0]
  if (options.help || tree === undefined || (options.out === undefined && options.dereferenceOnly !== true)) {
    process.stderr.write('usage: pack-windows-release.mjs <tree> (--out <zip> [--top <name>] [--sha256 <file>] [--stats <file>] | --dereference-only)\n')
    process.exit(2)
  }
  try {
    if (options.dereferenceOnly === true) {
      const result = dereferenceTree(path.resolve(tree), { allowBroken: options.allowBrokenLinks !== false })
      if (result.remaining > 0) throw new Error(`${String(result.remaining)} symlink(s) remain after dereference (e.g. ${result.remainingLinks[0]})`)
      process.stdout.write(`pack-windows-release: dereferenced ${String(result.copied)} link(s), removed ${String(result.deduped)} redundant and ${String(result.brokenSkipped)} broken\n`)
      process.exit(0)
    }
    const stats = packWindowsRelease(tree, options.out, options)
    if (options.json) process.stdout.write(`${JSON.stringify(stats)}\n`)
    else {
      process.stdout.write(`pack-windows-release: ${stats.entries} entries, ${(stats.uncompressedBytes / 1048576).toFixed(1)} MiB -> ${(stats.zipBytes / 1048576).toFixed(1)} MiB zip (${stats.dereferenced.copied} link(s) dereferenced)\n`)
      process.stdout.write(`sha256 ${stats.sha256}\n`)
    }
  } catch (error) {
    process.stderr.write(`pack-windows-release: ${error instanceof Error ? error.message : String(error)}\n`)
    process.exit(1)
  }
}

export { listDir }
