#!/usr/bin/env node
/**
 * Node equivalent of scripts/prune-release-tree.sh for the Windows CI cells.
 *
 * The bash prune remains the Unix implementation (and the spec target). On
 * Windows, MSYS `find` treats directory junctions inconsistently (and can walk
 * link cycles), so the Windows release/smoke steps use this Node pass instead:
 * the same categories, symlink-safe traversal (never follows links), and much
 * faster on NTFS. Target defaults to `--os win32 --arch x64`.
 *
 * Usage: node scripts/lifecycle/prune-windows-release.mjs <tree> [--os win32] [--arch x64] [--json]
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const DOC_FILES = /^(readme\.(md|markdown)|changelog\.(md|markdown)|history\.(md|markdown)|changes\.(md|markdown))$/i
const SPEC_FILE = /\.(spec|test)\.(ts|tsx|mts|cts|js|mjs|cjs)$/i
const TUI_REPORT_FILES = /^(WAVE.*-REPORT\.md|.*-REPORT\.md|SYNC-FIXES-MERGE\.md|TRY-IT\.md|ADAPTER\.md|AGENTS\.md|CLAUDE\.md|CODE_OF_CONDUCT.*\.md|HOST-API-GAPS\.md|README.*\.md)$/
const DROP_HOISTED = [
  'electron-winstaller',
  'lefthook',
  'oxlint',
  'oxlint-tsgolint',
  'typescript',
  'rolldown',
  'onnxruntime-web',
  'simple-icons',
  'mermaid',
  '@openai/codex',
  '@anthropic-ai/claude-agent-sdk',
  '@deepseek-ai/libreoffice-kit-wasm',
  '@oxlint',
  '@rolldown',
  '@mermaid-js',
]

const DROP_HOISTED_PREFIXES = [
  'lefthook-',
  'oxlint-',
  'rolldown-',
  'tencentcloud-sdk-nodejs-',
  'codex-',
  'mermaid-',
]

const DROP_PNPM = [
  /^electron-winstaller@/,
  /^lefthook(@|-.*@)/,
  /^oxlint(@|-tsgolint.*@)/,
  /^@oxlint(\+|-tsgolint\+)/,
  /^typescript@/,
  /^@rolldown\+/,
  /^rolldown(@|-plugin-dts@)/,
  /^tencentcloud-sdk-nodejs-/,
  /^onnxruntime-web@/,
  /^simple-icons@/,
  /^@openai\+codex/,
  /^@anthropic-ai\+claude-agent-sdk/,
  /^codex-(linux|darwin|win32)-/,
  /^mermaid/,
  /^@mermaid-js/,
  /^vitepress-plugin-mermaid/,
  /^@deepseek-ai\+libreoffice-kit-wasm/,
]

const TMEET_BY_TARGET = {
  'linux-x64': 'tmeet-Linux-x86_64',
  'linux-arm64': 'tmeet-Linux-ARM64',
  'darwin-arm64': 'tmeet-macOS-AppleSilicon',
  'darwin-x64': 'tmeet-macOS-Intel',
  'win32-x64': 'tmeet-Windows-x86_64.exe',
}

function lstatSafe(fsImpl, target) {
  try { return fsImpl.lstatSync(target) } catch { return undefined }
}

/** Walk a tree without following symlinks/junctions; returns file paths. */
function walkFiles(fsImpl, root, visitor, options = {}) {
  const stack = [root]
  while (stack.length > 0) {
    const current = stack.pop()
    const stat = lstatSafe(fsImpl, current)
    if (!stat) continue
    if (stat.isSymbolicLink()) continue
    if (stat.isDirectory()) {
      let names = []
      try { names = fsImpl.readdirSync(current) } catch { continue }
      for (const name of names) stack.push(path.join(current, name))
      continue
    }
    if (stat.isFile()) visitor(current, stat)
  }
}

function rm(fsImpl, target, stats, label) {
  if (!lstatSafe(fsImpl, target)) return
  try {
    fsImpl.rmSync(target, { recursive: true, force: true, maxRetries: 0 })
    stats.removed.push(label ?? target)
  } catch (error) {
    stats.failed.push({ path: target, error: error instanceof Error ? error.message : String(error) })
  }
}

function removeDirChildren(fsImpl, dir, stats, keep) {
  let names = []
  try { names = fsImpl.readdirSync(dir) } catch { return }
  for (const name of names) {
    if (keep !== undefined && keep(name)) continue
    rm(fsImpl, path.join(dir, name), stats)
  }
}

function removeDocFilesOutsideCreator(fsImpl, tree, stats) {
  const creator = path.join(tree, 'docs', 'creator')
  const creatorPrefix = `${creator}${path.sep}`
  const stack = [tree]
  while (stack.length > 0) {
    const current = stack.pop()
    if (current === creator || current.startsWith(creatorPrefix)) continue
    const stat = lstatSafe(fsImpl, current)
    if (!stat || stat.isSymbolicLink()) continue
    if (stat.isDirectory()) {
      let names = []
      try { names = fsImpl.readdirSync(current) } catch { continue }
      for (const name of names) stack.push(path.join(current, name))
      continue
    }
    if (stat.isFile() && /\.(map|tsbuildinfo)$/i.test(path.basename(current))) rm(fsImpl, current, stats)
  }
}

function removeSpecsOutsideExempt(fsImpl, tree, stats) {
  const exempt = [path.join(tree, 'scripts'), path.join(tree, 'apps', 'desktop'), path.join(tree, 'apps', 'desktop-host'), path.join(tree, 'apps', 'desktop-publisher')]
  const isExempt = (p) => exempt.some(root => p === root || p.startsWith(`${root}${path.sep}`))
  const stack = [tree]
  while (stack.length > 0) {
    const current = stack.pop()
    if (current === path.join(tree, 'docs', 'creator')) continue
    const stat = lstatSafe(fsImpl, current)
    if (!stat || stat.isSymbolicLink()) continue
    if (stat.isDirectory()) {
      const name = path.basename(current)
      if (name === 'node_modules') continue
      if ((name === 'tests' || name === '__tests__') && !isExempt(current)) { rm(fsImpl, current, stats); continue }
      let names = []
      try { names = fsImpl.readdirSync(current) } catch { continue }
      for (const entry of names) stack.push(path.join(current, entry))
      continue
    }
    if (stat.isFile() && SPEC_FILE.test(path.basename(current)) && !isExempt(current)) rm(fsImpl, current, stats)
  }
}

function cleanBrokenLinks(fsImpl, root, stats) {
  const stack = [root]
  while (stack.length > 0) {
    const current = stack.pop()
    const stat = lstatSafe(fsImpl, current)
    if (!stat) continue
    if (stat.isSymbolicLink()) {
      let targetExists = false
      try { targetExists = fsImpl.existsSync(fsImpl.realpathSync(current)) } catch { targetExists = false }
      if (!targetExists) rm(fsImpl, current, stats)
      continue
    }
    if (!stat.isDirectory()) continue
    let names = []
    try { names = fsImpl.readdirSync(current) } catch { continue }
    for (const name of names) stack.push(path.join(current, name))
  }
}

export function pruneWindowsRelease(treeInput, options = {}) {
  const fsImpl = options.fs ?? fs
  const tree = path.resolve(treeInput)
  const os = options.os ?? 'win32'
  const arch = options.arch ?? 'x64'
  const stats = { removed: [], failed: [], tree }
  const rel = (...parts) => path.join(tree, ...parts)

  // 1. VCS / non-runtime trees.
  for (const name of ['.git', 'snapshots', 'benchmarks', 'python', 'website', 'dist', 'coverage', 'profile/web/device-patches', 'apps/desktop-publisher', '.agents/notes']) {
    rm(fsImpl, rel(...name.split('/')), stats)
  }
  // docs: keep creator only.
  const docs = rel('docs')
  const docsStat = lstatSafe(fsImpl, docs)
  if (docsStat?.isSymbolicLink()) rm(fsImpl, docs, stats)
  else if (docsStat?.isDirectory()) removeDirChildren(fsImpl, docs, stats, name => name === 'creator')

  // 2. Source maps, build metadata, committed specs/tests.
  removeDocFilesOutsideCreator(fsImpl, tree, stats)
  removeSpecsOutsideExempt(fsImpl, tree, stats)

  // 3. ENPOI TUI repo/dev artifacts.
  const tui = rel('apps', 'enpoi-tui')
  if (lstatSafe(fsImpl, tui)?.isDirectory()) {
    for (const name of ['captures', 'docs', 'guide', 'src', 'scripts', 'THIRD_PARTY_LICENSES', 'vendor/dsh-std/node_modules']) {
      rm(fsImpl, path.join(tui, ...name.split('/')), stats)
    }
    let names = []
    try { names = fsImpl.readdirSync(tui) } catch { names = [] }
    for (const name of names) {
      if (!TUI_REPORT_FILES.test(name)) continue
      const full = path.join(tui, name)
      const stat = lstatSafe(fsImpl, full)
      if (stat && (stat.isFile() || stat.isSymbolicLink())) rm(fsImpl, full, stats)
    }
  }

  // 4. node_modules sweeps. Collect real directories (never follow links).
  const nodeModuleRoots = []
  const dirStack = [tree]
  while (dirStack.length > 0) {
    const current = dirStack.pop()
    const stat = lstatSafe(fsImpl, current)
    if (!stat || stat.isSymbolicLink() || !stat.isDirectory()) continue
    if (path.basename(current) === 'node_modules') nodeModuleRoots.push(current)
    let names = []
    try { names = fsImpl.readdirSync(current) } catch { continue }
    for (const name of names) dirStack.push(path.join(current, name))
  }

  const targetKey = `${os}-${arch}`
  const tmeetBin = TMEET_BY_TARGET[targetKey]
  const tmeetDropAll = os === 'win32' && arch === 'arm64'

  for (const nm of nodeModuleRoots) {
    // Package docs inside dependencies (LICENSE stays).
    walkFiles(fsImpl, nm, (file) => {
      if (DOC_FILES.test(path.basename(file))) rm(fsImpl, file, stats)
    })
    // Optional vendor/doc dependencies (isolated `.pnpm/` layout).
    const pnpm = path.join(nm, '.pnpm')
    if (lstatSafe(fsImpl, pnpm)?.isDirectory()) {
      let entries = []
      try { entries = fsImpl.readdirSync(pnpm) } catch { entries = [] }
      for (const entry of entries) {
        const full = path.join(pnpm, entry)
        const stat = lstatSafe(fsImpl, full)
        if (!stat || stat.isSymbolicLink() || !stat.isDirectory()) continue
        if (DROP_PNPM.some(pattern => pattern.test(entry))) { rm(fsImpl, full, stats); continue }
        if (/^@img\+sharp-(libvips-)?/.test(entry) && !entry.startsWith(`@img+sharp-${targetKey}@`) && !entry.startsWith(`@img+sharp-libvips-${targetKey}@`)) {
          rm(fsImpl, full, stats)
        }
      }
    }
    // Same dev/build/foreign-platform drops for hoisted `node_modules/`.
    for (const relPkg of DROP_HOISTED) {
      rm(fsImpl, path.join(nm, ...relPkg.split('/')), stats)
    }
    let topEntries = []
    try { topEntries = fsImpl.readdirSync(nm) } catch { topEntries = [] }
    for (const entry of topEntries) {
      if (DROP_HOISTED_PREFIXES.some(prefix => entry.startsWith(prefix))) {
        rm(fsImpl, path.join(nm, entry), stats)
      }
    }
    const imgDir = path.join(nm, '@img')
    if (lstatSafe(fsImpl, imgDir)?.isDirectory()) {
      let imgEntries = []
      try { imgEntries = fsImpl.readdirSync(imgDir) } catch { imgEntries = [] }
      for (const entry of imgEntries) {
        if (/^sharp-(libvips-)?/.test(entry) && entry !== `sharp-${targetKey}` && entry !== `sharp-libvips-${targetKey}`) {
          rm(fsImpl, path.join(imgDir, entry), stats)
        }
      }
    }
    // onnxruntime-node native dirs.
    const onnxRoot = path.join(nm, 'onnxruntime-node')
    if (lstatSafe(fsImpl, onnxRoot)?.isDirectory()) {
      const bin = path.join(onnxRoot, 'bin')
      let napiDirs = []
      try { napiDirs = fsImpl.readdirSync(bin).filter(name => name.startsWith('napi-v')) } catch { napiDirs = [] }
      for (const napi of napiDirs) {
        const napiDir = path.join(bin, napi)
        let osDirs = []
        try { osDirs = fsImpl.readdirSync(napiDir) } catch { osDirs = [] }
        for (const osDir of osDirs) {
          const osFull = path.join(napiDir, osDir)
          if (osDir !== os) { rm(fsImpl, osFull, stats); continue }
          let archDirs = []
          try { archDirs = fsImpl.readdirSync(osFull) } catch { archDirs = [] }
          for (const archDir of archDirs) {
            if (archDir !== arch) rm(fsImpl, path.join(osFull, archDir), stats)
          }
        }
        walkFiles(fsImpl, napiDir, (file) => {
          const lower = path.basename(file).toLowerCase()
          if (lower.includes('cuda') || lower.includes('tensorrt')) { rm(fsImpl, file, stats); return }
          if (os === 'win32' && (lower.includes('directml') || lower.includes('dxcompiler') || lower.includes('dxil'))) rm(fsImpl, file, stats)
        })
      }
    }
    // @tencentcloud/tmeet target binary.
    const tmeetRoot = path.join(nm, '@tencentcloud', 'tmeet', 'dist')
    if (lstatSafe(fsImpl, tmeetRoot)?.isDirectory()) {
      let entries = []
      try { entries = fsImpl.readdirSync(tmeetRoot).filter(name => name.startsWith('tmeet-')) } catch { entries = [] }
      for (const entry of entries) {
        if (tmeetDropAll || entry !== tmeetBin) rm(fsImpl, path.join(tmeetRoot, entry), stats)
      }
    }
    // node-pty prebuilds: target pair only, no .pdb.
    const prebuilds = path.join(nm, 'node-pty', 'prebuilds')
    if (lstatSafe(fsImpl, prebuilds)?.isDirectory()) {
      let entries = []
      try { entries = fsImpl.readdirSync(prebuilds) } catch { entries = [] }
      for (const entry of entries) {
        if (entry !== targetKey) rm(fsImpl, path.join(prebuilds, entry), stats)
      }
      walkFiles(fsImpl, prebuilds, (file) => { if (file.toLowerCase().endsWith('.pdb')) rm(fsImpl, file, stats) })
    }
    // Broken symlinks left by pruned packages.
    cleanBrokenLinks(fsImpl, nm, stats)
  }
  return stats
}

function parseArgs(argv) {
  const options = {}
  const positionals = []
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]
    if (token === '--os' || token === '--arch') {
      options[token.slice(2)] = argv[index + 1]
      index += 1
    } else if (token === '--json') options.json = true
    else if (token === '--help' || token === '-h') options.help = true
    else positionals.push(token)
  }
  return { options, tree: positionals[0] }
}

const isMain = process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isMain) {
  const { options, tree } = parseArgs(process.argv.slice(2))
  if (options.help || tree === undefined) {
    process.stderr.write('usage: prune-windows-release.mjs <tree> [--os win32] [--arch x64] [--json]\n')
    process.exit(2)
  }
  if (!lstatSafe(fs, tree)?.isDirectory()) {
    process.stderr.write(`prune-windows-release: not a directory: ${tree}\n`)
    process.exit(2)
  }
  const stats = pruneWindowsRelease(tree, options)
  if (options.json) process.stdout.write(`${JSON.stringify({ removed: stats.removed.length, failed: stats.failed, tree: stats.tree })}\n`)
  else process.stdout.write(`prune-windows-release: removed ${String(stats.removed.length)} path(s), ${String(stats.failed.length)} failure(s)\n`)
  process.exit(stats.failed.length === 0 ? 0 : 1)
}
