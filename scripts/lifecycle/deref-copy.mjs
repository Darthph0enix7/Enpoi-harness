#!/usr/bin/env node
/**
 * Derference-copy a directory tree for the symlink-free Windows TUI closure.
 *
 * Copies real files/directories and resolves symlinks into real copies, but
 * skips cyclic links (pnpm workspace `node_modules/@deepseek-ai/cordis` loops)
 * and broken links instead of failing. Used by `build-enpoi-tui.sh` when
 * `DSH_TUI_COPY_LINKS=1`.
 *
 * With `--skip-node-modules`, nested `node_modules` directories inside the
 * source are not copied: the TUI resolves those packages from the harness tree
 * (this is how the Unix symlink closure also resolves them).
 *
 * Usage: node scripts/lifecycle/deref-copy.mjs [--skip-node-modules] <source-dir> <destination>
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export function dereferenceCopy(source, destination, options = {}) {
  const fsImpl = options.fs ?? fs
  const skipNodeModules = options.skipNodeModules === true
  const stats = { files: 0, directories: 0, linksFollowed: 0, cyclicSkipped: 0, brokenSkipped: 0, nodeModulesSkipped: 0 }
  const ancestors = new Set()
  const copy = (from, to, depth) => {
    if (skipNodeModules && depth > 0 && path.basename(from) === 'node_modules') {
      stats.nodeModulesSkipped += 1
      return
    }
    if (depth > 64) { stats.cyclicSkipped += 1; return }
    let lstat
    try { lstat = fsImpl.lstatSync(from) } catch { return }
    let real = from
    if (lstat.isSymbolicLink()) {
      try {
        real = fsImpl.realpathSync(from)
        lstat = fsImpl.statSync(real)
      } catch {
        stats.brokenSkipped += 1
        return
      }
      stats.linksFollowed += 1
    }
    if (lstat.isDirectory()) {
      let key
      try { key = fsImpl.realpathSync(real) } catch { key = path.resolve(real) }
      if (ancestors.has(key)) { stats.cyclicSkipped += 1; return }
      ancestors.add(key)
      fsImpl.mkdirSync(to, { recursive: true })
      stats.directories += 1
      let names = []
      try { names = fsImpl.readdirSync(real) } catch { names = [] }
      for (const name of names) copy(path.join(real, name), path.join(to, name), depth + 1)
      ancestors.delete(key)
      return
    }
    if (lstat.isFile()) {
      fsImpl.mkdirSync(path.dirname(to), { recursive: true })
      fsImpl.copyFileSync(real, to)
      stats.files += 1
    }
  }
  fsImpl.rmSync(destination, { recursive: true, force: true })
  copy(source, destination, 0)
  return stats
}

const isMain = process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isMain) {
  const argv = process.argv.slice(2)
  const skipNodeModules = argv.includes('--skip-node-modules')
  const [source, destination] = argv.filter(arg => arg !== '--skip-node-modules')
  if (!source || !destination) {
    process.stderr.write('usage: deref-copy.mjs [--skip-node-modules] <source-dir> <destination>\n')
    process.exit(2)
  }
  try {
    const stats = dereferenceCopy(source, destination, { skipNodeModules })
    process.stdout.write(`deref-copy: ${source} -> ${destination} (${stats.files} files, ${stats.directories} dirs, ${stats.linksFollowed} links followed, ${stats.cyclicSkipped} cycles skipped, ${stats.nodeModulesSkipped} node_modules skipped)\n`)
  } catch (error) {
    process.stderr.write(`deref-copy: ${error instanceof Error ? error.message : String(error)}\n`)
    process.exit(1)
  }
}
